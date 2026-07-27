import { readFile } from 'node:fs/promises';
import { Agent, request as httpsRequest } from 'node:https';

const DEFAULT_GATEWAY_URL = 'https://localhost:8443';
const MAX_RESPONSE_BYTES = 1024 * 1024;

const nonEmpty = (value) => {
  const normalized = value?.trim();
  return normalized || null;
};

const positiveNumber = (env, name, fallback) => {
  const raw = nonEmpty(env[name]);
  const value = Number(raw || fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`INVALID_ENV:${name}`);
  }
  return value;
};

export const normalizeGatewayURL = (value = DEFAULT_GATEWAY_URL) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('GATEWAY_URL_INVALID');
  }
  if (!url.hostname) {
    throw new Error('GATEWAY_URL_INVALID');
  }
  if (url.protocol !== 'https:') {
    throw new Error('GATEWAY_HTTPS_REQUIRED');
  }
  if (url.search || url.hash) {
    throw new Error('GATEWAY_URL_INVALID');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
};

const readOptionalFile = async (path, errorName) => {
  if (!path) {
    return null;
  }
  try {
    return await readFile(path);
  } catch {
    throw new Error(`${errorName}:${path}`);
  }
};

export const loadGatewaySettings = async (env = process.env) => {
  const tokenFile = nonEmpty(env.GATEWAY_API_TOKEN_FILE);
  const tokenBuffer = nonEmpty(env.GATEWAY_API_TOKEN)
    ? null
    : await readOptionalFile(tokenFile, 'GATEWAY_API_TOKEN_FILE_READ_FAILED');
  const caFile =
    nonEmpty(env.GATEWAY_CA_CERT_FILE)
    || nonEmpty(env.GATEWAY_TLS_CERT_FILE);

  return {
    baseURL: normalizeGatewayURL(
      nonEmpty(env.GATEWAY_URL) || DEFAULT_GATEWAY_URL,
    ),
    apiToken:
      nonEmpty(env.GATEWAY_API_TOKEN)
      || nonEmpty(tokenBuffer?.toString('utf8')),
    ca: await readOptionalFile(caFile, 'GATEWAY_CA_CERT_READ_FAILED'),
    connectTimeoutMs: positiveNumber(
      env,
      'GATEWAY_CONNECT_TIMEOUT_MS',
      3000,
    ),
    jobTimeoutMs: positiveNumber(env, 'JOB_TIMEOUT_MS', 120000),
  };
};

export const resolveGatewayEventsURL = (baseURL, value) => {
  let url;
  try {
    url = new URL(value, baseURL);
  } catch {
    throw new Error('GATEWAY_EVENTS_URL_INVALID');
  }
  if (url.protocol !== 'https:' || url.origin !== baseURL.origin) {
    throw new Error('GATEWAY_EVENTS_URL_INVALID');
  }
  return url;
};

export const parseTerminalSSEEvent = (event, data) => {
  if (!['completed', 'failed', 'error'].includes(event)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new Error('GATEWAY_SSE_INVALID_EVENT');
  }

  if (event === 'completed') {
    return { result: payload.result };
  }
  throw new Error(payload.error || 'JOB_FAILED');
};

export const parseResponseDeltaSSEEvent = (event, data) => {
  if (event !== 'response.output_text.delta') {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    throw new Error('GATEWAY_SSE_INVALID_EVENT');
  }
  if (typeof payload.delta !== 'string') {
    throw new Error('GATEWAY_SSE_INVALID_EVENT');
  }
  return payload.delta;
};

const collectResponse = (
  response,
  timeoutMs,
  context,
  maxBytes = MAX_RESPONSE_BYTES,
) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`${context}: TIMEOUT`));
      response.destroy();
    }, timeoutMs);

    response.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        finish(reject, new Error(`${context}: RESPONSE_TOO_LARGE`));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.once('end', () => {
      finish(resolve, Buffer.concat(chunks).toString('utf8'));
    });
    response.once('error', (error) => {
      finish(reject, new Error(`${context}: ${error.message}`));
    });
  });

const decodeJsonResponse = async (response, timeoutMs, context) => {
  const text = await collectResponse(response, timeoutMs, context);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${context}: INVALID_JSON`);
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(body.error || `${context}: HTTP ${response.statusCode}`);
  }
  return body;
};

export class GatewayClient {
  constructor(settings) {
    this.baseURL = settings.baseURL;
    this.apiToken = settings.apiToken;
    this.connectTimeoutMs = settings.connectTimeoutMs;
    this.jobTimeoutMs = settings.jobTimeoutMs;
    this.agent = new Agent({
      keepAlive: true,
      ...(settings.ca ? { ca: settings.ca } : {}),
    });
  }

  close() {
    this.agent.destroy();
  }

  async health() {
    const response = await this.#openResponse({
      url: this.#endpoint('health'),
      context: 'GATEWAY_HEALTH_FAILED',
      authorized: false,
    });
    const body = await decodeJsonResponse(
      response,
      this.jobTimeoutMs,
      'GATEWAY_HEALTH_FAILED',
    );
    if (body.status !== 'ok') {
      throw new Error('GATEWAY_UNHEALTHY');
    }
  }

  submitTurn(input, sessionId = null) {
    return this.#jsonRequest({
      method: 'POST',
      url: this.#endpoint('v1', 'turns'),
      body: {
        input,
        ...(sessionId ? { sessionId } : {}),
      },
      context: 'GATEWAY_TURN_SUBMIT_FAILED',
    });
  }

  async waitForResult(eventsUrl, jobId, onDelta = () => {}) {
    const url = resolveGatewayEventsURL(this.baseURL, eventsUrl);
    const response = await this.#openResponse({
      url,
      context: 'GATEWAY_SSE_REQUEST_FAILED',
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      await decodeJsonResponse(
        response,
        this.jobTimeoutMs,
        'GATEWAY_SSE_REQUEST_FAILED',
      );
    }
    const rawContentType = response.headers['content-type'];
    const contentType = Array.isArray(rawContentType)
      ? rawContentType[0]
      : rawContentType;
    if (!contentType?.toLowerCase().startsWith('text/event-stream')) {
      response.destroy();
      throw new Error('GATEWAY_SSE_CONTENT_TYPE_INVALID');
    }

    return new Promise((resolve, reject) => {
      let buffer = '';
      let event = '';
      let data = '';
      let settled = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        response.destroy();
        callback(value);
      };
      const dispatch = () => {
        if (!event) {
          data = '';
          return;
        }
        const delta = parseResponseDeltaSSEEvent(event, data);
        const terminal = parseTerminalSSEEvent(event, data);
        event = '';
        data = '';
        if (delta !== null) {
          onDelta(delta);
        }
        if (terminal) {
          finish(resolve, terminal.result);
        }
      };
      const processLine = (rawLine) => {
        const line = rawLine.endsWith('\r')
          ? rawLine.slice(0, -1)
          : rawLine;
        if (!line) {
          dispatch();
        } else if (line.startsWith('event:')) {
          event = line.slice('event:'.length).trim();
        } else if (line.startsWith('data:')) {
          data += `${data ? '\n' : ''}${line.slice('data:'.length).trimStart()}`;
        }
      };
      const timer = setTimeout(() => {
        finish(reject, new Error(`JOB_TIMEOUT:${jobId}`));
      }, this.jobTimeoutMs);

      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        if (settled) {
          return;
        }
        buffer += chunk;
        let newlineIndex = buffer.indexOf('\n');
        try {
          while (newlineIndex !== -1) {
            processLine(buffer.slice(0, newlineIndex));
            buffer = buffer.slice(newlineIndex + 1);
            newlineIndex = buffer.indexOf('\n');
          }
        } catch (error) {
          finish(reject, error);
        }
      });
      response.once('end', () => {
        if (!settled) {
          finish(reject, new Error('GATEWAY_STREAM_ENDED'));
        }
      });
      response.once('error', (error) => {
        if (!settled) {
          finish(
            reject,
            new Error(`GATEWAY_SSE_READ_FAILED: ${error.message}`),
          );
        }
      });
    });
  }

  async listSessions() {
    const body = await this.#jsonRequest({
      url: this.#endpoint('v1', 'sessions'),
      context: 'GATEWAY_SESSION_LIST_FAILED',
    });
    return body.sessions;
  }

  async getSession(sessionId) {
    const body = await this.#jsonRequest({
      url: this.#endpoint('v1', 'sessions', sessionId),
      context: 'GATEWAY_SESSION_GET_FAILED',
    });
    return body.session;
  }

  async listSkills() {
    const body = await this.#jsonRequest({
      url: this.#endpoint('v1', 'skills'),
      context: 'GATEWAY_SKILL_LIST_FAILED',
    });
    return body.skills;
  }

  async getSkill(name) {
    const body = await this.#jsonRequest({
      url: this.#endpoint('v1', 'skills', name),
      context: 'GATEWAY_SKILL_GET_FAILED',
    });
    return body.skill;
  }

  async putSkill(name, content) {
    const body = await this.#jsonRequest({
      method: 'PUT',
      url: this.#endpoint('v1', 'skills', name),
      body: { content },
      context: 'GATEWAY_SKILL_PUT_FAILED',
    });
    return body.skill;
  }

  #endpoint(...segments) {
    const url = new URL(this.baseURL);
    const prefix = url.pathname.replace(/\/+$/, '');
    const suffix = segments.map(encodeURIComponent).join('/');
    url.pathname = `${prefix}/${suffix}`;
    return url;
  }

  async #jsonRequest({
    method = 'GET',
    url,
    body = null,
    context,
  }) {
    const response = await this.#openResponse({
      method,
      url,
      body,
      context,
    });
    return decodeJsonResponse(response, this.jobTimeoutMs, context);
  }

  #openResponse({
    method = 'GET',
    url,
    body = null,
    context,
    authorized = true,
  }) {
    if (authorized && !this.apiToken) {
      return Promise.reject(new Error('GATEWAY_API_TOKEN_REQUIRED'));
    }
    const serializedBody = body === null ? null : JSON.stringify(body);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        callback(value);
      };
      const request = httpsRequest(
        url,
        {
          method,
          agent: this.agent,
          headers: {
            accept: 'application/json, text/event-stream',
            ...(authorized
              ? { authorization: `Bearer ${this.apiToken}` }
              : {}),
            ...(serializedBody === null
              ? {}
              : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(serializedBody),
              }),
          },
        },
        (response) => finish(resolve, response),
      );
      const timer = setTimeout(() => {
        request.destroy(new Error('GATEWAY_CONNECT_TIMEOUT'));
      }, this.connectTimeoutMs);

      request.once('error', (error) => {
        finish(reject, new Error(`${context}: ${error.message}`));
      });
      if (serializedBody !== null) {
        request.write(serializedBody);
      }
      request.end();
    });
  }
}

export const createGatewayClient = async (env = process.env) =>
  new GatewayClient(await loadGatewaySettings(env));
