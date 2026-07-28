#!/usr/bin/env node

import 'dotenv/config';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { unreadJobStreamEvents } from './queue/job-stream.js';

const jsonHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

const positiveNumber = (name, fallback) => {
  const value = Number(process.env[name] || fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`INVALID_ENV:${name}`);
  }
  return value;
};

const secureEqual = (left, right) => {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length
    && timingSafeEqual(leftBuffer, rightBuffer)
  );
};

const sendJson = (response, statusCode, body, extraHeaders = {}) => {
  response.writeHead(statusCode, { ...jsonHeaders, ...extraHeaders });
  response.end(JSON.stringify(body));
};

const openAIError = (
  message,
  {
    statusCode = 400,
    type = 'invalid_request_error',
    param = null,
    code = null,
  } = {},
) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.openAI = { type, param, code };
  return error;
};

const sendOpenAIError = (response, error) => {
  const statusCode = error.statusCode || 500;
  const details = error.openAI || {
    type: statusCode >= 500 ? 'server_error' : 'invalid_request_error',
    param: null,
    code:
      error.message === 'INVALID_JSON'
        ? 'invalid_json'
        : error.message === 'REQUEST_TOO_LARGE'
          ? 'request_too_large'
          : statusCode >= 500
            ? 'internal_error'
            : 'invalid_request',
  };
  sendJson(response, statusCode, {
    error: {
      message: statusCode === 500 ? 'Internal server error' : error.message,
      type: details.type,
      param: details.param,
      code: details.code,
    },
  });
};

const readJson = (request, maxBytes) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let exceeded = false;

    request.on('data', (chunk) => {
      if (exceeded) {
        return;
      }
      bytes += chunk.length;
      if (bytes > maxBytes) {
        exceeded = true;
        const error = new Error('REQUEST_TOO_LARGE');
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (exceeded) {
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('INVALID_JSON');
        error.statusCode = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });

const bearerToken = (request) => {
  const authorization = request.headers.authorization;
  return authorization?.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : null;
};

const eventsToken = (apiToken, jobId) =>
  createHmac('sha256', apiToken)
    .update(`tinypaw-events:${jobId}`)
    .digest('base64url');

const isApiAuthorized = (request, apiToken) => {
  const provided = bearerToken(request);
  return provided !== null && secureEqual(provided, apiToken);
};

const isEventsAuthorized = (request, url, apiToken, jobId) => {
  if (isApiAuthorized(request, apiToken)) {
    return true;
  }
  const provided = url.searchParams.get('token');
  return (
    provided !== null
    && secureEqual(provided, eventsToken(apiToken, jobId))
  );
};

const sendEvent = (response, event, data) => {
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(data)}\n\n`);
};

const sendOpenAIEvent = (response, event) => {
  sendEvent(response, event.type, event);
};

const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const openAIModelObject = (model) => ({
  id: model,
  object: 'model',
  created: 0,
  owned_by: 'tinypaw',
});

const validateOpenAIResponseRequest = (body, model) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw openAIError('Request body must be a JSON object.');
  }

  const supportedParameters = new Set([
    'input',
    'instructions',
    'model',
    'stream',
  ]);
  const unsupportedParameter = Object.keys(body).find(
    (key) => !supportedParameters.has(key),
  );
  if (unsupportedParameter) {
    throw openAIError(
      `Unsupported parameter: ${unsupportedParameter}`,
      {
        param: unsupportedParameter,
        code: 'unsupported_parameter',
      },
    );
  }

  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw openAIError('Missing required parameter: model', {
      param: 'model',
      code: 'missing_required_parameter',
    });
  }
  if (body.model.trim() !== model) {
    throw openAIError(`The model '${body.model.trim()}' does not exist.`, {
      statusCode: 404,
      type: 'invalid_request_error',
      param: 'model',
      code: 'model_not_found',
    });
  }

  const stringInput =
    typeof body.input === 'string' ? body.input.trim() : null;
  const arrayInput = Array.isArray(body.input) && body.input.length > 0;
  if (!stringInput && !arrayInput) {
    throw openAIError(
      "Invalid 'input': expected a non-empty string or array.",
      {
        param: 'input',
        code: 'invalid_value',
      },
    );
  }

  if (
    body.instructions !== undefined
    && body.instructions !== null
    && typeof body.instructions !== 'string'
  ) {
    throw openAIError(
      "Invalid 'instructions': expected a string or null.",
      {
        param: 'instructions',
        code: 'invalid_type',
      },
    );
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw openAIError("Invalid 'stream': expected a boolean.", {
      param: 'stream',
      code: 'invalid_type',
    });
  }

  return {
    input: stringInput ?? body.input,
    instructions: body.instructions,
    stream: body.stream === true,
  };
};

const openAIResponse = ({
  responseId,
  messageId,
  createdAt,
  completedAt = null,
  instructions,
  model,
  result = null,
  status,
}) => ({
  id: responseId,
  object: 'response',
  created_at: createdAt,
  completed_at: completedAt,
  status,
  background: false,
  error: null,
  incomplete_details: null,
  instructions: instructions ?? null,
  max_output_tokens: null,
  max_tool_calls: null,
  model,
  output:
    result === null
      ? []
      : [
          {
            id: messageId,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                annotations: [],
                logprobs: [],
                text: String(result),
              },
            ],
          },
        ],
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: null, summary: null },
  service_tier: 'default',
  store: true,
  temperature: 1,
  text: { format: { type: 'text' } },
  tool_choice: 'auto',
  tools: [],
  top_logprobs: 0,
  top_p: 1,
  truncation: 'disabled',
  usage: null,
  user: null,
  metadata: {},
});

const openAIMessage = (messageId, text, status) => ({
  id: messageId,
  type: 'message',
  status,
  role: 'assistant',
  content:
    text === null
      ? []
      : [
          {
            type: 'output_text',
            annotations: [],
            logprobs: [],
            text,
          },
        ],
});

const terminalJob = async ({
  response,
  queue,
  jobId,
  pollIntervalMs,
}) => {
  while (!response.destroyed) {
    const job = await queue.getJob(jobId);
    if (!job) {
      throw openAIError(`No response job found for '${jobId}'.`, {
        statusCode: 404,
        code: 'response_not_found',
      });
    }

    const state = await job.getState();
    if (state === 'completed') {
      return (await queue.getJob(jobId)) || job;
    }
    if (state === 'failed') {
      const failedJob = (await queue.getJob(jobId)) || job;
      throw openAIError(
        failedJob.failedReason || 'Response generation failed.',
        {
          statusCode: 500,
          type: 'server_error',
          code: 'response_failed',
        },
      );
    }

    await wait(pollIntervalMs);
  }

  return null;
};

const streamOpenAIResponse = async ({
  request,
  response,
  queue,
  jobId,
  context,
  pollIntervalMs,
  heartbeatMs,
}) => {
  let job = await queue.getJob(jobId);
  if (!job) {
    throw openAIError(`No response job found for '${jobId}'.`, {
      statusCode: 404,
      code: 'response_not_found',
    });
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-request-id': context.responseId,
  });
  let sequenceNumber = 0;
  const send = (event) => {
    sendOpenAIEvent(response, {
      ...event,
      sequence_number: sequenceNumber,
    });
    sequenceNumber += 1;
  };

  const inProgressResponse = openAIResponse({
    ...context,
    status: 'in_progress',
  });
  send({
    type: 'response.created',
    response: inProgressResponse,
  });
  send({
    type: 'response.in_progress',
    response: inProgressResponse,
  });
  send({
    type: 'response.output_item.added',
    output_index: 0,
    item: openAIMessage(context.messageId, null, 'in_progress'),
  });
  send({
    type: 'response.content_part.added',
    item_id: context.messageId,
    output_index: 0,
    content_index: 0,
    part: {
      type: 'output_text',
      annotations: [],
      logprobs: [],
      text: '',
    },
  });

  let closed = false;
  let lastStreamSequence = 0;
  let lastHeartbeatAt = Date.now();
  let streamedText = '';
  response.on('close', () => {
    closed = true;
  });

  while (!closed) {
    if (!job) {
      send({
        type: 'error',
        code: 'response_not_found',
        message: `No response job found for '${jobId}'.`,
        param: null,
      });
      response.end();
      return;
    }

    const state = await job.getState();
    if (state === 'completed' || state === 'failed') {
      job = (await queue.getJob(jobId)) || job;
    }

    const streamEvents = unreadJobStreamEvents(
      job.progress,
      lastStreamSequence,
    );
    for (const event of streamEvents) {
      lastStreamSequence = event.sequence;
      if (event.type !== 'response.output_text.delta' || !event.delta) {
        continue;
      }
      streamedText += event.delta;
      send({
        type: 'response.output_text.delta',
        item_id: context.messageId,
        output_index: 0,
        content_index: 0,
        delta: event.delta,
        logprobs: [],
      });
    }

    if (state === 'completed') {
      const result = String(job.returnvalue ?? '');
      if (result.startsWith(streamedText) && result !== streamedText) {
        const delta = result.slice(streamedText.length);
        streamedText = result;
        send({
          type: 'response.output_text.delta',
          item_id: context.messageId,
          output_index: 0,
          content_index: 0,
          delta,
          logprobs: [],
        });
      }

      send({
        type: 'response.output_text.done',
        item_id: context.messageId,
        output_index: 0,
        content_index: 0,
        text: result,
        logprobs: [],
      });
      const completedPart = {
        type: 'output_text',
        annotations: [],
        logprobs: [],
        text: result,
      };
      send({
        type: 'response.content_part.done',
        item_id: context.messageId,
        output_index: 0,
        content_index: 0,
        part: completedPart,
      });
      send({
        type: 'response.output_item.done',
        output_index: 0,
        item: openAIMessage(context.messageId, result, 'completed'),
      });
      send({
        type: 'response.completed',
        response: openAIResponse({
          ...context,
          completedAt: Math.floor(Date.now() / 1000),
          result,
          status: 'completed',
        }),
      });
      response.end();
      return;
    }

    if (state === 'failed') {
      send({
        type: 'error',
        code: 'response_failed',
        message: job.failedReason || 'Response generation failed.',
        param: null,
      });
      response.end();
      return;
    }

    if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
      response.write(': heartbeat\n\n');
      lastHeartbeatAt = Date.now();
    }

    await wait(pollIntervalMs);
    job = await queue.getJob(jobId);
  }
};

const streamJob = async ({
  request,
  response,
  queue,
  jobId,
  pollIntervalMs,
  heartbeatMs,
}) => {
  let job = await queue.getJob(jobId);
  if (!job) {
    sendJson(response, 404, { error: 'JOB_NOT_FOUND' });
    return;
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  response.write('retry: 1000\n\n');

  let closed = false;
  let lastState = null;
  let lastStreamSequence = 0;
  let lastHeartbeatAt = Date.now();
  response.on('close', () => {
    closed = true;
  });

  while (!closed) {
    if (!job) {
      sendEvent(response, 'error', { jobId, error: 'JOB_NOT_FOUND' });
      response.end();
      return;
    }

    const state = await job.getState();
    if (state === 'completed' || state === 'failed') {
      const terminalJob = await queue.getJob(jobId);
      if (!terminalJob) {
        sendEvent(response, 'error', { jobId, error: 'JOB_NOT_FOUND' });
        response.end();
        return;
      }
      job = terminalJob;
    }

    if (state !== lastState) {
      sendEvent(response, 'state', { jobId, state });
      lastState = state;
    }

    const streamEvents = unreadJobStreamEvents(
      job.progress,
      lastStreamSequence,
    );
    for (const event of streamEvents) {
      sendEvent(response, event.type, {
        jobId,
        turnId: job.data.turnId,
        sessionId: job.data.sessionId,
        ...event,
      });
      lastStreamSequence = event.sequence;
    }

    if (state === 'completed') {
      sendEvent(response, 'completed', {
        jobId,
        turnId: job.data.turnId,
        sessionId: job.data.sessionId,
        result: job.returnvalue,
      });
      response.end();
      return;
    }

    if (state === 'failed') {
      sendEvent(response, 'failed', {
        jobId,
        turnId: job.data.turnId,
        sessionId: job.data.sessionId,
        error: job.failedReason || 'JOB_FAILED',
      });
      response.end();
      return;
    }

    if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
      response.write(': heartbeat\n\n');
      lastHeartbeatAt = Date.now();
    }

    await wait(pollIntervalMs);
    job = await queue.getJob(jobId);
  }
};

export const createGatewayHandler = ({
  queue,
  sessions,
  skills,
  apiToken,
  pollIntervalMs = 250,
  heartbeatMs = 15000,
  maxBodyBytes = 65536,
  openAIModel = 'tinypaw',
  logger = console,
}) => {
  if (!apiToken) {
    throw new Error('GATEWAY_API_TOKEN_REQUIRED');
  }
  if (typeof openAIModel !== 'string' || !openAIModel.trim()) {
    throw new Error('GATEWAY_OPENAI_MODEL_INVALID');
  }
  const compatibleModel = openAIModel.trim();

  return async (request, response) => {
    let isOpenAIRequest = false;
    try {
      const url = new URL(request.url, 'https://gateway.invalid');
      isOpenAIRequest =
        url.pathname === '/v1/responses'
        || url.pathname === '/v1/models'
        || url.pathname.startsWith('/v1/models/');

      if (request.method === 'GET' && url.pathname === '/health') {
        await queue.waitUntilReady();
        sendJson(response, 200, { status: 'ok' });
        return;
      }

      const eventMatch = url.pathname.match(
        /^\/v1\/turns\/([^/]+)\/events$/,
      );
      if (request.method === 'GET' && eventMatch) {
        const jobId = decodeURIComponent(eventMatch[1]);
        if (!isEventsAuthorized(request, url, apiToken, jobId)) {
          sendJson(response, 401, { error: 'UNAUTHORIZED' });
          return;
        }
        await streamJob({
          request,
          response,
          queue,
          jobId,
          pollIntervalMs,
          heartbeatMs,
        });
        return;
      }

      if (
        url.pathname.startsWith('/v1/')
        && !isApiAuthorized(request, apiToken)
      ) {
        if (isOpenAIRequest) {
          sendOpenAIError(
            response,
            openAIError('Invalid authentication credentials.', {
              statusCode: 401,
              type: 'authentication_error',
              code: 'invalid_api_key',
            }),
          );
        } else {
          sendJson(response, 401, { error: 'UNAUTHORIZED' });
        }
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/models') {
        sendJson(response, 200, {
          object: 'list',
          data: [openAIModelObject(compatibleModel)],
        });
        return;
      }

      const modelMatch = url.pathname.match(/^\/v1\/models\/([^/]+)$/);
      if (request.method === 'GET' && modelMatch) {
        const requestedModel = decodeURIComponent(modelMatch[1]);
        if (requestedModel !== compatibleModel) {
          throw openAIError(
            `The model '${requestedModel}' does not exist.`,
            {
              statusCode: 404,
              param: 'model',
              code: 'model_not_found',
            },
          );
        }
        sendJson(response, 200, openAIModelObject(compatibleModel));
        return;
      }

      if (request.method === 'POST' && url.pathname === '/v1/responses') {
        const body = await readJson(request, maxBodyBytes);
        const requestOptions = validateOpenAIResponseRequest(
          body,
          compatibleModel,
        );
        const turnId = randomUUID();
        const sessionId = `sess_${randomUUID()}`;
        const responseId = `resp_${turnId.replaceAll('-', '')}`;
        const context = {
          responseId,
          messageId: `msg_${turnId.replaceAll('-', '')}`,
          createdAt: Math.floor(Date.now() / 1000),
          instructions: requestOptions.instructions,
          model: compatibleModel,
        };
        const job = await queue.enqueueTurn({
          turnId,
          sessionId,
          input: requestOptions.input,
          instructions: requestOptions.instructions,
        });

        if (requestOptions.stream) {
          await streamOpenAIResponse({
            request,
            response,
            queue,
            jobId: String(job.id),
            context,
            pollIntervalMs,
            heartbeatMs,
          });
          return;
        }

        const completedJob = await terminalJob({
          response,
          queue,
          jobId: String(job.id),
          pollIntervalMs,
        });
        if (!completedJob) {
          return;
        }
        sendJson(
          response,
          200,
          openAIResponse({
            ...context,
            completedAt: Math.floor(Date.now() / 1000),
            result: completedJob.returnvalue,
            status: 'completed',
          }),
          { 'x-request-id': responseId },
        );
        return;
      }

      if (request.method === 'POST' && url.pathname === '/v1/turns') {
        const body = await readJson(request, maxBodyBytes);
        const input = typeof body.input === 'string' ? body.input.trim() : '';
        if (!input) {
          sendJson(response, 400, { error: 'PROMPT_REQUIRED' });
          return;
        }
        if (
          body.sessionId !== undefined
          && (typeof body.sessionId !== 'string' || !body.sessionId.trim())
        ) {
          sendJson(response, 400, { error: 'SESSION_ID_INVALID' });
          return;
        }

        const turnId = randomUUID();
        const sessionId = body.sessionId?.trim() || `sess_${randomUUID()}`;
        const job = await queue.enqueueTurn({ turnId, sessionId, input });
        const token = eventsToken(apiToken, String(job.id));
        const eventPath = `/v1/turns/${encodeURIComponent(job.id)}/events`;
        sendJson(
          response,
          202,
          {
            jobId: String(job.id),
            turnId,
            sessionId,
            eventsUrl: `${eventPath}?token=${encodeURIComponent(token)}`,
          },
          { location: eventPath },
        );
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/sessions') {
        sendJson(response, 200, { sessions: await sessions.list() });
        return;
      }

      const sessionMatch = url.pathname.match(/^\/v1\/sessions\/([^/]+)$/);
      if (request.method === 'GET' && sessionMatch) {
        const session = await sessions.get(
          decodeURIComponent(sessionMatch[1]),
        );
        if (!session) {
          sendJson(response, 404, { error: 'SESSION_NOT_FOUND' });
          return;
        }
        sendJson(response, 200, { session });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/v1/skills') {
        sendJson(response, 200, { skills: await skills.listSkills() });
        return;
      }

      const skillMatch = url.pathname.match(/^\/v1\/skills\/([^/]+)$/);
      if (request.method === 'GET' && skillMatch) {
        const skill = await skills.getSkill(
          decodeURIComponent(skillMatch[1]),
        );
        if (!skill) {
          sendJson(response, 404, { error: 'SKILL_NOT_FOUND' });
          return;
        }
        sendJson(response, 200, { skill });
        return;
      }

      if (request.method === 'PUT' && skillMatch) {
        const name = decodeURIComponent(skillMatch[1]);
        const body = await readJson(request, maxBodyBytes);
        const content =
          typeof body.content === 'string' ? body.content.trim() : '';
        if (!content) {
          sendJson(response, 400, { error: 'SKILL_CONTENT_REQUIRED' });
          return;
        }
        sendJson(response, 200, {
          skill: await skills.putSkill(name, content),
        });
        return;
      }

      sendJson(response, 404, { error: 'NOT_FOUND' });
    } catch (error) {
      if (response.headersSent) {
        if (!response.writableEnded) {
          logger.error(`Gateway SSE stream failed: ${error.message}`);
          if (isOpenAIRequest) {
            sendOpenAIEvent(response, {
              type: 'error',
              code: 'internal_error',
              message: 'Internal server error',
              param: null,
            });
          } else {
            sendEvent(response, 'error', {
              error: 'INTERNAL_ERROR',
            });
          }
          response.end();
        }
        return;
      }

      const statusCode = error.statusCode || 500;
      if (statusCode === 500) {
        logger.error(`Gateway request failed: ${error.message}`);
      }
      if (isOpenAIRequest) {
        sendOpenAIError(response, error);
      } else {
        sendJson(response, statusCode, {
          error: statusCode === 500 ? 'INTERNAL_ERROR' : error.message,
        });
      }
    }
  };
};

export const startGateway = async () => {
  const apiToken =
    process.env.GATEWAY_API_TOKEN
    || (
      process.env.GATEWAY_API_TOKEN_FILE
      && readFileSync(process.env.GATEWAY_API_TOKEN_FILE, 'utf8').trim()
    );
  if (!apiToken) {
    throw new Error('GATEWAY_API_TOKEN_REQUIRED');
  }

  const certPath = process.env.GATEWAY_TLS_CERT_FILE;
  const keyPath = process.env.GATEWAY_TLS_KEY_FILE;
  if (!certPath || !keyPath) {
    throw new Error('GATEWAY_TLS_FILES_REQUIRED');
  }

  const { agentQueue, closeAgentQueue, enqueueTurn } =
    await import('./queue/agent-queue.js');
  const { sessionService } = await import('./services/session-service.js');
  const { skillService } = await import('./services/skill-service.js');
  const { closeRedis } = await import('./redis/client.js');
  const handler = createGatewayHandler({
    queue: {
      enqueueTurn,
      getJob: (jobId) => agentQueue.getJob(jobId),
      waitUntilReady: () => agentQueue.waitUntilReady(),
    },
    sessions: sessionService,
    skills: skillService,
    apiToken,
    pollIntervalMs: positiveNumber('GATEWAY_POLL_INTERVAL_MS', 250),
    heartbeatMs: positiveNumber('GATEWAY_HEARTBEAT_MS', 15000),
    maxBodyBytes: positiveNumber('GATEWAY_MAX_BODY_BYTES', 65536),
    openAIModel: process.env.GATEWAY_OPENAI_MODEL || 'tinypaw',
  });
  const server = createServer(
    {
      cert: readFileSync(certPath),
      key: readFileSync(keyPath),
      minVersion: 'TLSv1.2',
    },
    handler,
  );
  const host = process.env.GATEWAY_HOST || '0.0.0.0';
  const port = positiveNumber('GATEWAY_PORT', 8443);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(`HTTPS gateway ready on ${host}:${port}.`);

  const shutdown = async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all([closeAgentQueue(), closeRedis()]);
  };
  process.once('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });

  return server;
};

const isMain =
  process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startGateway().catch((error) => {
    console.error(`Gateway failed: ${error.message}`);
    process.exit(1);
  });
}
