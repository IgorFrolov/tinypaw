import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createGatewayHandler } from '../src/gateway.js';

const apiToken = 'gateway-test-token';
let server;
let baseUrl;
let enqueued;
const storedSkills = new Map([['reviewer', 'Review carefully']]);

const completeProgress = {
  type: 'openai.responses',
  events: [
    {
      sequence: 1,
      type: 'response.created',
      step: 1,
      responseId: 'resp_gateway',
      status: 'in_progress',
    },
    {
      sequence: 2,
      type: 'response.output_text.delta',
      step: 1,
      delta: 'gateway result',
      itemId: 'msg_gateway',
      outputIndex: 0,
      contentIndex: 0,
    },
    {
      sequence: 3,
      type: 'response.completed',
      step: 1,
      responseId: 'resp_gateway',
      status: 'completed',
    },
  ],
};

const staleProgress = () => ({
  type: completeProgress.type,
  events: completeProgress.events.slice(0, 1),
});

const job = {
  data: {
    turnId: 'turn-test',
    sessionId: 'session-test',
  },
  returnvalue: null,
  failedReason: null,
  terminalReady: false,
  progress: staleProgress(),
  stateReads: 0,
  async getState() {
    this.stateReads += 1;
    if (this.stateReads === 1) {
      return 'waiting';
    }
    this.terminalReady = true;
    return 'completed';
  },
};

const queue = {
  async enqueueTurn(data) {
    enqueued = data;
    job.data = data;
    job.stateReads = 0;
    job.terminalReady = false;
    job.returnvalue = null;
    job.progress = staleProgress();
    return { id: '42' };
  },
  async getJob(jobId) {
    if (job.terminalReady) {
      job.returnvalue = 'gateway result';
      job.progress = completeProgress;
    }
    return jobId === '42' ? job : null;
  },
  async waitUntilReady() {},
};

const sessions = {
  async list() {
    return [
      {
        id: 'session-test',
        status: 'created',
        version: '2',
        updatedAt: '123',
      },
    ];
  },
  async get(sessionId) {
    return sessionId === 'session-test'
      ? { id: sessionId, status: 'created', events: [] }
      : null;
  },
};

const skills = {
  async listSkills() {
    return [...storedSkills.keys()].sort();
  },
  async getSkill(name) {
    const content = storedSkills.get(name);
    return content ? { name, content, updatedAt: '123' } : null;
  },
  async putSkill(name, content) {
    storedSkills.set(name, content);
    return { name, content, updatedAt: '456' };
  },
};

before(async () => {
  server = createServer(
    createGatewayHandler({
      queue,
      sessions,
      skills,
      apiToken,
      pollIntervalMs: 1,
      heartbeatMs: 10,
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  server.close();
  await once(server, 'close');
});

test('health reports readiness without authentication', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('turn submission requires a bearer token', async () => {
  const response = await fetch(`${baseUrl}/v1/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'UNAUTHORIZED' });
});

test('oversized turn requests are rejected before enqueueing', async () => {
  const response = await fetch(`${baseUrl}/v1/turns`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ input: 'x'.repeat(70000) }),
  });

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: 'REQUEST_TOO_LARGE' });
});

test('turn submission returns a scoped SSE URL', async () => {
  const response = await fetch(`${baseUrl}/v1/turns`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      input: '  hello gateway  ',
      sessionId: 'session-test',
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 202);
  assert.equal(body.jobId, '42');
  assert.equal(body.sessionId, 'session-test');
  assert.match(body.eventsUrl, /^\/v1\/turns\/42\/events\?token=/);
  assert.deepEqual(enqueued, {
    turnId: body.turnId,
    sessionId: 'session-test',
    input: 'hello gateway',
  });

  const streamResponse = await fetch(`${baseUrl}${body.eventsUrl}`);
  const stream = await streamResponse.text();
  assert.equal(streamResponse.status, 200);
  assert.match(
    streamResponse.headers.get('content-type'),
    /^text\/event-stream/,
  );
  assert.match(stream, /event: state\ndata: {"jobId":"42","state":"waiting"}/);
  assert.match(stream, /event: response\.created/);
  assert.match(stream, /event: response\.output_text\.delta/);
  assert.match(stream, /"delta":"gateway result"/);
  assert.match(stream, /event: response\.completed/);
  assert.match(stream, /event: completed/);
  assert.match(stream, /"result":"gateway result"/);
});

test('invalid scoped SSE tokens are rejected', async () => {
  const response = await fetch(
    `${baseUrl}/v1/turns/42/events?token=invalid`,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'UNAUTHORIZED' });
});

test('missing jobs return a JSON 404 before opening an event stream', async () => {
  const response = await fetch(`${baseUrl}/v1/turns/404/events`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'JOB_NOT_FOUND' });
});

test('sessions are read through authenticated gateway endpoints', async () => {
  const listResponse = await fetch(`${baseUrl}/v1/sessions`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(listResponse.status, 200);
  assert.equal((await listResponse.json()).sessions[0].id, 'session-test');

  const showResponse = await fetch(
    `${baseUrl}/v1/sessions/session-test`,
    { headers: { authorization: `Bearer ${apiToken}` } },
  );
  assert.equal(showResponse.status, 200);
  assert.equal((await showResponse.json()).session.id, 'session-test');
});

test('skills are read and written through authenticated gateway endpoints', async () => {
  const putResponse = await fetch(`${baseUrl}/v1/skills/new-skill`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ content: '  Stored remotely  ' }),
  });
  assert.equal(putResponse.status, 200);
  assert.equal((await putResponse.json()).skill.content, 'Stored remotely');

  const getResponse = await fetch(`${baseUrl}/v1/skills/new-skill`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(getResponse.status, 200);
  assert.equal((await getResponse.json()).skill.content, 'Stored remotely');
});
