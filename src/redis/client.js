import 'dotenv/config';
import Redis from 'ioredis';

export const redisOptions = {
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  lazyConnect: true,
  connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS || 3000),
  maxRetriesPerRequest: 1,
};

export const redis = new Redis(redisOptions);

// ioredis emits connection errors even when the caller also receives a rejected
// promise. Keep the process from treating that event as unhandled.
redis.on('error', () => {});

export const closeRedis = async () => {
  if (redis.status === 'wait' || redis.status === 'end') {
    return;
  }
  if (redis.status === 'ready') {
    await redis.quit();
    return;
  }
  redis.disconnect();
};

export default redis;
