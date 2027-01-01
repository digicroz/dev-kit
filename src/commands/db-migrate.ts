import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { RowDataPacket } from 'mysql2/promise';

import { readConfig } from '../utils/config.js';
import { errorMessage } from '../utils/errors.js';
import { ui } from '../utils/ui-helpers.js';
import {
  countTables,
  createBackup,
  dropAllObjects,
  replaceDatabase,
  verifyBackupFile,
} from './db-backup.js';
import {
  clientArgs,
  clientEnv,
  confirmWrite,
  connect,
  isMissingProd,
  mysqlRows,
  openSession,
  parseTarget,
  quoteName,
  runChild,
  runSql,
  type Connection,
  type Target,
} from './db-client.js';
import { buildFrom, driftOf, newestBaseline, planCatchUp, replay } from './db-drafts.js';
import { databaseDir, loadChecked, report, type Migration } from './db-files.js';
import {
  changedProblems,
  failedProblems,
  hasOldName,
  highestKey,
  insertRows,
  isHistoryComplete,
  latest,
  outOfOrder,
  prepareHistoryTable,
  printRows,
  readHistory,
  readRows,
  sideOf,
  type Applied,
  type NewRow,
  type Row,
} from './db-migrations.js';
import { referenceProblems } from './db-reference.js';
import { copyDatabase, withScratch } from './db-scratch.js';
import {
  readStructure,
  structureDifferences,
  HISTORY_TABLES,
  OLD_TABLE,
  TABLE,
} from './db-structure.js';

const CHECK_LINE = /^-- check: (.+)$/gm;
/** A change that waits longer for a table blocks every query after it. */
const LOCK_SECONDS = 10;

/** `-- check:` lines run before their file; a row with anything but 0 stops the migration. */
export function checksIn(sql: string): string[] {
  return [...sql.matchAll(CHECK_LINE)].map((match) => (match[1] ?? '').trim());
}

type Options = {
  target?: string;
  patch?: boolean;
  allowOutOfOrder?: boolean;
  dryRun?: boolean;
  updateFile?: string;
  approved?: string;
  backup?: boolean;
};
type Work = { conn: Connection; target: Target; migrations: Migration[] };

/** Writes `start` first: whatever breaks off from here on is seen as failed. */
async function runRecorded(
  { conn, target }: Work,
  { rows, sql, name }: { rows: readonly NewRow[]; sql: string; name: string },
): Promise<void> {
  const [first] = rows;
  if (!first) {
    return;
  }
  await insertRows(
    conn,
    rows.map(({ file }) => ({ file, method: 'start' })),
  );
  const started = Date.now();
  const limit = target === 'local' ? '' : `SET SESSION lock_wait_timeout = ${LOCK_SECONDS};\n`;
  try {
    await runSql(conn, limit + sql);
  } catch (error) {
    throw new Error(
      `${name} failed; statements before the error may have run (MySQL cannot undo DDL). Nothing after it ran. ` +
        `dk db status says how to go on\n  ${errorMessage(error)}`,
      { cause: error },
    );
  }
  await insertRows(conn, rows);
  ui.success('Applied', `${name} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

async function applyOne(work: Work, m: Migration): Promise<void> {
  if (m.only !== null && m.only !== sideOf(work.target)) {
    await insertRows(work.conn, [{ file: m, method: 'skip' }]);
    ui.info('Skipped', `${m.file} is only for ${m.only}`);
    return;
  }
  for (const check of checksIn(m.sql)) {
    const rows = await mysqlRows(work.conn, check);
    if (rows.some((row) => row.some((value) => value !== '0'))) {
      throw new Error(`${m.file} was not run: its check found rows\n  ${check}`);
    }
  }
  await runRecorded(work, { rows: [{ file: m, method: 'migrate' }], sql: m.sql, name: m.file });
}

async function tableCount(conn: Connection): Promise<number> {
  const rows = await mysqlRows(
    conn,
    'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()',
  );
  return Number(rows[0]?.[0]);
}

/** For an empty database baseline is wrong advice: it records files without running them. */
async function noHistory(conn: Connection): Promise<Error> {
  return new Error(
    (await tableCount(conn)) === 0
      ? `${conn.database} is empty: run dk db migrate, which builds it from the files`
      : `${conn.database} has tables but no ${TABLE}: run dk db baseline first`,
  );
}

/** An empty database gets the newest baseline, and then runs the files like any other. */
async function startEmpty({ conn, migrations }: Work): Promise<void> {
  const baseline = newestBaseline(Math.max(0, ...migrations.map((m) => m.version)));
  if (baseline) {
    ui.info('Loading baseline', baseline.path);
    await runSql(conn, readFileSync(baseline.path, 'utf8'));
  }
  await prepareHistoryTable(conn);
  const covered = migrations.filter((m) => m.version <= (baseline?.version ?? 0));
  await insertRows(
    conn,
    covered.map((file) => ({ file, method: 'baseline' })),
  );
}

/** A session holding GET_LOCK for the whole run, so two migrates on one database never overlap. */
async function withMigrateLock(conn: Connection, run: () => Promise<void>): Promise<void> {
  const session = await openSession(conn);
  try {
    const [rows] = await session.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS got', [
      `dk_migrate_${conn.database}`,
    ]);
    if (rows[0]?.['got'] !== 1) {
      throw new Error(`Another dk db migrate is running on ${conn.database}`);
    }
    await run();
  } finally {
    await session.end();
  }
}

/** The files that a run would apply, in order. Throws when the order or the state forbids it. */
export function selectPending(rows: Row[], target: Target, options: Options): Migration[] {
  report('A migration failed here before', failedProblems(rows));
  const late = outOfOrder(rows);
  const pending = rows.filter((row) => row.state === 'pending').flatMap((r) => r.migration ?? []);
  if (target === 'prod') {
    report('Prod runs what was approved, and these files changed', changedProblems(rows));
    report(
      'Prod runs in strict order, and these are below its last version',
      late.map((row) => row.file),
    );
    if (options.patch) {
      const last = Math.floor(highestKey(rows) / 1000);
      return pending.filter((m) => m.patch > 0 && m.version === last);
    }
    return pending;
  }
  if (!options.allowOutOfOrder) {
    report(
      'These are below the last version here; renumber them, or rerun with --allow-out-of-order',
      late.filter((row) => row.migration?.patch === 0).map((row) => row.file),
    );
  }
  return pending;
}

/** Stands for one exact run. An approval names it, so a changed file is not approved. */
export function planHash(target: Target, files: readonly Migration[]): string {
  const text = [target, ...files.map((m) => `${m.file} ${m.sha256}`)].join('\n');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function catchUpRows(rows: readonly Row[], sql: string): NewRow[] {
  return rows
    .filter((row) => row.state === 'edited' || row.state === 'unknown')
    .flatMap(({ migration, applied }, index): NewRow[] => {
      const file = migration ?? (applied && { ...applied, sql: applied.sql ?? '' });
      // The SQL belongs to the whole set, so only its first row holds it.
      const ranSql = index === 0 ? sql : '';
      return file ? [{ file, method: migration ? 'update' : 'remove', ranSql }] : [];
    });
}

async function catchUp(work: Work, rows: Row[], options: Options): Promise<void> {
  const changed = changedProblems(rows);
  if (changed.length === 0) {
    return;
  }
  ui.info('Drafts changed', changed.join('; '));
  const typed = options.updateFile ? readFileSync(options.updateFile, 'utf8') : null;
  const sql = await planCatchUp(work.conn, {
    rows,
    migrations: work.migrations,
    side: sideOf(work.target),
    typed,
  });
  console.log(
    `\n-- Catch-up SQL for ${work.target}\n${sql || '-- Nothing: the structure is the same\n'}`,
  );
  if (!options.dryRun) {
    await runRecorded(work, { rows: catchUpRows(rows, sql), sql, name: 'Catch-up SQL' });
  }
}

/** Compares a database with a clean build of what it ran, on uat and prod. */
async function requireNoDrift({ conn, target, migrations }: Work, when: string): Promise<void> {
  if (target !== 'local') {
    const history = (await readHistory(conn)) ?? [];
    report(
      `${target} differs from its migrations ${when}`,
      await driftOf(conn, history, migrations),
    );
    ui.success('Structure matches the migrations', when);
  }
}

async function migrateAll(work: Work, options: Options, backup?: () => Promise<unknown>) {
  const { conn, target, migrations } = work;
  const isEmpty = (await readHistory(conn)) === null;
  if (isEmpty && (await tableCount(conn)) > 0) {
    throw await noHistory(conn);
  }
  if (isEmpty && options.patch) {
    throw new Error(`${conn.database} is empty, so there is nothing to patch: run without --patch`);
  }
  const { rows } = await readRows(conn, target, migrations);
  const pending = selectPending(rows, target, options);
  const plan = planHash(target, pending);
  ui.info('Plan', `${plan}: ${pending.map((m) => m.file).join(', ') || 'no new files'}`);
  if (options.approved !== undefined && options.approved !== plan) {
    throw new Error(`Approved was ${options.approved}, but the plan is ${plan} now`);
  }
  if (options.dryRun) {
    if (await hasOldName(conn)) {
      ui.info('History table', `the run renames ${OLD_TABLE} to ${TABLE}`);
    }
    await catchUp(work, rows, options);
    for (const m of pending) {
      console.log(`\n-- ${m.file}\n${m.sql}`);
    }
    return;
  }
  if (target === 'prod' && !process.stdin.isTTY && options.approved === undefined) {
    throw new Error('Without a terminal, prod needs --approved <plan>');
  }
  if (pending.length === 0 && changedProblems(rows).length === 0) {
    if (!isEmpty && !(await isHistoryComplete(conn))) {
      await backup?.();
      await prepareHistoryTable(conn);
    }
    ui.success('Nothing to apply', `${conn.database} has every migration`);
    return;
  }
  await backup?.();
  if (isEmpty) {
    await startEmpty(work);
  } else {
    await requireNoDrift(work, 'before the run');
    await prepareHistoryTable(conn);
    await catchUp(work, rows, options);
  }
  const covered = new Set(
    latest((await readHistory(conn)) ?? [])
      .filter((row) => row.method === 'baseline')
      .map((row) => row.key),
  );
  for (const m of pending.filter(({ key }) => !covered.has(key))) {
    await applyOne(work, m);
  }
  await requireNoDrift(work, 'after the run');
  ui.success('Migrated', `${pending.length} new files on ${conn.database}`);
}

export async function dbMigrate(options: Options): Promise<void> {
  ui.section('🚚 Migrate', options.dryRun ? 'show what would run' : 'apply pending migrations');
  const target = parseTarget(options.target);
  const migrations = loadChecked();
  if (options.dryRun && isMissingProd(target)) {
    ui.success('No prod database yet', 'nothing to migrate');
    return;
  }
  if (options.dryRun) {
    await migrateAll({ conn: connect(target, 'user'), target, migrations }, options);
    return;
  }
  const conn = connect(target, 'admin');
  await confirmWrite(target, conn, 'This applies pending migrations to');
  await withMigrateLock(conn, () =>
    migrateAll({ conn, target, migrations }, options, async () => {
      if (target === 'local') {
        return;
      }
      if (options.backup === false) {
        ui.warning('No dk backup', 'Only the backups of the database host can bring this back');
        return;
      }
      ui.success('Backup', await createBackup(conn, target));
    }),
  );
}

/** Runs the pending migrations on a full copy, so slow statements and bad rows show up first. */
export async function dbTrial(options: Options & { fromBackup?: string }): Promise<void> {
  ui.section('🧪 Trial', 'the same run on a throwaway copy');
  const target = parseTarget(options.target);
  const migrations = loadChecked();
  await withScratch(async (make) => {
    let copy: Connection;
    if (options.fromBackup) {
      await verifyBackupFile(options.fromBackup);
      copy = await make();
      await replaceDatabase(copy, options.fromBackup);
    } else {
      const conn = connect(target, 'admin');
      copy = await make(conn);
      await copyDatabase(conn, copy, { rows: true, code: true });
    }
    const before = await countTables(copy);
    const work = { conn: copy, target, migrations };
    const { rows } = await readRows(copy, target, migrations);
    const approved = planHash(target, selectPending(rows, target, options));
    await migrateAll(work, { ...options, approved });
    const after = await countTables(copy);
    const changes = Object.keys({ ...before, ...after })
      .filter((name) => !HISTORY_TABLES.includes(name) && before[name] !== after[name])
      .map((name) => `${name}: ${before[name] ?? 'new'} → ${after[name] ?? 'gone'}`);
    ui.success(
      'Trial passed',
      `plan ${approved}. Row counts: ${changes.join(', ') || 'unchanged'}`,
    );
  });
}

/** The last check before a merge: everything ran, nothing broke off and nothing differs. */
export async function dbVerify(options: { target?: string }): Promise<void> {
  ui.section('✅ Migration Verify', 'everything applied, and the structure is as it should be');
  const target = parseTarget(options.target);
  const migrations = loadChecked();
  if (isMissingProd(target)) {
    ui.success('No prod database yet', 'nothing to verify');
    return;
  }
  const conn = connect(target, 'user');
  const { history, rows } = await readRows(conn, target, migrations);
  if (!history) {
    throw await noHistory(conn);
  }
  report(`${target} is not ready`, [
    ...failedProblems(rows),
    ...changedProblems(rows),
    ...rows.filter((row) => row.state === 'pending').map((row) => `${row.file} has not run`),
  ]);
  report(`${target} differs from its migrations`, [
    ...(await driftOf(conn, history, migrations)),
    ...(await referenceProblems(conn, history, migrations)),
  ]);
  ui.success('Ready', `${rows.length} migrations on ${conn.database}`);
}

const SETTINGS =
  "SELECT SUBSTRING_INDEX(VERSION(), '.', 2), @@GLOBAL.sql_mode, @@character_set_database, @@collation_database";

function versionsIn(applied: Applied[] | null): string {
  return latest(applied ?? [])
    .map((row) => `${row.key}:${row.sha256}`)
    .join();
}

/** Structure against the migrations, or against another database. */
export async function dbDiff(options: { target?: string; with?: string }): Promise<void> {
  ui.section('🔍 Diff', options.with ? 'two databases' : 'a database and its migrations');
  const target = parseTarget(options.target);
  const migrations = loadChecked();
  const conn = connect(target, 'user');
  const { history } = await readRows(conn, target, migrations);
  if (options.with === undefined) {
    if (!history) {
      throw await noHistory(conn);
    }
    report(`${target} differs from its migrations`, [
      ...(await driftOf(conn, history, migrations)),
      ...(await referenceProblems(conn, history, migrations)),
    ]);
    ui.success('No difference', `${conn.database} is what its migrations make`);
    return;
  }
  const otherTarget = parseTarget(options.with, '--with');
  const other = connect(otherTarget, 'user');
  if (versionsIn(history) !== versionsIn(await readHistory(other))) {
    ui.warning(
      'Not the same versions',
      'Differences can come from migrations that one of them lacks',
    );
  }
  const [mine, theirs] = await Promise.all([mysqlRows(conn, SETTINGS), mysqlRows(other, SETTINGS)]);
  const names = ['MySQL version', 'sql_mode', 'character set', 'collation'];
  report(`${target} and ${otherTarget} differ`, [
    ...names
      .filter((_, i) => mine[0]?.[i] !== theirs[0]?.[i])
      .map((name) => {
        const at = names.indexOf(name);
        return `${name}: ${target} has ${mine[0]?.[at]}, ${otherTarget} has ${theirs[0]?.[at]}`;
      }),
    ...structureDifferences(await readStructure(conn), await readStructure(other)),
  ]);
  ui.success('No difference', `${target} and ${otherTarget} have the same structure`);
}

/** Empties local and builds it again from the files. */
export async function dbReset(): Promise<void> {
  ui.section('♻️ Reset', 'local, from the files');
  const conn = connect('local', 'admin');
  const migrations = loadChecked();
  await confirmWrite('local', conn, 'This empties');
  await withMigrateLock(conn, async () => {
    await dropAllObjects(conn);
    await migrateAll({ conn, target: 'local', migrations }, {});
  });
}

/** Runs a command with the project's database variables set to `conn`. */
async function runWith(conn: Connection, command: string): Promise<void> {
  const db = readConfig()?.database;
  const url = `mysql://${encodeURIComponent(conn.username)}:${encodeURIComponent(conn.password)}@${conn.host}:${conn.port}/${conn.database}`;
  const names = [db?.dbUrlEnvName, db?.dbAdminUrlEnvName].filter((name) => name !== undefined);
  const env = { ...process.env, ...Object.fromEntries(names.map((name) => [name, url])) };
  const code = await new Promise<number | null>((done, reject) => {
    const child = spawn(command, { env, shell: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', done);
  });
  if (code !== 0) {
    throw new Error(`"${command}" failed (exit ${code})`);
  }
}

/** A clean build for checks: the final structure, in the order prod runs it, and a command on it. */
export async function dbBuild(options: { target?: string; run?: string }): Promise<void> {
  ui.section('🏗️ Clean Build', 'every migration in an empty throwaway database');
  const migrations = loadChecked();
  await withScratch(async (make) => {
    const conn = await make();
    await buildFrom(conn, migrations, sideOf(parseTarget(options.target ?? 'prod')));
    ui.success('Built', `${migrations.length} migrations`);
    if (options.run) {
      await runWith(conn, options.run);
    }
  });
}

type Mask = Record<string, Record<string, string>>;

function isMask(value: unknown): value is Mask {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every(
      (columns: unknown) =>
        typeof columns === 'object' &&
        columns !== null &&
        Object.values(columns).every((sql) => typeof sql === 'string'),
    )
  );
}

/** mask.json: `{ "table": { "column": "SQL expression" } }`, e.g. `"CONCAT('user', id, '@example.test')"`. */
async function applyMask(conn: Connection): Promise<void> {
  const file = readConfig()?.database?.maskFile ?? join(databaseDir(), 'mask.json');
  if (!existsSync(file)) {
    ui.warning(`No ${file}`, 'Personal data was copied unmasked; list the columns to mask there');
    return;
  }
  const mask: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isMask(mask)) {
    throw new Error(`${file} must look like { "table": { "column": "SQL expression" } }`);
  }
  const updates = Object.entries(mask).map(([table, columns]) => {
    const sets = Object.entries(columns).map(([column, sql]) => `${quoteName(column)} = ${sql}`);
    return `UPDATE ${quoteName(table)} SET ${sets.join(', ')}`;
  });
  await mysqlRows(conn, updates.join(';\n'));
  ui.success('Masked', `${updates.length} tables, from ${file}`);
}

async function emptyTables(conn: Connection): Promise<void> {
  const tables = await mysqlRows(
    conn,
    `SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> '${TABLE}'`,
  );
  const deletes = tables.map(([name = '']) => `DELETE FROM ${quoteName(name)}`);
  await mysqlRows(conn, ['SET FOREIGN_KEY_CHECKS = 0', ...deletes].join(';\n'));
}

async function copyRows(from: Connection, to: Connection): Promise<void> {
  const dumpArgs = [
    ...clientArgs(from),
    '--no-create-info',
    '--skip-triggers',
    '--single-transaction',
    '--hex-blob',
    '--no-tablespaces',
    '--set-gtid-purged=OFF',
    // The history comes along, and an older one has fewer columns.
    '--complete-insert',
    from.database,
  ];
  const spinner = ui.createSpinner(`Copying rows from ${from.database}...`);
  spinner.start();
  try {
    await runChild('mysql', [...clientArgs(to), to.database], clientEnv(to), (load) =>
      runChild('mysqldump', dumpArgs, clientEnv(from), (dump) => pipeline(dump.stdout, load.stdin)),
    );
  } finally {
    spinner.stop();
  }
}

/** Asks the servers: an exported env var or a host alias can make both targets one database. */
async function refuseSameDatabase(from: Connection, to: Connection): Promise<void> {
  const identity = 'SELECT @@server_uuid, DATABASE()';
  const [source, destination] = await Promise.all([
    mysqlRows(from, identity),
    mysqlRows(to, identity),
  ]);
  if (source.join() === destination.join()) {
    throw new Error(`uat and local are the same database (${to.database}); clone would wipe it`);
  }
}

export async function dbClone(source: string): Promise<void> {
  ui.section('🧬 Clone', `${source} data into local, schema built from the files`);
  if (source !== 'uat') {
    throw new Error('dk db clone copies uat only');
  }
  const from = connect('uat', 'user');
  const to = connect('local', 'admin');
  await confirmWrite('local', to, 'This replaces');
  await refuseSameDatabase(from, to);
  const migrations = loadChecked();
  const history = await readHistory(from);
  if (!history) {
    throw new Error(`uat has no ${TABLE}: baseline it first`);
  }
  report(
    'uat has a failed migration',
    failedProblems((await readRows(from, 'uat', migrations)).rows),
  );
  await withMigrateLock(to, async () => {
    await dropAllObjects(to);
    try {
      // What uat really ran, not the files here: drafts may have changed since.
      if (!(await replay(to, history, migrations))) {
        throw new Error('An old version of a draft on uat is in neither its history nor git');
      }
      await prepareHistoryTable(to);
      await emptyTables(to);
      // The rows name their table, so for an older uat it has the old name while they load.
      if (await hasOldName(from)) {
        await mysqlRows(to, `RENAME TABLE ${TABLE} TO ${OLD_TABLE}`);
      }
      await copyRows(from, to);
      await prepareHistoryTable(to);
      await applyMask(to);
    } catch (error) {
      // Rows may be here unmasked: leave nothing behind.
      await dropAllObjects(to);
      throw error;
    }
  });
  const { rows } = await readRows(to, 'local', migrations);
  printRows(rows);
  ui.success('Cloned', `${to.database} has uat's data. Run dk db migrate for your own changes`);
}
