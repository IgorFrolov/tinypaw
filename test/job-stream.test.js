import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createJobStreamReporter,
  unreadJobStreamEvents,
} from '../src/queue/job-stream.js';

test('stores ordered Responses API events in BullMQ progress', async () => {
  const writes = [];
  const report = createJobStreamReporter({
    async updateProgress(progress) {
      writes.push(progress);
    },
  });

  await report({
    step: 1,
    event: {
      type: 'response.created',
      response: { id: 'resp_1', status: 'in_progress' },
    },
  });
  await report({
    step: 1,
    event: {
      type: 'response.output_text.delta',
      delta: 'hello',
      item_id: 'msg_1',
      output_index: 0,
      content_index: 0,
    },
  });
  await report({
    step: 1,
    event: {
      type: 'response.in_progress',
    },
  });
  await report({
    step: 1,
    event: {
      type: 'response.completed',
      response: { id: 'resp_1', status: 'completed' },
    },
  });

  assert.equal(writes.length, 3);
  assert.deepEqual(
    writes.at(-1).events.map(({ sequence, type }) => ({ sequence, type })),
    [
      { sequence: 1, type: 'response.created' },
      { sequence: 2, type: 'response.output_text.delta' },
      { sequence: 3, type: 'response.completed' },
    ],
  );
  assert.deepEqual(
    unreadJobStreamEvents(writes.at(-1), 1).map(({ sequence }) => sequence),
    [2, 3],
  );
});

test('continues progress sequence across BullMQ retry attempts', async () => {
  const writes = [];
  const job = {
    progress: {
      type: 'openai.responses',
      events: [
        {
          sequence: 4,
          type: 'response.completed',
          step: 1,
          responseId: 'resp_previous_attempt',
        },
      ],
    },
    async updateProgress(progress) {
      writes.push(progress);
    },
  };
  const report = createJobStreamReporter(job);

  await report({
    step: 1,
    event: {
      type: 'response.created',
      response: { id: 'resp_retry', status: 'in_progress' },
    },
  });

  assert.deepEqual(
    writes.at(-1).events.map(({ sequence }) => sequence),
    [4, 5],
  );
});
