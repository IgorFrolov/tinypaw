#!/usr/bin/env node

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  GatewayClient,
  createGatewayClient,
  loadGatewaySettings,
} from './gateway-client.js';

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

The tinypaw HTTPS gateway must be running before using commands.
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
    rest: args.filter(
      (_, itemIndex) => itemIndex !== index && itemIndex !== index + 1,
    ),
  };
};

const withGateway = async (callback) => {
  const gateway = await createGatewayClient();
  try {
    return await callback(gateway);
  } finally {
    gateway.close();
  }
};

const submitTurn = async (gateway, sessionId, prompt) => {
  const accepted = await gateway.submitTurn(prompt, sessionId);
  console.log(
    `Processing job ${accepted.jobId} (turn ${accepted.turnId})...`,
  );
  let streamedText = '';
  const result = await gateway.waitForResult(
    accepted.eventsUrl,
    accepted.jobId,
    (delta) => {
      streamedText += delta;
      output.write(delta);
    },
  );
  if (streamedText) {
    if (!streamedText.endsWith(String(result))) {
      output.write(`\n${result}`);
    }
    output.write('\n');
  } else {
    console.log(result);
  }
  return { sessionId: accepted.sessionId };
};

const runCommand = async (args) => {
  const { value: providedSessionId, rest } = extractOption(args, '--session');
  const prompt = rest.join(' ').trim();
  if (!prompt) {
    throw new Error('PROMPT_REQUIRED');
  }

  await withGateway(async (gateway) => {
    const turn = await submitTurn(gateway, providedSessionId, prompt);
    console.log(`Session: ${turn.sessionId}`);
  });
};

const chatCommand = async (args) => {
  const { value: providedSessionId } = extractOption(args, '--session');
  const sessionId = providedSessionId || `sess_${randomUUID()}`;
  const readline = createInterface({ input, output });

  console.log(`Session: ${sessionId}`);
  console.log('Submit an empty line or press Ctrl-D to exit.');

  try {
    await withGateway(async (gateway) => {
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
          await submitTurn(gateway, sessionId, prompt);
        } catch (error) {
          console.error(`Error: ${error.message}`);
        }
      }
    });
  } finally {
    readline.close();
  }
};

const sessionCommand = async (args) => {
  await withGateway(async (gateway) => {
    if (args[0] === 'list') {
      const sessions = await gateway.listSessions();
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
      console.log(
        JSON.stringify(await gateway.getSession(args[1]), null, 2),
      );
      return;
    }

    throw new Error('USAGE: session list | session show <id>');
  });
};

const skillCommand = async (args) => {
  await withGateway(async (gateway) => {
    if (args[0] === 'list') {
      const skills = await gateway.listSkills();
      console.log(skills.length ? skills.join('\n') : 'No skills.');
      return;
    }

    if (args[0] === 'get' && args[1]) {
      console.log((await gateway.getSkill(args[1])).content);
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
      await gateway.putSkill(args[1], content);
      console.log(`Stored skill: ${args[1]}`);
      return;
    }

    throw new Error(
      'USAGE: skill list | skill get <name> | skill put <name> [content]',
    );
  });
};

const doctorCommand = async () => {
  const settings = await loadGatewaySettings();
  const gateway = new GatewayClient(settings);
  const checks = [
    {
      check: 'Gateway endpoint',
      status: settings.baseURL.toString(),
    },
    {
      check: 'Gateway API token',
      status: settings.apiToken ? 'OK' : 'MISSING',
    },
  ];

  try {
    await gateway.health();
    checks.push({ check: 'Gateway health', status: 'OK' });
  } catch (error) {
    checks.push({
      check: 'Gateway health',
      status: `FAIL: ${error.message}`,
    });
  } finally {
    gateway.close();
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

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
