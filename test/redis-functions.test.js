import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeRedisFunction,
  REDIS_FUNCTION_LIBRARY,
} from '../src/redis/functions.js';

test('Redis Function library is loaded once before FCALL', async () => {
  const calls = [];
  const client = {
    async call(...args) {
      calls.push(args);
      return args[0] === 'FUNCTION' ? 'tinypaw' : 'OK';
    },
  };

  await executeRedisFunction(client, 'SESSION_CREATE', ['session', 'events'], [
    'session-id',
    123,
    60,
  ]);
  await executeRedisFunction(client, 'SESSION_RELEASE_LEASE', ['lease'], [
    'token',
  ]);

  assert.deepEqual(calls[0], [
    'FUNCTION',
    'LOAD',
    'REPLACE',
    REDIS_FUNCTION_LIBRARY,
  ]);
  assert.deepEqual(calls[1], [
    'FCALL',
    'tinypaw_session_create',
    2,
    'session',
    'events',
    'session-id',
    '123',
    '60',
  ]);
  assert.deepEqual(calls[2], [
    'FCALL',
    'tinypaw_session_release_lease',
    1,
    'lease',
    'token',
  ]);
});

test('a missing function reloads the library and retries FCALL once', async () => {
  const calls = [];
  let functionCalls = 0;
  const client = {
    async call(...args) {
      calls.push(args);
      if (args[0] === 'FUNCTION') {
        return 'tinypaw';
      }
      functionCalls += 1;
      if (functionCalls === 1) {
        throw new Error('ERR Function not found');
      }
      return 'RELEASED';
    },
  };

  const result = await executeRedisFunction(
    client,
    'SESSION_RELEASE_LEASE',
    ['lease'],
    ['token'],
  );

  assert.equal(result, 'RELEASED');
  assert.deepEqual(
    calls.map(([command]) => command),
    ['FUNCTION', 'FCALL', 'FUNCTION', 'FCALL'],
  );
});

test('unknown function names fail before sending a Redis command', async () => {
  let called = false;
  const client = {
    async call() {
      called = true;
    },
  };

  await assert.rejects(
    executeRedisFunction(client, 'UNKNOWN'),
    /Unknown Redis function: UNKNOWN/,
  );
  assert.equal(called, false);
});
