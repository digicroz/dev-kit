import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGunzip, createGzip } from 'node:zlib';

import chalk from 'chalk';
import inquirer from 'inquirer';

import { readConfig } from '../utils/config.js';
import { errorMessage } from '../utils/errors.js';
import { ui } from '../utils/ui-helpers.js';
import { loadEnvFile, parseDatabaseUrl } from './database.js';

const TARGETS = ['local', 'uat', 'prod'] as const;
type Target = (typeof TARGETS)[number];
type Connection = ReturnType<typeof parseDatabaseUrl>;
type TableCounts = Record<string, number>;
type Manifest = {
  file: string;
  database: string;
  host: string;
  target: Target;
  createdAt: string;
  sha256: string;
  bytes: number;
  tables: TableCounts;
};

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];
const INSERT_LINE = /^INSERT INTO `((?:[^`]|``)+)` VALUES /;
const CREATE_LINE = /^CREATE TABLE `((?:[^`]|``)+)` \(/;
const DEFINER = /DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`/g;

function parseTarget(value: string | undefined): Target {
  const target = TARGETS.find((t) => t === (value ?? 'local'));
  if (!target) {
    throw new Error(`--target must be one of: ${TARGETS.join(', ')}`);
  }
  return target;
}

/** Real env vars win, then `.env.<target>`, then `.env`: loadEnvFile never overwrites a set value. */
function loadTargetEnv(target: Target): void {
  if (target !== 'local') {
    const file = `.env.${target}`;
    if (!existsSync(file)) {
      throw new Error(`--target ${target} needs ${file} in this folder`);
    }
    loadEnvFile(process.cwd(), file);
  }
  loadEnvFile(process.cwd(), '.env');
}

function adminConnection(target: Target): Connection {
  loadTargetEnv(target);
  const db = readConfig()?.database;
  const envName = db?.dbAdminUrlEnvName ?? db?.dbUrlEnvName;
  if (db?.dbType !== 'mysql' || !envName) {
    throw new Error('dk.config.json needs a mysql database with dbAdminUrlEnvName');
  }
  const url = process.env[envName];
  if (!url) {
    throw new Error(`${envName} is not set for --target ${target}`);
  }
  const conn = parseDatabaseUrl(url);
  ui.info(`DB: ${target}`, `${conn.database} on ${conn.host}`);
  return conn;
}

function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.includes(host);
}

function clientArgs(conn: Connection): string[] {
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
function clientEnv(conn: Connection): NodeJS.ProcessEnv {
  return { ...process.env, MYSQL_PWD: conn.password };
}

async function runChild(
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

async function mysqlRows(conn: Connection, sql: string): Promise<string[][]> {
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

function quoteName(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``;
}

async function countTables(conn: Connection): Promise<TableCounts> {
  const tables = await mysqlRows(
    conn,
    "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'",
  );
  if (tables.length === 0) {
    return {};
  }
  const sql = tables
    .map(([name = '']) => {
      const literal = name.replaceAll('\\', '\\\\').replaceAll("'", "''");
      return `SELECT '${literal}', COUNT(*) FROM ${quoteName(name)}`;
    })
    .join(' UNION ALL ');
  const rows = await mysqlRows(conn, sql);
  return Object.fromEntries(rows.map(([name = '', count = '0']) => [name, Number(count)]));
}

/** Rows in one extended INSERT: top-level `(` outside quoted strings. */
export function countTuples(values: string): number {
  let count = 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < values.length; i++) {
    const char = values[i];
    if (inString) {
      if (char === '\\') {
        i++;
      } else if (char === "'") {
        inString = false;
      }
    } else if (char === "'") {
      inString = true;
    } else if (char === '(') {
      count += depth === 0 ? 1 : 0;
      depth++;
    } else if (char === ')') {
      depth--;
    }
  }
  return count;
}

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

/** Reads the whole file once: gzip integrity, sha256, row counts per table, and the end marker. */
async function scanDump(
  file: string,
): Promise<{ sha256: string; bytes: number; tables: TableCounts; completed: boolean }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const tables: TableCounts = {};
  let lastLine = '';
  await pipeline(
    createReadStream(file),
    async function* hashBytes(source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        hash.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
    },
    createGunzip(),
    async function readLines(source: AsyncIterable<Buffer>) {
      for await (const line of splitLines(source)) {
        const insert = INSERT_LINE.exec(line);
        const create = insert ? null : CREATE_LINE.exec(line);
        if (insert?.[1]) {
          tables[insert[1]] = (tables[insert[1]] ?? 0) + countTuples(line.slice(insert[0].length));
        } else if (create?.[1]) {
          tables[create[1]] ??= 0;
        }
        if (line.trim() !== '') {
          lastLine = line;
        }
      }
    },
  );
  return {
    sha256: hash.digest('hex'),
    bytes,
    tables,
    completed: lastLine.startsWith('-- Dump completed'),
  };
}

function compareCounts(expected: TableCounts, actual: TableCounts): string[] {
  const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])];
  return names
    .filter((name) => expected[name] !== actual[name])
    .map(
      (name) =>
        `${name}: expected ${expected[name] ?? 'missing'}, got ${actual[name] ?? 'missing'}`,
    );
}

function fail(title: string, problems: string[]): never {
  throw new Error(`${title}\n  ${problems.join('\n  ')}`);
}

function backupDir(): string {
  const dir = process.env['DK_BACKUP_DIR'];
  if (!dir) {
    throw new Error('Set DK_BACKUP_DIR to a folder outside every repo and synced folder');
  }
  mkdirSync(dir, { recursive: true });
  // Dumps hold real data, so they must never sit where git could commit them.
  if (spawnSync('git', ['-C', dir, 'rev-parse'], { stdio: 'ignore' }).status === 0) {
    throw new Error(`DK_BACKUP_DIR (${dir}) is inside a git repo`);
  }
  return resolve(dir);
}

async function createBackup(conn: Connection, target: Target): Promise<string> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
  const file = join(backupDir(), `${conn.database}_${target}_${stamp}.sql.gz`);
  const partial = `${file}.partial`;
  const args = [
    ...clientArgs(conn),
    '--single-transaction',
    '--routines',
    '--triggers',
    '--hex-blob',
    '--no-tablespaces',
    '--set-gtid-purged=OFF',
    conn.database,
  ];
  const spinner = ui.createSpinner(`Dumping ${conn.database}...`);
  spinner.start();
  try {
    await runChild('mysqldump', args, clientEnv(conn), (child) =>
      pipeline(child.stdout, createGzip(), createWriteStream(partial)),
    );
    const scan = await scanDump(partial);
    if (!scan.completed) {
      fail('Dump is incomplete', ['no "-- Dump completed" line at the end']);
    }
    renameSync(partial, file);
    const manifest: Manifest = {
      file: basename(file),
      database: conn.database,
      host: conn.host,
      target,
      createdAt: new Date().toISOString(),
      sha256: scan.sha256,
      bytes: scan.bytes,
      tables: scan.tables,
    };
    writeFileSync(`${file}.json`, `${JSON.stringify(manifest, null, 2)}\n`);
  } finally {
    spinner.stop();
    rmSync(partial, { force: true });
  }
  return file;
}

function isManifest(value: unknown): value is Manifest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { sha256, tables } = value as Partial<Record<keyof Manifest, unknown>>;
  return (
    typeof sha256 === 'string' &&
    typeof tables === 'object' &&
    tables !== null &&
    Object.values(tables).every((n) => Number.isInteger(n))
  );
}

function readManifest(file: string): Manifest {
  const path = `${file}.json`;
  if (!existsSync(path)) {
    throw new Error(`${path} is missing: only backups made by dk db backup can be checked`);
  }
  const manifest: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isManifest(manifest)) {
    throw new Error(`${path} is not a dk backup manifest`);
  }
  return manifest;
}

async function verifyBackupFile(file: string): Promise<Manifest> {
  if (!existsSync(file)) {
    throw new Error(`${file} not found`);
  }
  const manifest = readManifest(file);
  const scan = await scanDump(file).catch((error: unknown) =>
    fail(`Backup ${basename(file)} is damaged`, [errorMessage(error)]),
  );
  const problems = [
    ...(scan.sha256 === manifest.sha256 ? [] : ['sha256 differs from the manifest']),
    ...(scan.completed ? [] : ['no "-- Dump completed" line at the end']),
    ...compareCounts(manifest.tables, scan.tables),
  ];
  if (problems.length > 0) {
    fail(`Backup ${basename(file)} failed its check`, problems);
  }
  const rows = Object.values(manifest.tables).reduce((sum, n) => sum + n, 0);
  ui.success(
    'Backup file is intact',
    `${Object.keys(manifest.tables).length} tables, ${rows} rows, from ${manifest.target} ${manifest.database} at ${manifest.createdAt}`,
  );
  return manifest;
}

/** Drops definers: the project admin user may not create objects owned by another user. */
async function* toSqlText(lines: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of lines) {
    yield `${line.startsWith('INSERT INTO ') ? line : line.replace(DEFINER, '')}\n`;
  }
}

async function replaceDatabase(conn: Connection, file: string): Promise<void> {
  const objects = await mysqlRows(
    conn,
    'SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = DATABASE()',
  );
  const names = (type: string) =>
    objects.filter(([, t]) => t === type).map(([name = '']) => quoteName(name));
  const views = names('VIEW');
  const tables = names('BASE TABLE');
  const drops = [
    'SET FOREIGN_KEY_CHECKS = 0',
    ...(views.length > 0 ? [`DROP VIEW IF EXISTS ${views.join(', ')}`] : []),
    ...(tables.length > 0 ? [`DROP TABLE IF EXISTS ${tables.join(', ')}`] : []),
  ];
  await mysqlRows(conn, drops.join('; '));
  const spinner = ui.createSpinner(`Loading ${basename(file)} into ${conn.database}...`);
  spinner.start();
  try {
    await runChild('mysql', [...clientArgs(conn), conn.database], clientEnv(conn), (child) =>
      pipeline(createReadStream(file), createGunzip(), splitLines, toSqlText, child.stdin),
    );
  } finally {
    spinner.stop();
  }
}

async function checkRestored(conn: Connection, manifest: Manifest): Promise<void> {
  const problems = compareCounts(manifest.tables, await countTables(conn));
  if (problems.length > 0) {
    fail(`${conn.database} does not match the backup`, problems);
  }
  ui.success(
    'Restore matches the backup',
    `${conn.database} on ${conn.host}: every table has the row count in the manifest`,
  );
}

async function withThrowawayMysql(use: (conn: Connection) => Promise<void>): Promise<void> {
  const version = readConfig()?.database?.mysqlVersion ?? '8.4';
  const name = `dk-restore-check-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  // MYSQL_ROOT_PASSWORD is passed by name, so the value never shows on a command line.
  const env = { ...process.env, MYSQL_ROOT_PASSWORD: password };
  const runArgs = ['run', '-d', '--rm', '--name', name, '-e', 'MYSQL_ROOT_PASSWORD'];
  runArgs.push('-e', 'MYSQL_DATABASE=restore_check', '-p', '127.0.0.1::3306', `mysql:${version}`);
  ui.info('Throwaway MySQL', `${name} (mysql:${version})`);
  await runChild('docker', runArgs, env);
  try {
    const mapped = (await runChild('docker', ['port', name, '3306'], env)).trim().split('\n')[0];
    const port = Number(mapped?.split(':').pop());
    const conn = { host: '127.0.0.1', port, username: 'root', password, database: 'restore_check' };
    await waitForMysql(conn);
    await use(conn);
  } finally {
    // A failed cleanup must not hide the real result; `docker ps` shows a leftover container.
    await runChild('docker', ['rm', '-f', name], env).catch(() => '');
  }
}

async function waitForMysql(conn: Connection): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      await mysqlRows(conn, 'SELECT 1');
      return;
    } catch {
      await sleep(1000);
    }
  }
  throw new Error('Throwaway MySQL did not start within 2 minutes');
}

function git(args: string[]): string {
  return spawnSync('git', args, { encoding: 'utf8' }).stdout;
}

async function confirmWrite(target: Target, conn: Connection, force: boolean): Promise<void> {
  if (target === 'local') {
    if (!isLocalHost(conn.host)) {
      throw new Error(`--target local points at ${conn.host}; restore writes only to localhost`);
    }
    return;
  }
  if (!force) {
    throw new Error(`Restoring into ${target} needs --force-target`);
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
    if (target === 'prod' && process.env['DK_ALLOW_PROD'] === '1') {
      return;
    }
    throw new Error('Confirming needs a terminal to type the database name');
  }
  const answer: { typed: string } = await inquirer.prompt([
    {
      type: 'input',
      name: 'typed',
      message: `This replaces every table in ${chalk.red(conn.database)} on ${target}. Type the database name:`,
    },
  ]);
  if (answer.typed !== conn.database) {
    throw new Error('The name did not match; nothing was changed');
  }
}

export async function dbBackup(options: { target?: string }): Promise<void> {
  ui.section('💾 Database Backup', 'gzipped mysqldump plus a manifest');
  const target = parseTarget(options.target);
  const conn = adminConnection(target);
  const file = await createBackup(conn, target);
  await verifyBackupFile(file);
  ui.info('Saved', file);
}

export async function dbBackupVerify(file: string, options: { restore?: boolean }): Promise<void> {
  ui.section('🔎 Backup Check', basename(file));
  const manifest = await verifyBackupFile(file);
  if (options.restore) {
    await withThrowawayMysql(async (conn) => {
      await replaceDatabase(conn, file);
      await checkRestored(conn, manifest);
    });
  }
}

export async function dbRestore(
  file: string,
  options: { target?: string; forceTarget?: boolean },
): Promise<void> {
  ui.section('📥 Database Restore', basename(file));
  const target = parseTarget(options.target);
  const conn = adminConnection(target);
  const manifest = await verifyBackupFile(file);
  await confirmWrite(target, conn, options.forceTarget === true);
  if (target !== 'local') {
    ui.info('Safety backup', `Backing up ${target} as it is now, before replacing it`);
    await createBackup(conn, target);
  }
  await replaceDatabase(conn, file);
  await checkRestored(conn, manifest);
}
