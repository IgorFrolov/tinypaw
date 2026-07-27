import 'dotenv/config';
import { Queue } from 'bullmq';
import { connection, queueName } from './connection.js';

export const agentQueue = new Queue(queueName, {
  connection,
  defaultJobOptions: {
    attempts: Number(process.env.MAX_RETRIES || 1),
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  },
});

export const enqueueTurn = (data) => agentQueue.add('turn', data);

export const waitForJob = async (
  jobId,
  timeoutMs = Number(process.env.JOB_TIMEOUT_MS || 120000),
) => {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const job = await agentQueue.getJob(jobId);
    if (!job) {
      throw new Error('JOB_NOT_FOUND');
    }

    const state = await job.getState();
    if (state === 'completed') {
      return job.returnvalue;
    }
    if (state === 'failed') {
      throw new Error(job.failedReason || 'JOB_FAILED');
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`JOB_TIMEOUT:${jobId}`);
};

export const closeAgentQueue = async () => {
  await agentQueue.close();
  if (connection.status === 'ready') {
    await connection.quit();
  } else if (connection.status !== 'end') {
    connection.disconnect();
  }
};
