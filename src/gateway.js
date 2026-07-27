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

const wait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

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
  logger = console,
}) => {
  if (!apiToken) {
    throw new Error('GATEWAY_API_TOKEN_REQUIRED');
  }

  return async (request, response) => {
    try {
      const url = new URL(request.url, 'https://gateway.invalid');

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
        sendJson(response, 401, { error: 'UNAUTHORIZED' });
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
          sendEvent(response, 'error', {
            error: 'INTERNAL_ERROR',
          });
          response.end();
        }
        return;
      }

      const statusCode = error.statusCode || 500;
      if (statusCode === 500) {
        logger.error(`Gateway request failed: ${error.message}`);
      }
      sendJson(response, statusCode, {
        error: statusCode === 500 ? 'INTERNAL_ERROR' : error.message,
      });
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
