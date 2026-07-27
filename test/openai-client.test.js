import test from 'node:test';
import assert from 'node:assert/strict';
import {
  consumeResponseStream,
  getOpenAIConfig,
  isLocalOpenAIBaseURL,
  normalizeOpenAIBaseURL,
} from '../src/openai-client.js';

test('normalizes an origin-only OpenAI-compatible URL to /v1', () => {
  assert.equal(
    normalizeOpenAIBaseURL('http://127.0.0.1:1234'),
    'http://127.0.0.1:1234/v1',
  );
  assert.equal(
    normalizeOpenAIBaseURL('http://localhost:1234/'),
    'http://localhost:1234/v1',
  );
  assert.equal(
    normalizeOpenAIBaseURL('http://localhost:1234/v1/'),
    'http://localhost:1234/v1',
  );
});

test('detects loopback OpenAI-compatible endpoints', () => {
  assert.equal(isLocalOpenAIBaseURL('http://127.0.0.1:1234/v1'), true);
  assert.equal(isLocalOpenAIBaseURL('http://localhost:1234/v1'), true);
  assert.equal(
    isLocalOpenAIBaseURL('http://host.docker.internal:1234/v1'),
    true,
  );
  assert.equal(isLocalOpenAIBaseURL('https://api.openai.com/v1'), false);
});

test('rejects an invalid OpenAI-compatible URL', () => {
  assert.throws(
    () => normalizeOpenAIBaseURL('not-a-url'),
    /OPENAI_BASE_URL_INVALID/,
  );
});

test('rejects an unsupported provider transport', () => {
  const originalTransport = process.env.OPENAI_TRANSPORT;
  process.env.OPENAI_TRANSPORT = 'unsupported';
  try {
    assert.throws(
      () => getOpenAIConfig(),
      /OPENAI_TRANSPORT_INVALID/,
    );
  } finally {
    if (originalTransport === undefined) {
      delete process.env.OPENAI_TRANSPORT;
    } else {
      process.env.OPENAI_TRANSPORT = originalTransport;
    }
  }
});

test('consumes typed Responses API stream events', async () => {
  const seen = [];
  const stream = (async function* responseEvents() {
    yield {
      type: 'response.created',
      response: { id: 'resp_1', status: 'in_progress' },
    };
    yield {
      type: 'response.output_text.delta',
      delta: 'streamed ',
    };
    yield {
      type: 'response.output_text.delta',
      delta: 'text',
    };
    yield {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'streamed text' }],
          },
        ],
      },
    };
  })();

  const response = await consumeResponseStream(stream, async (event) => {
    seen.push(event.type);
  });

  assert.equal(response.id, 'resp_1');
  assert.equal(response.output_text, 'streamed text');
  assert.deepEqual(seen, [
    'response.created',
    'response.output_text.delta',
    'response.output_text.delta',
    'response.completed',
  ]);
});

test('rejects failed and unterminated Responses API streams', async () => {
  const failed = (async function* failedEvents() {
    yield {
      type: 'response.failed',
      response: { error: { message: 'provider failed' } },
    };
  })();
  await assert.rejects(
    consumeResponseStream(failed),
    /provider failed/,
  );

  const ended = (async function* endedEvents() {
    yield {
      type: 'response.created',
      response: { id: 'resp_2' },
    };
  })();
  await assert.rejects(
    consumeResponseStream(ended),
    /OPENAI_STREAM_ENDED/,
  );
});
