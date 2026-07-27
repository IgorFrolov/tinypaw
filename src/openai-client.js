import 'dotenv/config';
import OpenAI from 'openai';
import {
  OpenAIWebSocketSession,
  resolveOpenAIWebSocketURL,
} from './openai-websocket.js';

let client;

const responseOutputText = (response) => {
  if (typeof response?.output_text === 'string') {
    return response.output_text;
  }

  return (response?.output || [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content || [])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text || '')
    .join('');
};

const responseError = (event) =>
  event.response?.error?.message
  || event.message
  || event.error?.message
  || event.error?.code
  || 'OPENAI_STREAM_FAILED';

class ResponseEventHandlerError extends Error {
  constructor(cause) {
    super(cause.message, { cause });
    this.name = 'ResponseEventHandlerError';
  }
}

export const consumeResponseStream = async (
  stream,
  onEvent = async () => {},
) => {
  let completedResponse;
  let streamedText = '';

  for await (const event of stream) {
    try {
      await onEvent(event);
    } catch (error) {
      throw new ResponseEventHandlerError(error);
    }

    if (event.type === 'response.output_text.delta') {
      streamedText += event.delta || '';
    } else if (event.type === 'response.completed') {
      completedResponse = event.response;
    } else if (event.type === 'response.failed' || event.type === 'error') {
      throw new Error(responseError(event));
    } else if (event.type === 'response.incomplete') {
      throw new Error(
        event.response?.incomplete_details?.reason
        || 'OPENAI_INCOMPLETE_RESPONSE',
      );
    }
  }

  if (!completedResponse) {
    throw new Error('OPENAI_STREAM_ENDED');
  }

  return {
    ...completedResponse,
    output_text: responseOutputText(completedResponse) || streamedText,
  };
};

export const normalizeOpenAIBaseURL = (value) => {
  if (!value) {
    return undefined;
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('OPENAI_BASE_URL_INVALID');
  }

  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname || '/v1';
  return url.toString().replace(/\/$/, '');
};

export const isLocalOpenAIBaseURL = (value) => {
  if (!value) {
    return false;
  }
  const { hostname } = new URL(value);
  return (
    hostname === '127.0.0.1'
    || hostname === 'localhost'
    || hostname === '::1'
    || hostname === 'host.docker.internal'
  );
};

export const getOpenAIConfig = () => {
  const baseURL = normalizeOpenAIBaseURL(process.env.OPENAI_BASE_URL);
  const isLocal = isLocalOpenAIBaseURL(baseURL);
  const apiKey = process.env.OPENAI_API_KEY || (isLocal ? 'local-api' : undefined);
  const transport = (process.env.OPENAI_TRANSPORT || 'sse').toLowerCase();
  if (transport !== 'sse' && transport !== 'websocket') {
    throw new Error('OPENAI_TRANSPORT_INVALID');
  }

  return {
    apiKey,
    baseURL,
    isLocal,
    transport,
    websocketURL: process.env.OPENAI_WEBSOCKET_URL || undefined,
    timeout: Number(
      process.env.OPENAI_TIMEOUT_MS || (isLocal ? 30000 : 120000),
    ),
  };
};

const getClient = () => {
  const config = getOpenAIConfig();
  if (!config.apiKey) {
    throw new Error('OPENAI_API_KEY_MISSING');
  }

  if (!client) {
    client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      timeout: config.timeout,
      maxRetries: config.isLocal ? 0 : 2,
    });
  }
  return client;
};

export const listModels = async () => {
  try {
    const page = await getClient().models.list();
    return page.data.map(({ id }) => id);
  } catch (error) {
    if (error.message === 'OPENAI_API_KEY_MISSING') {
      throw error;
    }
    throw new Error(`OPENAI_MODELS_REQUEST_FAILED: ${error.message}`, {
      cause: error,
    });
  }
};

export const resolveModel = async (configuredModel) => {
  if (configuredModel) {
    return configuredModel;
  }

  const config = getOpenAIConfig();
  if (!config.isLocal) {
    return 'gpt-5.6-luna';
  }

  const models = await listModels();
  if (models.length === 0) {
    throw new Error('LOCAL_OPENAI_MODEL_NOT_FOUND');
  }
  return models[0];
};

const createSseResponse = async ({
  input,
  model,
  tools,
  instructions,
  previousResponseId,
  onEvent,
}) => {
  let stream;
  try {
    stream = await getClient().responses.create({
      model,
      instructions,
      input,
      tools,
      previous_response_id: previousResponseId,
      store: true,
      stream: true,
    });
  } catch (error) {
    if (error.message === 'OPENAI_API_KEY_MISSING') {
      throw error;
    }
    throw new Error(`OPENAI_REQUEST_FAILED: ${error.message}`, { cause: error });
  }

  try {
    return await consumeResponseStream(stream, onEvent);
  } catch (error) {
    if (error instanceof ResponseEventHandlerError) {
      throw error.cause;
    }
    throw new Error(`OPENAI_REQUEST_FAILED: ${error.message}`, { cause: error });
  }
};

const createWebSocketResponse = async (session, {
  input,
  model,
  tools,
  instructions,
  previousResponseId,
  onEvent,
}) => {
  let stream;
  try {
    stream = await session.createEventStream({
      model,
      instructions,
      input,
      tools,
      previous_response_id: previousResponseId,
      store: true,
    });
  } catch (error) {
    throw new Error(`OPENAI_REQUEST_FAILED: ${error.message}`, { cause: error });
  }

  try {
    return await consumeResponseStream(stream, onEvent);
  } catch (error) {
    if (error instanceof ResponseEventHandlerError) {
      throw error.cause;
    }
    throw new Error(`OPENAI_REQUEST_FAILED: ${error.message}`, { cause: error });
  }
};

export const createResponsesSession = () => {
  const config = getOpenAIConfig();
  if (!config.apiKey) {
    throw new Error('OPENAI_API_KEY_MISSING');
  }

  if (config.transport === 'websocket') {
    const websocket = new OpenAIWebSocketSession({
      apiKey: config.apiKey,
      url: resolveOpenAIWebSocketURL(config),
      timeout: config.timeout,
    });
    return {
      transport: 'websocket',
      createResponse: (options) =>
        createWebSocketResponse(websocket, options),
      close: () => websocket.close(),
    };
  }

  return {
    transport: 'sse',
    createResponse: createSseResponse,
    close: async () => {},
  };
};

export const createResponse = async (options) => {
  const session = createResponsesSession();
  try {
    return await session.createResponse(options);
  } finally {
    await session.close();
  }
};
