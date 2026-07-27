import { randomUUID } from 'node:crypto';
import redis from '../redis/client.js';
import { executeRedisFunction } from '../redis/functions.js';

const sessionTtl = () => Number(process.env.SESSION_TTL_SECONDS || 604800);
const sessionKey = (sessionId) => `harness:session:${sessionId}`;
const eventsKey = (sessionId) => `${sessionKey(sessionId)}:events`;
const leaseKey = (sessionId) => `${sessionKey(sessionId)}:lease`;

const scanKeys = async (pattern) => {
  const keys = [];
  let cursor = '0';

  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      'MATCH',
      pattern,
      'COUNT',
      100,
    );
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== '0');

  return keys;
};

export const sessionService = {
  async create(sessionId) {
    const result = await executeRedisFunction(
      redis,
      'SESSION_CREATE',
      [sessionKey(sessionId), eventsKey(sessionId)],
      [sessionId, Date.now(), sessionTtl()],
    );

    if (result === 'ERROR_ALREADY_EXISTS') {
      throw new Error('SESSION_ALREADY_EXISTS');
    }
    return sessionId;
  },

  async ensure(sessionId) {
    if (await redis.exists(sessionKey(sessionId))) {
      return sessionId;
    }

    try {
      return await this.create(sessionId);
    } catch (error) {
      // Another process may have created the session after EXISTS.
      if (error.message === 'SESSION_ALREADY_EXISTS') {
        return sessionId;
      }
      throw error;
    }
  },

  async appendEvent(sessionId, type, data) {
    const result = await executeRedisFunction(
      redis,
      'SESSION_APPEND_EVENT',
      [sessionKey(sessionId), eventsKey(sessionId)],
      [type, JSON.stringify(data), Date.now(), sessionTtl()],
    );

    if (result === 'ERROR_NOT_FOUND') {
      throw new Error('SESSION_NOT_FOUND');
    }
    return Number(result);
  },

  async acquireLease(sessionId, leaseSeconds = 300) {
    const token = randomUUID();
    const result = await executeRedisFunction(
      redis,
      'SESSION_ACQUIRE_LEASE',
      [leaseKey(sessionId)],
      [token, leaseSeconds],
    );

    if (result === 'ERROR_LOCKED') {
      throw new Error('SESSION_LOCKED');
    }
    return token;
  },

  async releaseLease(sessionId, token) {
    return executeRedisFunction(
      redis,
      'SESSION_RELEASE_LEASE',
      [leaseKey(sessionId)],
      [token],
    );
  },

  async list() {
    const keys = (await scanKeys('harness:session:*'))
      .filter((key) => !key.endsWith(':events') && !key.endsWith(':lease'));
    if (keys.length === 0) {
      return [];
    }

    const pipeline = redis.pipeline();
    for (const key of keys) {
      pipeline.hgetall(key);
    }
    const rows = await pipeline.exec();

    return rows
      .filter(([error]) => !error)
      .map(([, session]) => session)
      .sort((left, right) => Number(right.updatedAt) - Number(left.updatedAt));
  },

  async get(sessionId, eventLimit = 50) {
    const key = sessionKey(sessionId);
    const [session, events] = await Promise.all([
      redis.hgetall(key),
      redis.xrevrange(`${key}:events`, '+', '-', 'COUNT', eventLimit),
    ]);

    if (Object.keys(session).length === 0) {
      return null;
    }

    return {
      ...session,
      events: events.reverse().map(([id, fields]) => {
        const event = { id };
        for (let index = 0; index < fields.length; index += 2) {
          event[fields[index]] = fields[index + 1];
        }
        if (event.data) {
          try {
            event.data = JSON.parse(event.data);
          } catch {
            // Preserve malformed historical data as a string.
          }
        }
        return event;
      }),
    };
  },
};

export default sessionService;
