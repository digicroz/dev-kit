import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readConfig } from '../utils/config.js';
import { ui } from '../utils/ui-helpers.js';
import {
  confirmWrite,
  connect,
  mysqlRows,
  parseTarget,
  quoteName,
  runSql,
  sqlString,
  type Connection,
} from './db-client.js';
import { buildFrom, replay } from './db-drafts.js';
import { contentProblems, databaseDir, loadChecked, report, type Migration } from './db-files.js';
import type { Applied } from './db-migrations.js';
import { withScratch } from './db-scratch.js';

/** How the rows an app can't run without are compared, by table. */
type Reference = Record<string, { key: string[]; mode: 'exact' | 'keys-only'; ignore?: string[] }>;
const NEVER_COMPARED = ['id', 'created_at', 'updated_at'];

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

function isReference(value: unknown): value is Reference {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((table: unknown) => {
      if (typeof table !== 'object' || table === null) {
        return false;
      }
      const { key, mode, ignore } = table as Partial<Record<'key' | 'mode' | 'ignore', unknown>>;
      return (
        isNames(key) &&
        key.length > 0 &&
        (mode === 'exact' || mode === 'keys-only') &&
        (ignore === undefined || isNames(ignore))
      );
    })
  );
}

function readReference(): Reference {
  const file =
    readConfig()?.database?.referenceDataFile ?? join(databaseDir(), 'reference-data.json');
  if (!existsSync(file)) {
    return {};
  }
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!isReference(value)) {
    throw new Error(
      `${file} must look like { "roles": { "key": ["code"], "mode": "exact" } }, with exact or keys-only`,
    );
  }
  return value;
}

async function rowsOf(conn: Connection, table: string, columns: string[]): Promise<Set<string>> {
  const pairs = columns.map((name) => `${sqlString(name)}, ${quoteName(name)}`).join(', ');
  const rows = await mysqlRows(conn, `SELECT JSON_OBJECT(${pairs}) FROM ${quoteName(table)}`);
  return new Set(rows.map(([row = '']) => row));
}

/** Required rows that the migrations make and a database lacks, or has differently. */
export async function referenceProblems(
  conn: Connection,
  history: readonly Applied[],
  migrations: readonly Migration[],
): Promise<string[]> {
  const reference = Object.entries(readReference());
  if (reference.length === 0) {
    return [];
  }
  return await withScratch(async (make) => {
    const expected = await make(conn);
    if (!(await replay(expected, history, migrations))) {
      return [];
    }
    const problems: string[] = [];
    for (const [table, { key, mode, ignore = [] }] of reference) {
      const columns = (
        await mysqlRows(
          expected,
          `SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ${sqlString(table)} ORDER BY ordinal_position`,
        )
      )
        .map(([name = '']) => name)
        .filter((name) => !NEVER_COMPARED.includes(name) && !ignore.includes(name));
      if (columns.length === 0) {
        continue;
      }
      const compared = mode === 'exact' ? columns : key;
      const want = await rowsOf(expected, table, compared);
      const have = await rowsOf(conn, table, compared);
      problems.push(
        ...[...want].filter((row) => !have.has(row)).map((row) => `${table} lacks ${row}`),
        ...(mode === 'exact'
          ? [...have].filter((row) => !want.has(row)).map((row) => `${table} also has ${row}`)
          : []),
      );
    }
    return problems;
  });
}

function seedFiles(side: string): { name: string; sql: string }[] {
  const dir = join(readConfig()?.database?.seedsDir ?? join(databaseDir(), 'seeds'), side);
  if (!existsSync(dir)) {
    return [];
  }
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .toSorted()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
  report(
    'Seed rules failed',
    files.flatMap(({ name, sql }) => contentProblems(sql).map((text) => `${name} ${text}`)),
  );
  return files;
}

async function checksums(conn: Connection): Promise<string> {
  const tables = await mysqlRows(
    conn,
    "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const names = tables.map(([name = '']) => quoteName(name)).join(', ');
  return (await mysqlRows(conn, `CHECKSUM TABLE ${names}`)).join('\n');
}

async function runSeeds(conn: Connection, side: string): Promise<number> {
  const files = seedFiles(side);
  for (const { sql } of files) {
    await runSql(conn, sql);
  }
  return files.length;
}

export async function dbSeed(options: { target?: string; check?: boolean }): Promise<void> {
  const target = parseTarget(options.target);
  ui.section('🌱 Seed', options.check ? 'a second run must change nothing' : target);
  if (target === 'prod') {
    throw new Error('Prod gets no seeds: rows it needs belong in a migration');
  }
  if (options.check) {
    await withScratch(async (make) => {
      for (const side of ['local', 'uat']) {
        const conn = await make();
        await buildFrom(conn, loadChecked(), 'uat');
        const count = await runSeeds(conn, side);
        const first = await checksums(conn);
        await runSeeds(conn, side);
        if (first !== (await checksums(conn))) {
          throw new Error(`The ${side} seeds change rows when they run a second time`);
        }
        ui.success('Seeds can run twice', `${side}: ${count} files`);
      }
    });
    return;
  }
  const conn = connect(target, 'admin');
  await confirmWrite(target, conn, 'This adds test rows to');
  ui.success('Seeded', `${await runSeeds(conn, target)} files on ${conn.database}`);
}
