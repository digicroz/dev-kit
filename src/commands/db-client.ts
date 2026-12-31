import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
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
    throw new Error(`${envName} is not set in ${file} or the environment${where}`);
  }
  return url;
}

const urlNames = () => {
  const db = readConfig()?.database;
  return [db?.dbUrlEnvName, db?.dbAdminUrlEnvName].filter((name) => name !== undefined);
};

/** Whether the config says that prod does not exist yet. A missing URL alone never means that. */
export function isMissingProd(target: Target): boolean {
  if (target !== 'prod' || !readConfig()?.database?.noProd) {
    return false;
  }
  const own = existsSync('.env.prod') ? parseEnv(readFileSync('.env.prod', 'utf8')) : {};
  const set = urlNames().find((name) => [process.env[name], own[name]].some(Boolean));
  if (set !== undefined) {
    throw new Error(`dk.config.json says noProd, but ${set} is set for prod: remove noProd`);
  }
  return true;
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
  if (isMissingProd(target)) {
    throw new Error('There is no prod database yet: remove noProd from dk.config.json first');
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

const DEFINER = /DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`/g;

/** Lines of a stream; splits only each new chunk, so 1 MB INSERT lines stay linear. */
export async function* splitLines(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  for await (const chunk of source) {
    const parts = decoder.write(chunk).split('\n');
    const last = parts.pop() ?? '';
    if (parts.length === 0) {
      rest += last;
      continue;
    }
    yield rest + (parts[0] ?? '');
    yield* parts.slice(1);
    rest = last;
  }
  rest += decoder.end();
  if (rest !== '') {
    yield rest;
  }
}

/** Drops definers: the project admin user may not create objects owned by another user. */
export async function* toSqlText(lines: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of lines) {
    yield `${line.startsWith('INSERT INTO ') ? line : line.replace(DEFINER, '')}\n`;
  }
}

/** One session over the driver: starting the mysql client takes half a second on some PCs. */
export async function openSession(conn: Connection) {
  const mysql = await import('mysql2/promise');
  return await mysql.createConnection({
    host: conn.host,
    port: conn.port,
    user: conn.username,
    password: conn.password,
    database: conn.database,
    charset: 'utf8mb4',
    multipleStatements: true,
    // Same as the mysql client's ssl-mode=REQUIRED: encrypted; the managed CA is not installed here.
    ...(isLocalHost(conn.host) ? {} : { ssl: { rejectUnauthorized: false } }),
  });
}

function isText(row: unknown): row is string[] {
  return Array.isArray(row) && row.every((value) => typeof value === 'string');
}

/** The rows of the last statement, every value as text and NULL as `NULL`. */
export async function mysqlRows(conn: Connection, sql: string): Promise<string[][]> {
  const session = await openSession(conn);
  try {
    const [results] = await session.query({
      sql,
      rowsAsArray: true,
      typeCast: (field) => field.string('utf8') ?? 'NULL',
    });
    const all: unknown[] = Array.isArray(results) ? results : [];
    if (all.every(isText)) {
      return all;
    }
    const last = all.at(-1);
    return Array.isArray(last) ? last.filter(isText) : [];
  } finally {
    await session.end();
  }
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

/** Many files of git at once. Starting git for each one takes half a second on some PCs. */
export function gitTexts(objects: readonly string[]): string[] {
  if (objects.length === 0) {
    return [];
  }
  const { stdout } = spawnSync('git', ['cat-file', '--batch'], {
    input: `${objects.join('\n')}\n`,
    maxBuffer: 1024 * 1024 * 1024,
  });
  const texts: string[] = [];
  let at = 0;
  for (const object of objects) {
    const end = stdout.indexOf('\n', at);
    const size = / blob (\d+)$/.exec(stdout.toString('utf8', at, end))?.[1];
    if (size === undefined) {
      throw new Error(`git has no ${object}`);
    }
    texts.push(stdout.toString('utf8', end + 1, end + 1 + Number(size)));
    at = end + 1 + Number(size) + 1;
  }
  return texts;
}

/** Whether the checked-out commit is on one of these branches of origin. */
function isOn(pattern: string): boolean {
  return git(['branch', '-r', '--contains', 'HEAD', '--list', pattern]).trim() !== '';
}

/** Every write: local only to localhost; uat and prod only what was merged, with the name typed. */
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
  if (target === 'uat' && !isOn('origin/main') && !isOn('origin/uat')) {
    throw new Error('Uat is written only from a commit that is merged to main');
  }
  const prodBranch = readConfig()?.database?.prodBranch ?? 'stable';
  if (
    target === 'prod' &&
    !['origin/release/*', 'origin/hotfix/*', `origin/${prodBranch}`].some((name) => isOn(name))
  ) {
    throw new Error(`Prod is written only from a release/*, hotfix/* or ${prodBranch} commit`);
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
