import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import chalk from 'chalk';

import { readConfig } from '../utils/config.js';
import { ui } from '../utils/ui-helpers.js';
import {
  confirmWrite,
  connect,
  git,
  mysqlRows,
  parseTarget,
  sqlString,
  type Connection,
} from './db-client.js';

export type Migration = { version: number; file: string; sha256: string; sql: string };
type Applied = {
  version: number;
  file: string;
  sha256: string;
  method: string;
  by: string;
  at: string;
};
type State = 'applied' | 'pending' | 'edited' | 'unknown';
type Row = { version: number; file: string; state: State; applied?: Applied };

const FILE_NAME = /^v(\d+)_[a-z0-9_]+\.sql$/;
export const TABLE = '_schema_migrations';
const MAIN = 'origin/main';
const LOCK_HEADER =
  '# dk db lock: sha256 of each migration (LF line endings). Written by `dk db lock`; never edit by hand.';

/** Hash with LF endings, so a Windows checkout and CI agree on the same file. */
export function hashSql(text: string): string {
  return createHash('sha256')
    .update(text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n'))
    .digest('hex');
}

export function paths(): { dir: string; lock: string } {
  const db = readConfig()?.database;
  const dir = db?.migrationsDir;
  if (!dir) {
    throw new Error('dk.config.json needs database.migrationsDir');
  }
  return { dir, lock: db.lockFile ?? join(dirname(dir), 'migrations.lock') };
}

function versionOf(file: string): number {
  return Number(FILE_NAME.exec(file)?.[1]);
}

function readMigrations(dir: string): Migration[] {
  const files = readdirSync(dir).filter((file) => file.endsWith('.sql'));
  const bad = files.filter((file) => !FILE_NAME.test(file));
  if (bad.length > 0) {
    throw new Error(`Migration names must look like v8_add_coupons.sql: ${bad.join(', ')}`);
  }
  // Ordered by number, never by name, so v10 comes after v9.
  const sorted: Migration[] = [];
  for (const file of files) {
    const sql = readFileSync(join(dir, file), 'utf8');
    const migration = { version: versionOf(file), file, sha256: hashSql(sql), sql };
    const at = sorted.findIndex((m) => m.version > migration.version);
    sorted.splice(at === -1 ? sorted.length : at, 0, migration);
  }
  return sorted;
}

export function parseLock(text: string): Map<string, string> {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.split(/\s+/));
  return new Map(entries.map(([file = '', sha = '']) => [file, sha]));
}

function lockText(migrations: Migration[]): string {
  return [LOCK_HEADER, ...migrations.map((m) => `${m.file} ${m.sha256}`), ''].join('\n');
}

/** Files on origin/main are frozen; their hashes there are the reference, lock or no lock. */
function frozenOnMain(dir: string): Map<string, string> | null {
  if (git(['rev-parse', '--verify', '--quiet', MAIN]).trim() === '') {
    return null;
  }
  const listed = git(['ls-tree', '--name-only', `${MAIN}:${dir.replaceAll('\\', '/')}`]);
  const files = listed.split('\n').filter((file) => FILE_NAME.test(file));
  return new Map(
    files.map((file) => [
      file,
      hashSql(git(['show', `${MAIN}:${dir.replaceAll('\\', '/')}/${file}`])),
    ]),
  );
}

function stripSqlNoise(sql: string): string {
  return sql
    .replaceAll(/'(?:[^'\\]|\\.)*'/g, "''")
    .replaceAll(/--[^\n]*/g, '')
    .replaceAll(/\/\*[\s\S]*?\*\//g, '');
}

/** Statements that lose data or break running code: DROP, RENAME, TRUNCATE, ALTER to NOT NULL without a default. */
export function destructiveStatements(sql: string): string[] {
  return stripSqlNoise(sql)
    .split(';')
    .map((statement) => statement.replaceAll(/\s+/g, ' ').trim())
    .filter((statement) => {
      const upper = statement.toUpperCase();
      const notNullWithoutDefault =
        upper.startsWith('ALTER TABLE') && /\bNOT NULL\b/.test(upper) && !/\bDEFAULT\b/.test(upper);
      return /\b(DROP|RENAME|TRUNCATE)\b/.test(upper) || notNullWithoutDefault;
    });
}

function ruleProblems(
  migrations: Migration[],
  lock: Map<string, string>,
  frozen: Map<string, string> | null,
) {
  const problems: string[] = [];
  const versions = migrations.map((m) => m.version);
  const duplicates = versions.filter((v, i) => versions.indexOf(v) !== i);
  problems.push(...[...new Set(duplicates)].map((v) => `v${v} is used by more than one file`));
  for (const m of migrations) {
    const locked = lock.get(m.file);
    if (locked === undefined) {
      problems.push(`${m.file} is not in the lock: run dk db lock`);
    } else if (locked !== m.sha256) {
      problems.push(
        `${m.file} differs from its lock hash: run dk db lock (or undo the edit if it is on main)`,
      );
    }
    const onMain = frozen?.get(m.file);
    if (onMain !== undefined && onMain !== m.sha256) {
      problems.push(`${m.file} is on main and frozen: put the fix in a new migration`);
    }
    if (
      onMain === undefined &&
      destructiveStatements(m.sql).length > 0 &&
      !/^-- destructive: \S/m.test(m.sql)
    ) {
      problems.push(`${m.file} has a destructive statement: add a line "-- destructive: <reason>"`);
    }
  }
  const files = new Set(migrations.map((m) => m.file));
  problems.push(
    ...[...lock.keys()].filter((f) => !files.has(f)).map((f) => `${f} is in the lock but missing`),
  );
  problems.push(
    ...[...(frozen?.keys() ?? [])]
      .filter((f) => !files.has(f))
      .map((f) => `${f} is on main and was deleted`),
  );
  return problems;
}

export function report(title: string, problems: string[]): void {
  if (problems.length > 0) {
    throw new Error(`${title}\n  ${problems.join('\n  ')}`);
  }
}

export function loadChecked(): { migrations: Migration[]; problems: string[] } {
  const { dir, lock } = paths();
  const migrations = readMigrations(dir);
  const lockMap = parseLock(existsSync(lock) ? readFileSync(lock, 'utf8') : '');
  const frozen = frozenOnMain(dir);
  if (!frozen) {
    ui.warning(`${MAIN} not found`, 'Frozen-file check skipped: run git fetch');
  }
  return { migrations, problems: ruleProblems(migrations, lockMap, frozen) };
}

async function hasTable(conn: Connection): Promise<boolean> {
  const rows = await mysqlRows(
    conn,
    `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${TABLE}'`,
  );
  return rows[0]?.[0] === '1';
}

export async function readApplied(conn: Connection): Promise<Applied[] | null> {
  if (!(await hasTable(conn))) {
    return null;
  }
  const rows = await mysqlRows(
    conn,
    `SELECT version, file_name, sha256, method, applied_by, applied_at FROM ${TABLE} ORDER BY version`,
  );
  return rows.map(([version = '', file = '', sha256 = '', method = '', by = '', at = '']) => ({
    version: Number(version),
    file,
    sha256,
    method,
    by,
    at,
  }));
}

export function compare(migrations: Migration[], applied: Applied[]): Row[] {
  const byVersion = new Map(applied.map((a) => [a.version, a]));
  const rows: Row[] = migrations.map((m) => {
    const row = byVersion.get(m.version);
    if (!row) {
      return { version: m.version, file: m.file, state: 'pending' };
    }
    const state: State = row.sha256 === m.sha256 && row.file === m.file ? 'applied' : 'edited';
    return { version: m.version, file: m.file, state, applied: row };
  });
  const known = new Set(migrations.map((m) => m.version));
  const unknown = applied.filter((a) => !known.has(a.version));
  rows.push(
    ...unknown.map((a): Row => ({
      version: a.version,
      file: a.file,
      state: 'unknown',
      applied: a,
    })),
  );
  return rows;
}

/** Pending files below the highest applied version: a hotfix or a branch that merged late. */
export function outOfOrder(rows: Row[]): Row[] {
  const highest = Math.max(0, ...rows.filter((r) => r.applied).map((r) => r.version));
  return rows.filter((r) => r.state === 'pending' && r.version < highest);
}

function whoRuns(): string {
  const name = git(['config', 'user.name']).trim() || userInfo().username;
  return `${name} on ${hostname()}`;
}

export async function insertRows(
  conn: Connection,
  migrations: Migration[],
  method: 'baseline' | 'record' | 'migrate',
) {
  const values = migrations.map(
    (m) =>
      `(${m.version}, ${sqlString(m.file)}, '${m.sha256}', '${method}', ${sqlString(whoRuns())}, CURRENT_USER())`,
  );
  await mysqlRows(
    conn,
    `INSERT INTO ${TABLE} (version, file_name, sha256, method, applied_by, db_user) VALUES ${values.join(', ')}`,
  );
}

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  version INT UNSIGNED NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  method ENUM('baseline', 'record', 'migrate') NOT NULL,
  applied_by VARCHAR(255) NOT NULL,
  db_user VARCHAR(255) NOT NULL,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (version)
)`;
const APPEND_ONLY = ['UPDATE', 'DELETE'].map(
  (event) =>
    `CREATE TRIGGER IF NOT EXISTS ${TABLE}_no_${event.toLowerCase()} BEFORE ${event} ON ${TABLE} ` +
    `FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${TABLE} is append-only'`,
);

export async function createMigrationsTable(conn: Connection): Promise<void> {
  await mysqlRows(conn, [CREATE_TABLE, ...APPEND_ONLY].join(';\n'));
}

const STATE_COLOR: Record<State, (text: string) => string> = {
  applied: chalk.green,
  pending: chalk.yellow,
  edited: chalk.red,
  unknown: chalk.red,
};

function printRows(rows: Row[]): void {
  ui.table(
    rows.map((r) => ({
      key: `v${r.version}`,
      value: `${STATE_COLOR[r.state](r.state.padEnd(8))} ${r.file}${
        r.applied ? chalk.gray(`  ${r.applied.method} ${r.applied.at} by ${r.applied.by}`) : ''
      }`,
    })),
  );
}

async function readState(target: string | undefined) {
  const conn = connect(parseTarget(target), 'user');
  const { migrations } = loadChecked();
  const applied = await readApplied(conn);
  return { conn, migrations, applied, rows: compare(migrations, applied ?? []) };
}

export function driftProblems(rows: Row[]): string[] {
  return rows
    .filter((r) => r.state === 'edited' || r.state === 'unknown')
    .map((r) =>
      r.state === 'edited'
        ? `v${r.version} ${r.file}: the file changed after it was applied`
        : `v${r.version} ${r.file}: applied, but no such file here`,
    );
}

export async function dbCheck(options: { remote?: boolean; target?: string }): Promise<void> {
  ui.section('🧾 Migration Check', 'lock, frozen files, numbering, destructive markers');
  const { migrations, problems } = loadChecked();
  report('Migration rules failed', problems);
  ui.success('Rules pass', `${migrations.length} migrations`);
  if (!options.remote) {
    return;
  }
  const { rows } = await readState(options.target ?? 'uat');
  report('Remote check failed', [
    ...driftProblems(rows),
    ...outOfOrder(rows).map(
      (r) => `${r.file}: its number is not above the highest applied version; renumber it`,
    ),
  ]);
  ui.success(
    'Remote matches',
    'no applied file changed, every new number is above the applied ones',
  );
}

export function dbLock(): void {
  ui.section('🔒 Migration Lock', 'hash every migration file');
  const { dir, lock } = paths();
  const migrations = readMigrations(dir);
  const frozen = frozenOnMain(dir);
  const changed = migrations.filter((m) => {
    const onMain = frozen?.get(m.file);
    return onMain !== undefined && onMain !== m.sha256;
  });
  report(
    'Frozen files changed: undo the edit and put the fix in a new migration',
    changed.map((m) => m.file),
  );
  const text = lockText(migrations);
  const before = existsSync(lock) ? readFileSync(lock, 'utf8') : '';
  if (before.replaceAll('\r\n', '\n') === text) {
    ui.success('Lock is up to date', lock);
    return;
  }
  writeFileSync(lock, text);
  ui.success('Lock written', `${lock}: ${migrations.length} migrations`);
}

export async function dbBaseline(options: { upTo?: string; target?: string }): Promise<void> {
  ui.section('📌 Migration Baseline', `record v1..${options.upTo ?? '?'} as already applied`);
  const upTo = Number(options.upTo?.replace(/^v/, ''));
  if (!Number.isInteger(upTo) || upTo < 1) {
    throw new Error('--up-to needs a version, for example --up-to v6');
  }
  const target = parseTarget(options.target);
  const conn = connect(target, 'admin');
  const { migrations, problems } = loadChecked();
  report('Fix the migration rules first', problems);
  const covered = migrations.filter((m) => m.version <= upTo);
  if (!covered.some((m) => m.version === upTo)) {
    throw new Error(`There is no migration v${upTo}`);
  }
  await confirmWrite(
    target,
    conn,
    `This records v1..v${upTo} as applied, without running them, in`,
  );
  if ((await readApplied(conn))?.length) {
    throw new Error(
      `${TABLE} already has rows on ${conn.database}: baseline runs once per database`,
    );
  }
  await createMigrationsTable(conn);
  await insertRows(conn, covered, 'baseline');
  ui.success('Baseline written', `${covered.length} migrations recorded on ${conn.database}`);
}

export async function dbRecord(version: string, options: { target?: string }): Promise<void> {
  ui.section('✍️ Migration Record', `${version}: run by hand, now recorded`);
  const target = parseTarget(options.target);
  const conn = connect(target, 'admin');
  const { migrations, problems } = loadChecked();
  report('Fix the migration rules first', problems);
  const migration = migrations.find((m) => m.version === Number(version.replace(/^v/, '')));
  if (!migration) {
    throw new Error(`There is no migration ${version}`);
  }
  await confirmWrite(target, conn, `This records ${migration.file} as applied in`);
  const applied = await readApplied(conn);
  if (!applied) {
    throw new Error(`${conn.database} has no ${TABLE}: run dk db baseline first`);
  }
  if (applied.some((a) => a.version === migration.version)) {
    throw new Error(`${migration.file} is already recorded on ${conn.database}`);
  }
  await insertRows(conn, [migration], 'record');
  ui.success('Recorded', `${migration.file} on ${conn.database}`);
}

export async function dbMigrationStatus(options: { target?: string }): Promise<void> {
  ui.section('🗃️ Migration Status', 'files compared with the database');
  const { conn, rows, applied } = await readState(options.target);
  const [version] = (await mysqlRows(conn, 'SELECT VERSION()'))[0] ?? [];
  ui.info('Server', `MySQL ${version ?? '?'}`);
  if (!applied) {
    ui.warning(`No ${TABLE} table`, 'Every file shows as pending until dk db baseline runs');
  }
  printRows(rows);
  for (const r of outOfOrder(rows)) {
    ui.warning(
      `v${r.version} is pending below an applied version`,
      'migrate needs --allow-out-of-order',
    );
  }
}

export async function dbVerify(options: { target?: string }): Promise<void> {
  ui.section('✅ Migration Verify', 'fails on edited or unknown versions');
  const { rows, applied } = await readState(options.target);
  if (!applied) {
    throw new Error(`No ${TABLE} table: run dk db baseline first`);
  }
  report('Database and files disagree', driftProblems(rows));
  const pending = rows.filter((r) => r.state === 'pending').length;
  ui.success('Database matches the files', `${applied.length} applied, ${pending} pending`);
}
