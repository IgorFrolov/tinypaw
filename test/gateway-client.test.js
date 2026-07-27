import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadGatewaySettings,
  normalizeGatewayURL,
  parseResponseDeltaSSEEvent,
  parseTerminalSSEEvent,
  resolveGatewayEventsURL,
} from '../src/gateway-client.js';

test('gateway client requires HTTPS and normalizes trailing slashes', () => {
  assert.equal(
    normalizeGatewayURL('https://gateway.example/tinypaw/').toString(),
    'https://gateway.example/tinypaw',
  );
  assert.throws(
    () => normalizeGatewayURL('http://localhost:8443'),
    /GATEWAY_HTTPS_REQUIRED/,
  );
  assert.throws(
    () => normalizeGatewayURL('not a URL'),
    /GATEWAY_URL_INVALID/,
  );
});

test('gateway client settings accept a direct token and timeouts', async () => {
  const settings = await loadGatewaySettings({
    GATEWAY_URL: 'https://gateway.example',
    GATEWAY_API_TOKEN: '  test-token  ',
    GATEWAY_CONNECT_TIMEOUT_MS: '1250',
    JOB_TIMEOUT_MS: '9000',
  });

  assert.equal(settings.apiToken, 'test-token');
  assert.equal(settings.connectTimeoutMs, 1250);
  assert.equal(settings.jobTimeoutMs, 9000);
});

test('gateway client rejects cross-origin SSE URLs before authorization', () => {
  const baseURL = normalizeGatewayURL('https://gateway.example');
  assert.throws(
    () =>
      resolveGatewayEventsURL(
        baseURL,
        'https://attacker.example/v1/turns/1/events',
      ),
    /GATEWAY_EVENTS_URL_INVALID/,
  );
});

test('gateway client decodes completed and failed SSE events', () => {
  assert.deepEqual(
    parseTerminalSSEEvent('completed', '{"result":"done"}'),
    { result: 'done' },
  );
  assert.equal(parseTerminalSSEEvent('state', '{"state":"active"}'), null);
  assert.throws(
    () => parseTerminalSSEEvent('failed', '{"error":"SESSION_LOCKED"}'),
    /SESSION_LOCKED/,
  );
  assert.throws(
    () => parseTerminalSSEEvent('completed', 'invalid'),
    /GATEWAY_SSE_INVALID_EVENT/,
  );
});

test('gateway client decodes Responses API text deltas', () => {
  assert.equal(
    parseResponseDeltaSSEEvent(
      'response.output_text.delta',
      '{"delta":"hello"}',
    ),
    'hello',
  );
  assert.equal(parseResponseDeltaSSEEvent('state', '{}'), null);
  assert.throws(
    () =>
      parseResponseDeltaSSEEvent(
        'response.output_text.delta',
        '{"delta":42}',
      ),
    /GATEWAY_SSE_INVALID_EVENT/,
  );
});
