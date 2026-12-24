import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import { parseTarget } from './db-client.js';

const SAFE_ARG = /^[\w@%+=:,./\\-]+$/;

/** Quotes one argument for the platform shell; the shell is needed to start npm and npx on Windows. */
export function shellQuote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (SAFE_ARG.test(arg)) {
    return arg;
  }
  return platform === 'win32'
    ? `"${arg.replaceAll('"', '\\"')}"`
    : `'${arg.replaceAll("'", "'\\''")}'`;
}

/** `dk run --env uat -- npm run dev`: sets APP_ENV for that one command; the app picks its env files. */
export async function dkRun(command: string[], options: { env?: string }): Promise<void> {
  const target = parseTarget(options.env, '--env');
  if (command.length === 0) {
    throw new Error('Give the command after --, for example: dk run --env uat -- npm run dev');
  }
  if (target !== 'local' && !existsSync(`.env.${target}`)) {
    throw new Error(`--env ${target} needs .env.${target} in this folder`);
  }
  const env = { ...process.env };
  if (target === 'local') {
    delete env['APP_ENV'];
  } else {
    env['APP_ENV'] = target;
  }
  const child = spawn(command.map((arg) => shellQuote(arg)).join(' '), {
    env,
    shell: true,
    stdio: 'inherit',
  });
  const code = await new Promise<number>((done, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => done(exitCode ?? 1));
  });
  process.exitCode = code;
}
