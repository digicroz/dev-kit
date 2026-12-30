import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readConfig } from '../utils/config.js';
import { errorMessage } from '../utils/errors.js';
import { runSql, type Connection } from './db-client.js';
import { databaseDir, dataStatements, endsOpen, type Migration, type Side } from './db-files.js';
import { oldSql, type Applied, type Row } from './db-migrations.js';
import { copyDatabase, withScratch } from './db-scratch.js';
import {
  catchUpSql,
  NeedsHandwrittenSql,
  readStructure,
  structureDifferences,
} from './db-structure.js';

const BASELINE_NAME = /^v(\d+)_baseline\.sql$/;

/** The newest `vN_baseline.sql` that does not go past `upTo`. */
export function newestBaseline(upTo: number): { version: number; path: string } | null {
  const dir = readConfig()?.database?.baselineDir ?? join(databaseDir(), 'baseline');
  if (!existsSync(dir)) {
    return null;
  }
  const found = readdirSync(dir)
    .map((file) => ({ version: Number(BASELINE_NAME.exec(file)?.[1]), path: join(dir, file) }))
    .filter(({ version }) => version <= upTo)
    .toSorted((a, b) => b.version - a.version);
  return found[0] ?? null;
}

type Named = { name: string; sql: string };

/** Runs all files with one mysql process, and still names the file that fails. */
export async function runNamed(conn: Connection, files: readonly Named[]): Promise<void> {
  const texts = files.map(({ sql }) => (endsOpen(sql) ? `${sql}\n;` : sql));
  try {
    await runSql(conn, texts.join('\n'));
  } catch (error) {
    const message = errorMessage(error);
    let left = Number(/ at line (\d+)/.exec(message)?.[1] ?? 0);
    const failed = files.find((_, index) => {
      left -= (texts[index] ?? '').split('\n').length;
      return left <= 0;
    });
    throw new Error(`${failed?.name ?? 'A file'} fails on an empty copy\n  ${message}`, {
      cause: error,
    });
  }
}

function baselineText(baseline: { path: string } | null): Named[] {
  return baseline ? [{ name: baseline.path, sql: readFileSync(baseline.path, 'utf8') }] : [];
}

/** Runs files into an empty database without recording them. */
export async function buildFrom(conn: Connection, files: readonly Migration[], side: Side) {
  const baseline = newestBaseline(Math.max(0, ...files.map((m) => m.version)));
  const own = files.filter(
    (m) => m.version > (baseline?.version ?? 0) && (m.only === null || m.only === side),
  );
  await runNamed(conn, [
    ...baselineText(baseline),
    ...own.map((m) => ({ name: m.file, sql: m.sql })),
  ]);
}

/** Rebuilds a database from its own history. False when an old version of a file can't be found. */
export async function replay(
  conn: Connection,
  history: readonly Applied[],
  migrations: readonly Migration[],
): Promise<boolean> {
  // `ranSql` is on one row of a catch-up, which can be that of a removed draft.
  const ran = history.filter(
    (row) => row.ranSql !== null || ['baseline', 'record', 'migrate'].includes(row.method),
  );
  const texts = ran.map((row) => row.ranSql ?? oldSql(row, migrations));
  if (texts.includes(null)) {
    return false;
  }
  const baseline = newestBaseline(Math.max(0, ...ran.map((row) => row.version)));
  const rest = ran.flatMap((row, index) =>
    row.ranSql !== null || row.version > (baseline?.version ?? 0)
      ? [{ name: row.file, sql: texts[index] ?? '' }]
      : [],
  );
  await runNamed(conn, [...baselineText(baseline), ...rest]);
  return true;
}

/** What a database has that its migrations do not explain, and the other way around. */
export async function driftOf(
  conn: Connection,
  history: readonly Applied[],
  migrations: readonly Migration[],
): Promise<string[]> {
  return await withScratch(async (make) => {
    const expected = await make(conn);
    if (!(await replay(expected, history, migrations))) {
      return [
        'An old version of a draft is in neither the history nor git, so it was not compared',
      ];
    }
    return structureDifferences(await readStructure(expected), await readStructure(conn));
  });
}

function refuseChangedData(rows: readonly Row[], migrations: readonly Migration[]): void {
  const before = rows.flatMap(({ name, applied }) => {
    const sql = applied && applied.method !== 'skip' ? oldSql(applied, migrations) : '';
    if (sql === null) {
      throw new NeedsHandwrittenSql(`The old version of ${name} is in neither the history nor git`);
    }
    return dataStatements(sql);
  });
  const after = rows.flatMap(({ migration }) => dataStatements(migration?.sql ?? ''));
  const changed = [
    ...before.filter((statement) => !after.includes(statement)),
    ...after.filter((statement) => !before.includes(statement)),
  ];
  if (changed.length > 0) {
    throw new NeedsHandwrittenSql(
      `Statements on rows changed: ${changed.join('; ').slice(0, 500)}`,
    );
  }
}

const HOW_TO_WRITE =
  'Write the SQL that takes the old version to the new one, and give it with --update-file';

/**
 * The SQL that takes a database from the drafts it ran to the drafts of this checkout. It was tried
 * on a copy of the structure, and gave the same as a clean build.
 */
export async function planCatchUp(
  conn: Connection,
  {
    rows,
    migrations,
    side,
    typed,
  }: {
    rows: readonly Row[];
    migrations: readonly Migration[];
    side: Side;
    typed: string | null;
  },
): Promise<string> {
  const changed = rows.filter((row) => row.state === 'edited' || row.state === 'unknown');
  const kept = rows.filter((row) => row.applied && row.state !== 'pending');
  return await withScratch(async (make) => {
    const [next, copy, now] = [await make(conn), await make(conn), await readStructure(conn)];
    await buildFrom(
      next,
      kept.flatMap(({ migration }) => migration ?? []),
      side,
    );
    const wanted = await readStructure(next);
    let sql = typed;
    try {
      if (sql === null) {
        refuseChangedData(changed, migrations);
        sql = catchUpSql(now, wanted);
      }
    } catch (error) {
      if (error instanceof NeedsHandwrittenSql) {
        throw new Error(`${error.message}.\n  ${HOW_TO_WRITE}`, { cause: error });
      }
      throw error;
    }
    await copyDatabase(conn, copy, { rows: false, code: now.seesCode });
    await runNamed(copy, [{ name: 'The catch-up SQL', sql }]);
    const result = await readStructure(copy);
    const differences = structureDifferences(wanted, { ...result, seesCode: now.seesCode });
    if (differences.length > 0) {
      throw new Error(
        `The catch-up SQL does not give the structure of the new drafts\n  ${differences.join('\n  ')}`,
      );
    }
    return sql;
  });
}
