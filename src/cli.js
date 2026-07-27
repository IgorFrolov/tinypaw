#!/usr/bin/env node

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import redis, { closeRedis } from './redis/client.js';
import { sessionService } from './services/session-service.js';
import { skillService } from './services/skill-service.js';
import {
  getOpenAIConfig,
  listModels,
} from './openai-client.js';

const usage = `
tinypaw

Usage:
  npm start -- chat [--session <id>]
  npm start -- run <prompt> [--session <id>]
  npm start -- session list
  npm start -- session show <id>
  npm start -- skill list
  npm start -- skill get <name>
  npm start -- skill put <name> [content]
  npm start -- doctor

Run "npm run worker" in a second terminal before using chat or run.
`.trim();

const extractOption = (args, option) => {
  const index = args.indexOf(option);
  if (index === -1) {
    return { value: null, rest: args };
  }
  if (!args[index + 1]) {
    throw new Error(`VALUE_REQUIRED:${option}`);
  }
  return {
    value: args[index + 1],
    rest: args.filter((_, itemIndex) => itemIndex !== index && itemIndex !== index + 1),
  };
};

const openQueue = async () => import('./queue/agent-queue.js');

const submitTurn = async (queue, sessionId, prompt) => {
  const turnId = randomUUID();
  const job = await queue.enqueueTurn({ turnId, sessionId, input: prompt });
  console.log(`Processing job ${job.id}...`);
  return queue.waitForJob(job.id);
};

const runCommand = async (args) => {
  const { value: providedSessionId, rest } = extractOption(args, '--session');
  const prompt = rest.join(' ').trim();
  if (!prompt) {
    throw new Error('PROMPT_REQUIRED');
  }

  const queue = await openQueue();
  const sessionId = providedSessionId || `sess_${randomUUID()}`;
  try {
    const result = await submitTurn(queue, sessionId, prompt);
    console.log(result);
    console.log(`Session: ${sessionId}`);
  } finally {
    await queue.closeAgentQueue();
  }
};

const chatCommand = async (args) => {
  const { value: providedSessionId } = extractOption(args, '--session');
  const sessionId = providedSessionId || `sess_${randomUUID()}`;
  const queue = await openQueue();
  const readline = createInterface({ input, output });

  console.log(`Session: ${sessionId}`);
  console.log('Submit an empty line or press Ctrl-D to exit.');

  try {
    while (true) {
      let prompt;
      try {
        prompt = await readline.question('> ');
      } catch (error) {
        if (error.code === 'ERR_USE_AFTER_CLOSE') {
          break;
        }
        throw error;
      }

      if (!prompt.trim()) {
        break;
      }

      try {
        const result = await submitTurn(queue, sessionId, prompt);
        console.log(result);
      } catch (error) {
        console.error(`Error: ${error.message}`);
      }
    }
  } finally {
    readline.close();
    await queue.closeAgentQueue();
  }
};

const sessionCommand = async (args) => {
  if (args[0] === 'list') {
    const sessions = await sessionService.list();
    if (sessions.length === 0) {
      console.log('No sessions.');
      return;
    }
    console.table(
      sessions.map(({ id, status, version, updatedAt }) => ({
        id,
        status,
        version,
        updatedAt: new Date(Number(updatedAt)).toISOString(),
      })),
    );
    return;
  }

  if (args[0] === 'show' && args[1]) {
    const session = await sessionService.get(args[1]);
    if (!session) {
      throw new Error('SESSION_NOT_FOUND');
    }
    console.log(JSON.stringify(session, null, 2));
    return;
  }

  throw new Error('USAGE: session list | session show <id>');
};

const skillCommand = async (args) => {
  if (args[0] === 'list') {
    const skills = await skillService.listSkills();
    console.log(skills.length ? skills.join('\n') : 'No skills.');
    return;
  }

  if (args[0] === 'get' && args[1]) {
    const skill = await skillService.getSkill(args[1]);
    if (!skill) {
      throw new Error('SKILL_NOT_FOUND');
    }
    console.log(skill.content);
    return;
  }

  if (args[0] === 'put' && args[1]) {
    let content = args.slice(2).join(' ').trim();
    if (!content) {
      const readline = createInterface({ input, output });
      try {
        content = await readline.question(`Content for "${args[1]}": `);
      } finally {
        readline.close();
      }
    }
    if (!content) {
      throw new Error('SKILL_CONTENT_REQUIRED');
    }
    await skillService.putSkill(args[1], content);
    console.log(`Stored skill: ${args[1]}`);
    return;
  }

  throw new Error('USAGE: skill list | skill get <name> | skill put <name> [content]');
};

const doctorCommand = async () => {
  const checks = [];
  const openAIConfig = getOpenAIConfig();

  try {
    const pong = await redis.ping();
    checks.push({ check: 'Redis', status: pong === 'PONG' ? 'OK' : pong });
  } catch (error) {
    checks.push({ check: 'Redis', status: `FAIL: ${error.message}` });
  }

  if (openAIConfig.isLocal) {
    checks.push({
      check: 'OpenAI endpoint',
      status: openAIConfig.baseURL,
    });
    try {
      const models = await listModels();
      checks.push({
        check: 'Local API',
        status: `OK (${models.length} model${models.length === 1 ? '' : 's'})`,
      });
      const model = process.env.OPENAI_MODEL || models[0];
      if (!model) {
        throw new Error('LOCAL_OPENAI_MODEL_NOT_FOUND');
      }
      checks.push({
        check: 'OpenAI model',
        status: model,
      });
    } catch (error) {
      checks.push({
        check: 'Local API',
        status: `FAIL: ${error.message}`,
      });
    }
    checks.push({
      check: 'OpenAI API key',
      status: process.env.OPENAI_API_KEY ? 'OK' : 'OPTIONAL (local)',
    });
  } else {
    checks.push({
      check: 'OpenAI endpoint',
      status: openAIConfig.baseURL || 'https://api.openai.com/v1',
    });
    checks.push({
      check: 'OpenAI API key',
      status: process.env.OPENAI_API_KEY ? 'OK' : 'MISSING',
    });
    checks.push({
      check: 'OpenAI model',
      status: process.env.OPENAI_MODEL || 'gpt-5.6-luna (default)',
    });
  }

  console.table(checks);
  if (
    checks.some(
      ({ status }) => status.startsWith('FAIL') || status === 'MISSING',
    )
  ) {
    process.exitCode = 1;
  }
};

const main = async () => {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case 'chat':
      await chatCommand(args);
      break;
    case 'run':
      await runCommand(args);
      break;
    case 'session':
      await sessionCommand(args);
      break;
    case 'skill':
      await skillCommand(args);
      break;
    case 'doctor':
      await doctorCommand();
      break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      console.log(usage);
      break;
    default:
      throw new Error(`UNKNOWN_COMMAND:${command}`);
  }
};

main()
  .catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(closeRedis);
