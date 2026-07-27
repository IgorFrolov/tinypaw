import redis from '../redis/client.js';
import { executeRedisFunction } from '../redis/functions.js';

const sessionTtl = () => Number(process.env.SESSION_TTL_SECONDS || 604800);

export const sandboxService = {
  async consume(
    sandboxId,
    { steps = 0, toolCalls = 0, bytes = 0 },
    { maxSteps, maxToolCalls, maxBytes },
  ) {
    const result = await executeRedisFunction(
      redis,
      'SANDBOX_CONSUME',
      [`harness:sandbox:${sandboxId}`],
      [
        steps,
        toolCalls,
        bytes,
        maxSteps,
        maxToolCalls,
        maxBytes,
        sessionTtl(),
      ],
    );

    if (result === 'ERROR_LIMIT_EXCEEDED') {
      throw new Error('AGENT_LIMIT_EXCEEDED');
    }

    return {
      steps: Number(result[0]),
      toolCalls: Number(result[1]),
      bytes: Number(result[2]),
    };
  },
};

export default sandboxService;
