import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { RowDataPacket } from 'mysql2/promise';

import { readConfig } from '../utils/config.js';
import { errorMessage } from '../utils/errors.js';
import { ui } from '../utils/ui-helpers.js';
import { createBackup, dropAllObjects } from './db-backup.js';
import {
  clientArgs,
  clientEnv,
  confirmWrite,
  connect,
  isLocalHost,
  mysqlRows,
  parseTarget,
  quoteName,
  runChild,
  runSql,
  type Connection,
} from './db-client.js';
import {
  compare,
  createMigrationsTable,
  driftProblems,
  insertRows,
  loadChecked,
  outOfOrder,
  readApplied,
  report,
  TABLE,
  type Migration,
} from './db-migrations.js';

const BASELINE_NAME = /^v(\d+)_baseline\.sql$/;
const CHECK_LINE = /^-- check: (.+)$/gm;

function databaseDir(): string {
  const dir = readConfig()?.database?.migrationsDir;
  if (!dir) {
    throw new Error('dk.config.json needs database.migrationsDir');
  }
  return dirname(dir);
}

/** The newest `vN_baseline.sql` that does not go past `upTo`. */
function newestBaseline(upTo: number): { version: number; path: string } | null {
  const dir = readConfig()?.database?.baselineDir ?? join(databaseDir(), 'baseline');
  if (!existsSync(dir)) {
    return null;
  }
  let best: { version: number; path: string } | null = null;
  for (const file of readdirSync(dir)) {
    const version = Number(BASELINE_NAME.exec(file)?.[1]);
    if (version <= upTo && version > (best?.version ?? 0)) {
      best = { version, path: join(dir, file) };
    }
  }
  return best;
}

/** `-- check:` lines run before their file; a row with anything but 0 stops the migration. */
export function checksIn(sql: string): string[] {
  return [...sql.matchAll(CHECK_LINE)].map((match) => (match[1] ?? '').trim());
}

async function applyOne(conn: Connection, migration: Migration): Promise<void> {
  for (const check of checksIn(migration.sql)) {
    const rows = await mysqlRows(conn, check);
    if (rows.some((row) => row.some((value) => value !== '0'))) {
      throw new Error(`${migration.file} was not run: its check found rows\n  ${check}`);
    }
  }
  ui.info('Applying', migration.file);
  try {
    await runSql(conn, migration.sql);
  } catch (error) {
    throw new Error(
      `${migration.file} failed; statements before the error may have run (MySQL cannot undo DDL). ` +
        `Fix it in a new migration, or restore the backup.\n  ${errorMessage(error)}`,
      { cause: error },
    );
  }
  try {
    await insertRows(conn, [migration], 'migrate');
  } catch (error) {
    throw new Error(
      `${migration.file} ran but was not recorded: run dk db record v${migration.version}\n  ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/** Builds an empty database: newest baseline, then each wanted file in order, all recorded. */
async function buildFresh(
  conn: Connection,
  migrations: Migration[],
  wanted: (version: number) => boolean,
): Promise<number> {
  const highest = Math.max(0, ...migrations.filter((m) => wanted(m.version)).map((m) => m.version));
  const baseline = newestBaseline(highest);
  if (baseline) {
    ui.info('Loading baseline', baseline.path);
    await runSql(conn, readFileSync(baseline.path, 'utf8'));
  }
  await createMigrationsTable(conn);
  const covered = migrations.filter((m) => m.version <= (baseline?.version ?? 0));
  if (covered.length > 0) {
    await insertRows(conn, covered, 'baseline');
  }
  const rest = migrations.filter((m) => m.version > (baseline?.version ?? 0) && wanted(m.version));
  for (const migration of rest) {
    await applyOne(conn, migration);
  }
  return covered.length + rest.length;
}

async function tableCount(conn: Connection): Promise<number> {
  const rows = await mysqlRows(
    conn,
    'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()',
  );
  return Number(rows[0]?.[0]);
}

/** A session holding GET_LOCK for the whole run, so two migrates on one database never overlap. */
async function withMigrateLock(conn: Connection, run: () => Promise<void>): Promise<void> {
  const mysql = await import('mysql2/promise');
  const session = await mysql.createConnection({
    host: conn.host,
    port: conn.port,
    user: conn.username,
    password: conn.password,
    database: conn.database,
    // Same as the mysql client's ssl-mode=REQUIRED: encrypted; the managed CA is not installed here.
    ...(isLocalHost(conn.host) ? {} : { ssl: { rejectUnauthorized: false } }),
  });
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

async function migratePending(
  conn: Connection,
  migrations: Migration[],
  options: { allowOutOfOrder: boolean; backup: () => Promise<unknown> },
): Promise<void> {
  const applied = await readApplied(conn);
  if (!applied) {
    if ((await tableCount(conn)) > 0) {
      throw new Error(`${conn.database} has tables but no ${TABLE}: run dk db baseline first`);
    }
    const count = await buildFresh(conn, migrations, () => true);
    ui.success('Built from the files', `${count} migrations recorded on ${conn.database}`);
    return;
  }
  const rows = compare(migrations, applied);
  report('Database and files disagree', driftProblems(rows));
  const late = outOfOrder(rows);
  if (late.length > 0 && !options.allowOutOfOrder) {
    report(
      'Pending files sit below an applied version (a hotfix went first); rerun with --allow-out-of-order',
      late.map((r) => r.file),
    );
  }
  for (const r of late) {
    ui.warning('Applying out of order', r.file);
  }
  const pending = new Set(rows.filter((r) => r.state === 'pending').map((r) => r.version));
  if (pending.size === 0) {
    ui.success('Nothing to apply', `${conn.database} has every migration`);
    return;
  }
  await options.backup();
  for (const migration of migrations.filter((m) => pending.has(m.version))) {
    await applyOne(conn, migration);
  }
  ui.success('Migrated', `${pending.size} applied on ${conn.database}`);
}

export async function dbMigrate(options: {
  target?: string;
  allowOutOfOrder?: boolean;
}): Promise<void> {
  ui.section('🚚 Migrate', 'apply pending migrations in order');
  const target = parseTarget(options.target);
  const conn = connect(target, 'admin');
  const { migrations, problems } = loadChecked();
  report('Fix the migration rules first', problems);
  await confirmWrite(target, conn, 'This applies pending migrations to');
  await withMigrateLock(conn, () =>
    migratePending(conn, migrations, {
      allowOutOfOrder: options.allowOutOfOrder === true,
      backup: async () => {
        if (target === 'prod') {
          await createBackup(conn, target);
        }
      },
    }),
  );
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
    `--ignore-table=${from.database}.${TABLE}`,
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
  const { migrations, problems } = loadChecked();
  report('Fix the migration rules first', problems);
  const applied = await readApplied(from);
  if (!applied) {
    throw new Error(`uat has no ${TABLE}: baseline it first`);
  }
  report('uat and the files disagree', driftProblems(compare(migrations, applied)));
  const versions = new Set(applied.map((a) => a.version));
  await withMigrateLock(to, async () => {
    await dropAllObjects(to);
    await buildFresh(to, migrations, (version) => versions.has(version));
    await emptyTables(to);
    try {
      await copyRows(from, to);
      await applyMask(to);
    } catch (error) {
      // Rows may be here unmasked: leave nothing behind.
      await dropAllObjects(to);
      throw error;
    }
  });
  ui.success('Cloned', `${to.database} now has uat's data at the same ${versions.size} versions`);
}
