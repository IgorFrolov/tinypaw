import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
