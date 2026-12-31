import { hostname, userInfo } from 'node:os';

import chalk from 'chalk';

import { ui } from '../utils/ui-helpers.js';
import {
  confirmWrite,
  connect,
  git,
  mysqlRows,
  parseTarget,
  sqlString,
  type Connection,
  type Target,
} from './db-client.js';
import {
  hashSql,
  keyOf,
  loadChecked,
  nameOf,
  parseVersion,
  paths,
  type Migration,
  type Side,
} from './db-files.js';
import { TABLE } from './db-structure.js';

/**
 * `start` is written before a file runs, so a run that broke off is seen. `update` is a draft that
 * changed after it ran here, `skip` a file for the other side, `remove` a draft that was taken away.
 */
const METHODS = ['baseline', 'record', 'migrate', 'start', 'update', 'skip', 'remove'] as const;
export type Method = (typeof METHODS)[number];
type File = Pick<Migration, 'version' | 'patch' | 'file' | 'sha256' | 'sql'>;
export type Applied = Omit<File, 'sql'> & {
  key: number;
  method: Method;
  by: string;
  at: string;
  /** The file as it was then. Null in a table written by an older dk. */
  sql: string | null;
  /** The catch-up SQL that ran instead of the file. */
  ranSql: string | null;
};
export type State = 'applied' | 'skipped' | 'pending' | 'edited' | 'unknown' | 'failed';
export type Row = {
  key: number;
  name: string;
  file: string;
  state: State;
  migration?: Migration;
  applied?: Applied;
};

export function sideOf(target: Target): Side {
  return target === 'prod' ? 'prod' : 'uat';
}

async function columnsOf(conn: Connection): Promise<Set<string>> {
  const rows = await mysqlRows(
    conn,
    `SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '${TABLE}'`,
  );
  return new Set(rows.map(([name = '']) => name));
}

function toMethod(value: string | undefined): Method {
  const method = METHODS.find((name) => name === value);
  if (!method) {
    throw new Error(`${TABLE} has the unknown method ${value}: update dk`);
  }
  return method;
}

function fromHex(value: string): string | null {
  return value === '-' ? null : Buffer.from(value, 'hex').toString('utf8');
}

/** Every row in the order it was written, or null without a history table. */
export async function readHistory(conn: Connection): Promise<Applied[] | null> {
  const columns = await columnsOf(conn);
  if (columns.size === 0) {
    return null;
  }
  const isOld = !columns.has('revision');
  const rows = await mysqlRows(
    conn,
    `SELECT version, ${isOld ? '0' : 'patch'}, file_name, sha256, method, applied_by, applied_at,
      ${isOld ? "'-', '-'" : "COALESCE(HEX(sql_text), '-'), COALESCE(HEX(ran_sql), '-')"}
      FROM ${TABLE} ORDER BY ${isOld ? 'version' : 'run_order'}`,
  );
  return rows.map(
    ([version, patch, file = '', sha256 = '', method, by = '', at = '', sql = '-', ran = '-']) => ({
      version: Number(version),
      patch: Number(patch),
      key: keyOf(Number(version), Number(patch)),
      file,
      sha256,
      method: toMethod(method),
      by,
      at,
      sql: fromHex(sql),
      ranSql: fromHex(ran),
    }),
  );
}

/** The newest row of each version, without the drafts that were taken away. */
export function latest(history: readonly Applied[]): Applied[] {
  const byKey = new Map(history.map((row) => [row.key, row]));
  return [...byKey.values()]
    .filter((row) => row.method !== 'remove')
    .toSorted((a, b) => a.key - b.key);
}

function stateOf(m: Migration, row: Applied | undefined, side: Side): State {
  const isForHere = m.only === null || m.only === side;
  if (row?.method === 'start') {
    return 'failed';
  }
  if (row === undefined || (row.method === 'skip' && isForHere)) {
    return 'pending';
  }
  if (row.method === 'skip') {
    return 'skipped';
  }
  return isForHere && row.sha256 === m.sha256 && row.file === m.file ? 'applied' : 'edited';
}

export function compare(migrations: Migration[], applied: Applied[], side: Side): Row[] {
  const byKey = new Map(applied.map((row) => [row.key, row]));
  const known = new Set(migrations.map((m) => m.key));
  return [
    ...migrations.map((m): Row => {
      const row = byKey.get(m.key);
      return {
        key: m.key,
        name: nameOf(m),
        file: m.file,
        state: stateOf(m, row, side),
        migration: m,
        ...(row ? { applied: row } : {}),
      };
    }),
    ...applied
      .filter((row) => !known.has(row.key))
      .map((row): Row => ({
        key: row.key,
        name: nameOf(row),
        file: row.file,
        state: row.method === 'start' ? 'failed' : 'unknown',
        applied: row,
      })),
  ].toSorted((a, b) => a.key - b.key);
}

/** The last version that ran here, patches included. */
export function highestKey(rows: readonly Row[]): number {
  return Math.max(
    0,
    ...rows.filter((row) => row.applied && row.state !== 'pending').map((r) => r.key),
  );
}

/** Pending files below the last applied one. A patch is late on uat and local on purpose. */
export function outOfOrder(rows: Row[]): Row[] {
  const highest = highestKey(rows);
  return rows.filter((row) => row.state === 'pending' && row.key < highest);
}

function whoRuns(): string {
  const name = git(['config', 'user.name']).trim() || userInfo().username;
  return `${process.env['DK_RUN_BY'] ?? name} on ${hostname()}`;
}

function sqlText(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  return value === '' ? "''" : `CONVERT(0x${Buffer.from(value).toString('hex')} USING utf8mb4)`;
}

export type NewRow = { file: File; method: Method; ranSql?: string };

export async function insertRows(conn: Connection, rows: readonly NewRow[]): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const statements = rows.map(({ file, method, ranSql }) => {
    const values = [
      file.version,
      file.patch,
      'COALESCE(MAX(revision), 0) + 1',
      sqlString(file.file),
      sqlString(file.sha256),
      sqlString(method),
      sqlString(whoRuns()),
      'CURRENT_USER()',
      sqlText(file.sql),
      sqlText(ranSql),
    ];
    return (
      `INSERT INTO ${TABLE} (version, patch, revision, file_name, sha256, method, applied_by, db_user, sql_text, ran_sql) ` +
      `SELECT ${values.join(', ')} FROM ${TABLE} WHERE version = ${file.version} AND patch = ${file.patch}`
    );
  });
  // One transaction: a run is recorded completely or not at all.
  await mysqlRows(conn, `START TRANSACTION;\n${statements.join(';\n')};\nCOMMIT;\n`);
}

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  version INT UNSIGNED NOT NULL,
  patch INT UNSIGNED NOT NULL DEFAULT 0,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  run_order INT UNSIGNED NOT NULL AUTO_INCREMENT,
  file_name VARCHAR(255) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  method VARCHAR(10) NOT NULL,
  applied_by VARCHAR(255) NOT NULL,
  db_user VARCHAR(255) NOT NULL,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  sql_text MEDIUMTEXT NULL,
  ran_sql MEDIUMTEXT NULL,
  PRIMARY KEY (version, patch, revision),
  UNIQUE KEY unique_run_order (run_order)
)`;
/** From the table of dk 1.0.13, which had one row for each version. */
const UPGRADE_TABLE = `ALTER TABLE ${TABLE}
  ADD COLUMN patch INT UNSIGNED NOT NULL DEFAULT 0 AFTER version,
  ADD COLUMN revision INT UNSIGNED NOT NULL DEFAULT 1 AFTER patch,
  ADD COLUMN run_order INT UNSIGNED NOT NULL AUTO_INCREMENT AFTER revision,
  MODIFY COLUMN method VARCHAR(10) NOT NULL,
  ADD COLUMN sql_text MEDIUMTEXT NULL,
  ADD COLUMN ran_sql MEDIUMTEXT NULL,
  DROP PRIMARY KEY,
  ADD PRIMARY KEY (version, patch, revision),
  ADD UNIQUE KEY unique_run_order (run_order)`;
const APPEND_ONLY = ['UPDATE', 'DELETE'].map(
  (event) =>
    `CREATE TRIGGER IF NOT EXISTS ${TABLE}_no_${event.toLowerCase()} BEFORE ${event} ON ${TABLE} ` +
    `FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${TABLE} is append-only'`,
);

/** Makes the history table, or brings an older one up to date. */
export async function prepareHistoryTable(conn: Connection): Promise<void> {
  const columns = await columnsOf(conn);
  if (columns.has('revision')) {
    return;
  }
  // One at a time: in a query with several statements, MySQL keeps the `;` as part of the trigger.
  for (const sql of [columns.size === 0 ? CREATE_TABLE : UPGRADE_TABLE, ...APPEND_ONLY]) {
    await mysqlRows(conn, sql);
  }
}

/** The text of a file as it ran. An older table lacks it, so it is looked up in git by its hash. */
export function oldSql(row: Applied, migrations: readonly Migration[]): string | null {
  const same = migrations.find((m) => m.sha256 === row.sha256);
  if (row.sql !== null || same) {
    return row.sql ?? same?.sql ?? null;
  }
  const path = `./${paths().dir.replaceAll('\\', '/')}/${row.file}`;
  for (const commit of git(['log', '--all', '--format=%H', '--', path]).split('\n')) {
    const sql = commit === '' ? '' : git(['show', `${commit}:${path}`]);
    if (sql !== '' && hashSql(sql) === row.sha256) {
      return sql;
    }
  }
  return null;
}

const STATE_COLOR: Record<State, (text: string) => string> = {
  applied: chalk.green,
  skipped: chalk.gray,
  pending: chalk.yellow,
  edited: chalk.yellow,
  unknown: chalk.yellow,
  failed: chalk.red,
};

export function printRows(rows: Row[]): void {
  ui.table(
    rows.map(({ name, state, file, applied }) => ({
      key: name,
      value: `${STATE_COLOR[state](state.padEnd(8))} ${file}${
        applied ? chalk.gray(`  ${applied.method} ${applied.at} by ${applied.by}`) : ''
      }`,
    })),
  );
}

export async function readRows(conn: Connection, target: Target, migrations: Migration[]) {
  const history = await readHistory(conn);
  return { history, rows: compare(migrations, latest(history ?? []), sideOf(target)) };
}

export function failedProblems(rows: Row[]): string[] {
  return rows
    .filter((row) => row.state === 'failed')
    .map(
      (row) =>
        `${row.name} broke off, so half of it may be there. Finish or undo it by hand, then run ` +
        `dk db record ${row.name}, with --undone if nothing of it is left`,
    );
}

export function changedProblems(rows: Row[]): string[] {
  return rows
    .filter((row) => row.state === 'edited' || row.state === 'unknown')
    .map((row) =>
      row.state === 'edited'
        ? `${row.name} ${row.file}: the file changed after it was applied`
        : `${row.name} ${row.file}: applied, but no such file here`,
    );
}

export function dbCheck(): void {
  ui.section('🧾 Migration Check', 'lock, frozen files, numbering, content');
  ui.success('Rules pass', `${loadChecked().length} migrations`);
}

export async function dbBaseline(options: { upTo?: string; target?: string }): Promise<void> {
  ui.section('📌 Migration Baseline', `record v1..${options.upTo ?? '?'} as already applied`);
  const upTo = parseVersion(options.upTo ?? '');
  const target = parseTarget(options.target);
  const conn = connect(target, 'admin');
  const migrations = loadChecked();
  const covered = migrations.filter((m) => m.key <= keyOf(upTo.version, upTo.patch));
  if (covered.at(-1)?.key !== keyOf(upTo.version, upTo.patch)) {
    throw new Error(`There is no migration ${nameOf(upTo)}`);
  }
  await confirmWrite(
    target,
    conn,
    `This records v1..${nameOf(upTo)} as applied, without running them, in`,
  );
  if ((await readHistory(conn))?.length) {
    throw new Error(
      `${TABLE} already has rows on ${conn.database}: baseline runs once per database`,
    );
  }
  await prepareHistoryTable(conn);
  await insertRows(
    conn,
    covered.map((file) => ({ file, method: 'baseline' })),
  );
  ui.success('Baseline written', `${covered.length} migrations recorded on ${conn.database}`);
}

export async function dbRecord(
  version: string,
  options: { target?: string; undone?: boolean },
): Promise<void> {
  ui.section('✍️ Migration Record', `${version}: finished or undone by hand, now recorded`);
  const target = parseTarget(options.target);
  const conn = connect(target, 'admin');
  const migrations = loadChecked();
  const name = nameOf(parseVersion(version));
  const { history, rows } = await readRows(conn, target, migrations);
  if (!history) {
    throw new Error(`${conn.database} has no ${TABLE}: run dk db baseline first`);
  }
  const row = rows.find((r) => r.name === name);
  if (row?.state !== 'failed' && (row?.state !== 'pending' || options.undone)) {
    throw new Error(`${name} is ${row?.state ?? 'not a migration here'} on ${conn.database}`);
  }
  const { migration, applied } = row;
  const file = options.undone ? applied : (migration ?? applied);
  if (!file) {
    throw new Error(`There is no migration ${name}`);
  }
  if (target === 'prod' && applied && file.sha256 !== applied.sha256) {
    throw new Error(`${name} is frozen: record the version that ran`);
  }
  await confirmWrite(
    target,
    conn,
    `This records ${name} as ${options.undone ? 'undone' : 'applied'} in`,
  );
  await prepareHistoryTable(conn);
  await insertRows(conn, [
    { file: { ...file, sql: file.sql ?? '' }, method: options.undone ? 'remove' : 'record' },
  ]);
  ui.success('Recorded', `${name} on ${conn.database}`);
}

export async function dbMigrationStatus(options: { target?: string }): Promise<void> {
  ui.section('🗃️ Migration Status', 'files compared with the database');
  const target = parseTarget(options.target);
  const conn = connect(target, 'user');
  const { history, rows } = await readRows(conn, target, loadChecked());
  const [version] = (await mysqlRows(conn, 'SELECT VERSION()'))[0] ?? [];
  ui.info('Server', `MySQL ${version ?? '?'}`);
  if (!history) {
    ui.warning(
      `No ${TABLE} table`,
      'dk db migrate builds an empty database; one that has tables needs dk db baseline first',
    );
  }
  printRows(rows);
  for (const problem of failedProblems(rows)) {
    ui.warning('Failed', problem);
  }
}
