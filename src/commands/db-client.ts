import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

import chalk from 'chalk';
import inquirer from 'inquirer';

import { readConfig } from '../utils/config.js';
import { ui } from '../utils/ui-helpers.js';
import { parseDatabaseUrl } from './database.js';

const TARGETS = ['local', 'uat', 'prod'] as const;
export type Target = (typeof TARGETS)[number];
export type Connection = ReturnType<typeof parseDatabaseUrl>;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

export function parseTarget(value: string | undefined, flag = '--target'): Target {
  const target = TARGETS.find((t) => t === (value ?? 'local'));
  if (!target) {
    throw new Error(`${flag} must be one of: ${TARGETS.join(', ')}`);
  }
  return target;
}

/**
 * A target's variables: real env vars win, then `.env.<target>`, then `.env`. Read, never loaded
 * into process.env, so one command can talk to two targets (clone).
 */
export function targetEnv(target: Target): Record<string, string | undefined> {
  const file = `.env.${target}`;
  if (target !== 'local' && !existsSync(file)) {
    throw new Error(`--target ${target} needs ${file} in this folder`);
  }
  const files = target === 'local' ? ['.env'] : ['.env', file];
  const fromFiles = files
    .filter((name) => existsSync(name))
    .map((name) => parseEnv(readFileSync(name, 'utf8')));
  return Object.assign({}, ...fromFiles, process.env);
}

/**
 * A database URL never falls back to `.env` for uat or prod: a command that says "uat" would
 * otherwise write to whatever database `.env` holds.
 */
export function targetUrl(target: Target, envName: string): string {
  const env = targetEnv(target);
  const file = target === 'local' ? '.env' : `.env.${target}`;
  const own = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  const url = process.env[envName] ?? own[envName];
  if (!url) {
    const where = env[envName] ? `; the one in .env is not used for ${target}` : '';
    throw new Error(`${envName} is not set in ${file}${where}`);
  }
  return url;
}

/** `admin` changes the schema; `user` (CRUD only) is enough for reading. */
export function connect(target: Target, role: 'admin' | 'user'): Connection {
  const db = readConfig()?.database;
  const envName = role === 'admin' ? (db?.dbAdminUrlEnvName ?? db?.dbUrlEnvName) : db?.dbUrlEnvName;
  if (db?.dbType !== 'mysql' || !envName) {
    throw new Error(
      'dk.config.json needs a mysql database with dbUrlEnvName and dbAdminUrlEnvName',
    );
  }
  const conn = parseDatabaseUrl(targetUrl(target, envName));
  ui.info(`DB: ${target}`, `${conn.database} on ${conn.host}`);
  return conn;
}

export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.includes(host);
}

export function clientArgs(conn: Connection): string[] {
  const args = [
    `--host=${conn.host}`,
    `--port=${conn.port}`,
    `--user=${conn.username}`,
    '--default-character-set=utf8mb4',
  ];
  // The managed clusters accept any IP, so the connection itself must be encrypted.
  if (!isLocalHost(conn.host)) {
    args.push('--ssl-mode=REQUIRED');
  }
  return args;
}

/** The password goes through MYSQL_PWD: command lines are readable by other processes. */
export function clientEnv(conn: Connection): NodeJS.ProcessEnv {
  return { ...process.env, MYSQL_PWD: conn.password };
}

export async function runChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  wire?: (child: ChildProcessWithoutNullStreams) => Promise<unknown>,
): Promise<string> {
  const child = spawn(command, args, { env });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  if (wire) {
    await wire(child).catch((error: unknown) => {
      child.kill();
      throw error;
    });
  } else {
    child.stdin.end();
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
  }
  const code = await new Promise<number | null>((done, reject) => {
    if (child.exitCode !== null) {
      done(child.exitCode);
      return;
    }
    child.on('error', reject);
    child.on('close', done);
  });
  if (code !== 0) {
    throw new Error(`${command} failed (exit ${code}): ${stderr.trim()}`);
  }
  return stdout;
}

export async function mysqlRows(conn: Connection, sql: string): Promise<string[][]> {
  const out = await runChild(
    'mysql',
    [...clientArgs(conn), '--batch', '--skip-column-names', '-e', sql, conn.database],
    clientEnv(conn),
  );
  return out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.replace(/\r$/, '').split('\t'));
}

/** Runs a whole SQL file the way the mysql client does; stops at the first failing statement. */
export async function runSql(conn: Connection, sql: string): Promise<void> {
  await runChild('mysql', [...clientArgs(conn), conn.database], clientEnv(conn), async (child) => {
    child.stdout.resume();
    child.stdin.end(sql);
  });
}

export function quoteName(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``;
}

export function sqlString(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
}

export function git(args: string[]): string {
  return spawnSync('git', args, { encoding: 'utf8' }).stdout;
}

/** Every write: local only to localhost; uat and prod from a clean tree, prod from a v* tag, name typed. */
export async function confirmWrite(
  target: Target,
  conn: Connection,
  action: string,
): Promise<void> {
  if (target === 'local') {
    if (!isLocalHost(conn.host)) {
      throw new Error(`--target local points at ${conn.host}; local writes go only to localhost`);
    }
    return;
  }
  if (git(['status', '--porcelain', '--untracked-files=no']).trim() !== '') {
    throw new Error('The working tree must be clean to write to uat or prod');
  }
  const tagged = git(['tag', '--points-at', 'HEAD'])
    .split('\n')
    .some((tag) => tag.startsWith('v'));
  if (target === 'prod' && !tagged) {
    throw new Error('Prod is written only from a commit with a v* tag');
  }
  if (!process.stdin.isTTY) {
    // Only a real env var (a CI secret, the infra server) may stand in for typing; never an env file.
    const allowVar = `DK_ALLOW_${target.toUpperCase()}`;
    if (process.env[allowVar] === '1') {
      return;
    }
    throw new Error(`Confirming needs a terminal to type the database name, or ${allowVar}=1`);
  }
  const answer: { typed: string } = await inquirer.prompt([
    {
      type: 'input',
      name: 'typed',
      message: `${action} ${chalk.red(conn.database)} on ${target}. Type the database name:`,
    },
  ]);
  if (answer.typed !== conn.database) {
    throw new Error('The name did not match; nothing was changed');
  }
}
