import 'dotenv/config';
import { Worker } from 'bullmq';
import { connection, queueName } from './connection.js';
import { runAgentLoop } from '../agent/loop.js';
import { sessionService } from '../services/session-service.js';
import { closeRedis } from '../redis/client.js';
import { createJobStreamReporter } from './job-stream.js';

export const worker = new Worker(
  queueName,
  async (job) => {
    const { turnId, sessionId, input, instructions } = job.data;
    await sessionService.ensure(sessionId);
    const leaseToken = await sessionService.acquireLease(sessionId);

    try {
      await sessionService.appendEvent(sessionId, 'turn.started', {
        turnId,
        input,
      });
      const result = await runAgentLoop({
        turnId,
        sessionId,
        input,
        instructions,
        onResponseEvent: createJobStreamReporter(job),
      });
      await sessionService.appendEvent(sessionId, 'turn.completed', {
        turnId,
        result,
      });
      return result;
    } catch (error) {
      await sessionService.appendEvent(sessionId, 'turn.failed', {
        turnId,
        error: error.message,
      });
      throw error;
    } finally {
      await sessionService.releaseLease(sessionId, leaseToken);
    }
  },
  {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
  },
);

worker.on('ready', () => {
  console.log(`Agent worker ready on queue "${queueName}".`);
});

worker.on('completed', (job) => {
  console.log(`Job ${job.id} completed.`);
});

worker.on('failed', (job, error) => {
  console.error(`Job ${job?.id ?? 'unknown'} failed: ${error.message}`);
});

worker.on('error', (error) => {
  console.error(`Worker error: ${error.message}`);
});

const shutdown = async () => {
  await worker.close();
  if (connection.status === 'ready') {
    await connection.quit();
  } else if (connection.status !== 'end') {
    connection.disconnect();
  }
  await closeRedis();
};

process.once('SIGINT', () => {
  shutdown().finally(() => process.exit(0));
});

process.once('SIGTERM', () => {
  shutdown().finally(() => process.exit(0));
});
