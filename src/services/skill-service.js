import redis from '../redis/client.js';

const skillKey = (name) => `harness:skill:${name}`;

const scanSkillKeys = async () => {
  const keys = [];
  let cursor = '0';

  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      'MATCH',
      'harness:skill:*',
      'COUNT',
      100,
    );
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== '0');

  return keys;
};

export const skillService = {
  async getSkill(name) {
    const data = await redis.hgetall(skillKey(name));
    return Object.keys(data).length === 0 ? null : data;
  },

  async listSkills() {
    const keys = await scanSkillKeys();
    return keys
      .map((key) => key.slice('harness:skill:'.length))
      .sort((left, right) => left.localeCompare(right));
  },

  async putSkill(name, content) {
    const skill = {
      name,
      content,
      updatedAt: String(Date.now()),
    };
    await redis.hset(skillKey(name), skill);
    return skill;
  },
};

export default skillService;
