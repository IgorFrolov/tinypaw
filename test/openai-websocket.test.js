import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { createResponsesSession } from '../src/openai-client.js';
import { resolveOpenAIWebSocketURL } from '../src/openai-websocket.js';

let server;
let connectionCount = 0;
let authorization;
const requests = [];
const originalEnvironment = {
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
  OPENAI_TIMEOUT_MS: process.env.OPENAI_TIMEOUT_MS,
  OPENAI_TRANSPORT: process.env.OPENAI_TRANSPORT,
  OPENAI_WEBSOCKET_URL: process.env.OPENAI_WEBSOCKET_URL,
};

const restoreEnvironment = () => {
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
};

before(async () => {
  server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    path: '/v1/responses',
  });
  await once(server, 'listening');
  const { port } = server.address();

  server.on('connection', (socket, request) => {
    connectionCount += 1;
    authorization = request.headers.authorization;
    socket.on('message', (data) => {
      const body = JSON.parse(data.toString('utf8'));
      requests.push(body);
      const index = requests.length;
      const responseId = `resp_ws_${index}`;

      socket.send(JSON.stringify({
        type: 'response.created',
        response: {
          id: responseId,
          status: 'in_progress',
          output: [],
        },
      }));

      if (index === 1) {
        socket.send(JSON.stringify({
          type: 'response.completed',
          response: {
            id: responseId,
            status: 'completed',
            output: [
              {
                type: 'function_call',
                call_id: 'call_ws_1',
                name: 'load_skill',
                arguments: '{"name":"reviewer"}',
              },
            ],
          },
        }));
        return;
      }

      socket.send(JSON.stringify({
        type: 'response.output_text.delta',
        delta: 'websocket ',
      }));
      socket.send(JSON.stringify({
        type: 'response.output_text.delta',
        delta: 'result',
      }));
      socket.send(JSON.stringify({
        type: 'response.completed',
        response: {
          id: responseId,
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: 'websocket result',
                },
              ],
            },
          ],
        },
      }));
    });
  });

  process.env.OPENAI_TRANSPORT = 'websocket';
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.OPENAI_TIMEOUT_MS = '2000';
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_WEBSOCKET_URL;
});

after(async () => {
  restoreEnvironment();
  server.close();
  await once(server, 'close');
});

test('derives the Responses WebSocket endpoint and validates overrides', () => {
  assert.equal(
    resolveOpenAIWebSocketURL({
      baseURL: 'https://api.openai.com/v1',
    }),
    'wss://api.openai.com/v1/responses',
  );
  assert.equal(
    resolveOpenAIWebSocketURL({
      baseURL: 'http://localhost:1234/custom/v1',
    }),
    'ws://localhost:1234/custom/v1/responses',
  );
  assert.equal(
    resolveOpenAIWebSocketURL({
      websocketURL: 'wss://provider.example/socket',
    }),
    'wss://provider.example/socket',
  );
  assert.throws(
    () => resolveOpenAIWebSocketURL({
      websocketURL: 'https://provider.example/socket',
    }),
    /OPENAI_WEBSOCKET_URL_INVALID/,
  );
});

test('reuses one WebSocket for response.create continuation', async () => {
  const eventTypes = [];
  const session = createResponsesSession();
  try {
    const first = await session.createResponse({
      model: 'ws-model',
      instructions: 'test websocket mode',
      input: 'use a tool',
      tools: [],
      onEvent: async (event) => eventTypes.push(event.type),
    });

    assert.equal(first.id, 'resp_ws_1');
    assert.equal(first.output[0].type, 'function_call');

    const second = await session.createResponse({
      model: 'ws-model',
      instructions: 'test websocket mode',
      input: [
        {
          type: 'function_call_output',
          call_id: 'call_ws_1',
          output: 'tool result',
        },
      ],
      tools: [],
      previousResponseId: first.id,
      onEvent: async (event) => eventTypes.push(event.type),
    });

    assert.equal(second.id, 'resp_ws_2');
    assert.equal(second.output_text, 'websocket result');
  } finally {
    await session.close();
  }

  assert.equal(connectionCount, 1);
  assert.equal(authorization, 'Bearer local-api');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].type, 'response.create');
  assert.equal(requests[0].store, true);
  assert.equal('stream' in requests[0], false);
  assert.equal('background' in requests[0], false);
  assert.equal('previous_response_id' in requests[0], false);
  assert.equal(requests[1].previous_response_id, 'resp_ws_1');
  assert.deepEqual(requests[1].input, [
    {
      type: 'function_call_output',
      call_id: 'call_ws_1',
      output: 'tool result',
    },
  ]);
  assert.deepEqual(eventTypes, [
    'response.created',
    'response.completed',
    'response.created',
    'response.output_text.delta',
    'response.output_text.delta',
    'response.completed',
  ]);
});
