import { Buffer } from 'node:buffer';
import {
  createResponsesSession,
  resolveModel,
} from '../openai-client.js';
import { sessionService } from '../services/session-service.js';
import { skillService } from '../services/skill-service.js';
import { configService } from '../services/config-service.js';
import { sandboxService } from '../services/sandbox-service.js';

const tools = [
  {
    type: 'function',
    name: 'load_skill',
    description: 'Load a named skill from the harness skill store.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact skill name.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: 'load_config',
    description: 'Load a JSON configuration namespace from the harness store.',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: 'Configuration namespace.' },
      },
      required: ['namespace'],
      additionalProperties: false,
    },
    strict: true,
  },
];

const defaultConfig = () => ({
  maxSteps: Number(process.env.MAX_AGENT_STEPS || 6),
  maxToolCalls: Number(process.env.MAX_TOOL_CALLS || 8),
  maxBytes: Number(process.env.MAX_AGENT_BYTES || 32768),
  model: process.env.OPENAI_MODEL || null,
  instructions: 'You are a helpful assistant.',
});

const loadTool = async (call) => {
  let args;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return {
      name: call.name,
      args: {},
      result: 'INVALID_TOOL_ARGUMENTS',
    };
  }

  if (call.name === 'load_skill') {
    const skill = await skillService.getSkill(args.name);
    return {
      name: call.name,
      args,
      result: skill ? JSON.stringify(skill) : 'SKILL_NOT_FOUND',
    };
  }

  if (call.name === 'load_config') {
    const config = await configService.get(args.namespace);
    return {
      name: call.name,
      args,
      result: config ? JSON.stringify(config) : 'CONFIG_NOT_FOUND',
    };
  }

  return {
    name: call.name,
    args,
    result: 'TOOL_NOT_ALLOWED',
  };
};

export const runAgentLoop = async ({
  turnId,
  sessionId,
  input,
  instructions,
  onResponseEvent = async () => {},
}) => {
  const storedConfig = (await configService.get('default')) || {};
  const config = { ...defaultConfig(), ...storedConfig };
  if (instructions !== undefined) {
    config.instructions = instructions;
  }
  config.model = await resolveModel(config.model);
  const limits = {
    maxSteps: Number(config.maxSteps),
    maxToolCalls: Number(config.maxToolCalls),
    maxBytes: Number(config.maxBytes),
  };

  let previousResponseId;
  let responseInput = input;
  const responsesSession = createResponsesSession();

  try {
    for (let step = 1; step <= limits.maxSteps; step += 1) {
      await sandboxService.consume(
        turnId,
        {
          steps: 1,
          bytes: Buffer.byteLength(JSON.stringify(responseInput)),
        },
        limits,
      );

      const response = await responsesSession.createResponse({
        model: config.model,
        instructions: config.instructions,
        input: responseInput,
        tools,
        previousResponseId,
        onEvent: (event) => onResponseEvent({ step, event }),
      });

      const functionCalls = response.output.filter(
        (item) => item.type === 'function_call',
      );

      await sessionService.appendEvent(sessionId, 'llm.response', {
        turnId,
        responseId: response.id,
        step,
        output: response.output_text,
        toolCalls: functionCalls.length,
      });

      if (functionCalls.length === 0) {
        if (!response.output_text) {
          throw new Error('OPENAI_EMPTY_RESPONSE');
        }
        return response.output_text;
      }

      await sandboxService.consume(
        turnId,
        { toolCalls: functionCalls.length },
        limits,
      );

      const toolOutputs = [];
      for (const call of functionCalls) {
        const tool = await loadTool(call);
        await sessionService.appendEvent(sessionId, 'tool.call', {
          turnId,
          callId: call.call_id,
          name: tool.name,
          args: tool.args,
        });
        await sessionService.appendEvent(sessionId, 'tool.result', {
          turnId,
          callId: call.call_id,
          name: tool.name,
          result: tool.result,
        });

        toolOutputs.push({
          type: 'function_call_output',
          call_id: call.call_id,
          output: tool.result,
        });
      }

      await sandboxService.consume(
        turnId,
        { bytes: Buffer.byteLength(JSON.stringify(toolOutputs)) },
        limits,
      );

      previousResponseId = response.id;
      responseInput = toolOutputs;
    }
  } finally {
    await responsesSession.close();
  }

  throw new Error('MAX_AGENT_STEPS_EXCEEDED');
};
