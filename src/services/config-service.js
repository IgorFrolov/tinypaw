import redis from '../redis/client.js';

const configKey = (namespace) => `harness:config:${namespace}`;

export const configService = {
  async get(namespace) {
    const data = await redis.get(configKey(namespace));
    if (data === null) {
      return null;
    }

    try {
      return JSON.parse(data);
    } catch {
      throw new Error(`INVALID_CONFIG:${namespace}`);
    }
  },

  async set(namespace, value) {
    await redis.set(configKey(namespace), JSON.stringify(value));
    return value;
  },
};

export default configService;
