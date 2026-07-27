const LIBRARY_NAME = 'tinypaw';

const FUNCTION_NAMES = {
  SESSION_CREATE: 'tinypaw_session_create',
  SESSION_APPEND_EVENT: 'tinypaw_session_append_event',
  SESSION_ACQUIRE_LEASE: 'tinypaw_session_acquire_lease',
  SESSION_RELEASE_LEASE: 'tinypaw_session_release_lease',
  SANDBOX_CONSUME: 'tinypaw_sandbox_consume',
};

export const REDIS_FUNCTION_LIBRARY = `#!lua name=${LIBRARY_NAME}
redis.register_function('${FUNCTION_NAMES.SESSION_CREATE}', function(keys, args)
  local key = keys[1]
  local eventsKey = keys[2]

  if redis.call('exists', key) == 1 then
    return 'ERROR_ALREADY_EXISTS'
  end

  redis.call(
    'hset',
    key,
    'id', args[1],
    'status', 'created',
    'version', 0,
    'createdAt', args[2],
    'updatedAt', args[2]
  )
  redis.call('xadd', eventsKey, '*', 'type', 'session.created', 'data', '{}')
  redis.call('expire', key, tonumber(args[3]))
  redis.call('expire', eventsKey, tonumber(args[3]))
  return 'OK'
end)

redis.register_function('${FUNCTION_NAMES.SESSION_APPEND_EVENT}', function(keys, args)
  local key = keys[1]
  local eventsKey = keys[2]

  if redis.call('exists', key) == 0 then
    return 'ERROR_NOT_FOUND'
  end

  local version = redis.call('hincrby', key, 'version', 1)
  redis.call('hset', key, 'updatedAt', args[3])
  redis.call('xadd', eventsKey, '*', 'type', args[1], 'data', args[2])
  redis.call('expire', key, tonumber(args[4]))
  redis.call('expire', eventsKey, tonumber(args[4]))
  return version
end)

redis.register_function('${FUNCTION_NAMES.SESSION_ACQUIRE_LEASE}', function(keys, args)
  local result = redis.call(
    'set',
    keys[1],
    args[1],
    'EX',
    tonumber(args[2]),
    'NX'
  )
  if result then
    return 'OK'
  end
  return 'ERROR_LOCKED'
end)

redis.register_function('${FUNCTION_NAMES.SESSION_RELEASE_LEASE}', function(keys, args)
  if redis.call('get', keys[1]) == args[1] then
    redis.call('del', keys[1])
    return 'RELEASED'
  end
  return 'ERROR_INVALID_TOKEN'
end)

redis.register_function('${FUNCTION_NAMES.SANDBOX_CONSUME}', function(keys, args)
  local key = keys[1]
  local steps = redis.call('hincrby', key, 'steps', tonumber(args[1]))
  local toolCalls = redis.call('hincrby', key, 'toolCalls', tonumber(args[2]))
  local bytes = redis.call('hincrby', key, 'bytes', tonumber(args[3]))

  if steps > tonumber(args[4])
    or toolCalls > tonumber(args[5])
    or bytes > tonumber(args[6]) then
    redis.call('hincrby', key, 'steps', -tonumber(args[1]))
    redis.call('hincrby', key, 'toolCalls', -tonumber(args[2]))
    redis.call('hincrby', key, 'bytes', -tonumber(args[3]))
    return 'ERROR_LIMIT_EXCEEDED'
  end

  redis.call('expire', key, tonumber(args[7]))
  return { steps, toolCalls, bytes }
end)
`;

const libraryLoads = new WeakMap();

const loadLibrary = (client) => {
  let load = libraryLoads.get(client);
  if (load) {
    return load;
  }

  load = client
    .call('FUNCTION', 'LOAD', 'REPLACE', REDIS_FUNCTION_LIBRARY)
    .catch((error) => {
      if (libraryLoads.get(client) === load) {
        libraryLoads.delete(client);
      }
      throw error;
    });
  libraryLoads.set(client, load);
  return load;
};

const isFunctionMissing = (error) =>
  error instanceof Error && /function not found/i.test(error.message);

const callFunction = (client, functionName, keys, args) =>
  client.call(
    'FCALL',
    functionName,
    keys.length,
    ...keys.map((value) => String(value)),
    ...args.map((value) => String(value)),
  );

export const executeRedisFunction = async (
  client,
  name,
  keys = [],
  args = [],
) => {
  const functionName = FUNCTION_NAMES[name];
  if (!functionName) {
    throw new Error(`Unknown Redis function: ${name}`);
  }

  await loadLibrary(client);

  try {
    return await callFunction(client, functionName, keys, args);
  } catch (error) {
    if (!isFunctionMissing(error)) {
      throw error;
    }

    libraryLoads.delete(client);
    await loadLibrary(client);
    return callFunction(client, functionName, keys, args);
  }
};
