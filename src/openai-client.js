import 'dotenv/config';
import OpenAI from 'openai';

let client;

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

  return {
    apiKey,
    baseURL,
    isLocal,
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

export const createResponse = async ({
  input,
  model,
  tools,
  instructions,
  previousResponseId,
}) => {
  try {
    return await getClient().responses.create({
      model,
      instructions,
      input,
      tools,
      previous_response_id: previousResponseId,
      store: true,
    });
  } catch (error) {
    if (error.message === 'OPENAI_API_KEY_MISSING') {
      throw error;
    }
    throw new Error(`OPENAI_REQUEST_FAILED: ${error.message}`, { cause: error });
  }
};
