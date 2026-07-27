import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import redis, { closeRedis } from '../src/redis/client.js';
import { sessionService } from '../src/services/session-service.js';
import { sandboxService } from '../src/services/sandbox-service.js';
import { skillService } from '../src/services/skill-service.js';
import { configService } from '../src/services/config-service.js';

const suffix = randomUUID();
const sessionId = `test_session_${suffix}`;
const turnId = `test_turn_${suffix}`;
const skillName = `test_skill_${suffix}`;
const configName = `test_config_${suffix}`;

const testKeys = [
  `harness:session:${sessionId}`,
  `harness:session:${sessionId}:events`,
  `harness:session:${sessionId}:lease`,
  `harness:sandbox:${turnId}`,
  `harness:skill:${skillName}`,
  `harness:config:${configName}`,
];

before(async () => {
  await redis.del(...testKeys);
});

after(async () => {
  await redis.del(...testKeys);
  await closeRedis();
});

test('session events and lease lifecycle are atomic', async () => {
  await sessionService.create(sessionId);
  await sessionService.appendEvent(sessionId, 'test.event', { ok: true });

  const token = await sessionService.acquireLease(sessionId, 10);
  await assert.rejects(
    sessionService.acquireLease(sessionId, 10),
    /SESSION_LOCKED/,
  );
  assert.equal(await sessionService.releaseLease(sessionId, token), 'RELEASED');

  const session = await sessionService.get(sessionId);
  assert.equal(session.id, sessionId);
  assert.deepEqual(
    session.events.map(({ type }) => type),
    ['session.created', 'test.event'],
  );
});

test('tinypaw Redis Function library is installed', async () => {
  const libraries = await redis.call(
    'FUNCTION',
    'LIST',
    'LIBRARYNAME',
    'tinypaw',
  );
  assert.equal(libraries.length, 1);
});

test('sandbox enforces counters without retaining rejected increments', async () => {
  const limits = { maxSteps: 1, maxToolCalls: 1, maxBytes: 10 };
  const usage = await sandboxService.consume(
    turnId,
    { steps: 1, toolCalls: 1, bytes: 10 },
    limits,
  );
  assert.deepEqual(usage, { steps: 1, toolCalls: 1, bytes: 10 });

  await assert.rejects(
    sandboxService.consume(turnId, { steps: 1 }, limits),
    /AGENT_LIMIT_EXCEEDED/,
  );
  assert.equal(await redis.hget(`harness:sandbox:${turnId}`, 'steps'), '1');
});

test('skill and configuration services round-trip data', async () => {
  await skillService.putSkill(skillName, 'test content');
  await configService.set(configName, { enabled: true });

  assert.equal((await skillService.getSkill(skillName)).content, 'test content');
  assert.deepEqual(await configService.get(configName), { enabled: true });
});
