const SCRIPTS = {
  SESSION_CREATE: `
    local key = KEYS[1]
    local eventsKey = key .. ":events"

    if redis.call("exists", key) == 1 then
      return "ERROR_ALREADY_EXISTS"
    end

    redis.call(
      "hset",
      key,
      "id", ARGV[1],
      "status", "created",
      "version", 0,
      "createdAt", ARGV[2],
      "updatedAt", ARGV[2]
    )
    redis.call("xadd", eventsKey, "*", "type", "session.created", "data", "{}")
    redis.call("expire", key, tonumber(ARGV[3]))
    redis.call("expire", eventsKey, tonumber(ARGV[3]))
    return "OK"
  `,

  SESSION_APPEND_EVENT: `
    local key = KEYS[1]
    local eventsKey = key .. ":events"

    if redis.call("exists", key) == 0 then
      return "ERROR_NOT_FOUND"
    end

    local version = redis.call("hincrby", key, "version", 1)
    redis.call("hset", key, "updatedAt", ARGV[3])
    redis.call("xadd", eventsKey, "*", "type", ARGV[1], "data", ARGV[2])
    redis.call("expire", key, tonumber(ARGV[4]))
    redis.call("expire", eventsKey, tonumber(ARGV[4]))
    return version
  `,

  SESSION_ACQUIRE_LEASE: `
    local leaseKey = KEYS[1] .. ":lease"
    local result = redis.call("set", leaseKey, ARGV[1], "EX", tonumber(ARGV[2]), "NX")
    if result then
      return "OK"
    end
    return "ERROR_LOCKED"
  `,

  SESSION_RELEASE_LEASE: `
    local leaseKey = KEYS[1] .. ":lease"
    if redis.call("get", leaseKey) == ARGV[1] then
      redis.call("del", leaseKey)
      return "RELEASED"
    end
    return "ERROR_INVALID_TOKEN"
  `,

  SANDBOX_CONSUME: `
    local key = KEYS[1]
    local steps = redis.call("hincrby", key, "steps", tonumber(ARGV[1]))
    local toolCalls = redis.call("hincrby", key, "toolCalls", tonumber(ARGV[2]))
    local bytes = redis.call("hincrby", key, "bytes", tonumber(ARGV[3]))

    if steps > tonumber(ARGV[4])
      or toolCalls > tonumber(ARGV[5])
      or bytes > tonumber(ARGV[6]) then
      redis.call("hincrby", key, "steps", -tonumber(ARGV[1]))
      redis.call("hincrby", key, "toolCalls", -tonumber(ARGV[2]))
      redis.call("hincrby", key, "bytes", -tonumber(ARGV[3]))
      return "ERROR_LIMIT_EXCEEDED"
    end

    redis.call("expire", key, tonumber(ARGV[7]))
    return { steps, toolCalls, bytes }
  `,
};

export const executeLua = async (client, name, keys = [], args = []) => {
  const script = SCRIPTS[name];
  if (!script) {
    throw new Error(`Unknown Lua script: ${name}`);
  }

  return client.eval(
    script,
    keys.length,
    ...keys,
    ...args.map((value) => String(value)),
  );
};
