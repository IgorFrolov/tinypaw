import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createResponse } from '../src/openai-client.js';

let server;
let requestBody;
const originalBaseURL = process.env.OPENAI_BASE_URL;
const originalApiKey = process.env.OPENAI_API_KEY;

const writeEvent = (response, event) => {
  response.write(`event: ${event.type}\n`);
  response.write(`data: ${JSON.stringify(event)}\n\n`);
};

before(async () => {
  server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
    });
    writeEvent(response, {
      type: 'response.created',
      sequence_number: 0,
      response: {
        id: 'resp_stream_test',
        status: 'in_progress',
        output: [],
      },
    });
    writeEvent(response, {
      type: 'response.output_text.delta',
      sequence_number: 1,
      item_id: 'msg_stream_test',
      output_index: 0,
      content_index: 0,
      delta: 'hello ',
      logprobs: [],
    });
    writeEvent(response, {
      type: 'response.output_text.delta',
      sequence_number: 2,
      item_id: 'msg_stream_test',
      output_index: 0,
      content_index: 0,
      delta: 'stream',
      logprobs: [],
    });
    writeEvent(response, {
      type: 'response.completed',
      sequence_number: 3,
      response: {
        id: 'resp_stream_test',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: 'hello stream',
              },
            ],
          },
        ],
      },
    });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}`;
  delete process.env.OPENAI_API_KEY;
});

after(async () => {
  if (originalBaseURL === undefined) {
    delete process.env.OPENAI_BASE_URL;
  } else {
    process.env.OPENAI_BASE_URL = originalBaseURL;
  }
  if (originalApiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = originalApiKey;
  }
  server.close();
  await once(server, 'close');
});

test('requests and consumes an OpenAI-compatible Responses SSE stream', async () => {
  const deltas = [];
  const response = await createResponse({
    model: 'stream-model',
    instructions: 'test',
    input: 'hello',
    tools: [],
    onEvent: async (event) => {
      if (event.type === 'response.output_text.delta') {
        deltas.push(event.delta);
      }
    },
  });

  assert.equal(requestBody.stream, true);
  assert.equal(requestBody.store, true);
  assert.equal(response.id, 'resp_stream_test');
  assert.equal(response.output_text, 'hello stream');
  assert.deepEqual(deltas, ['hello ', 'stream']);
});
