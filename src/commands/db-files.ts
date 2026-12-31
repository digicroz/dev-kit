import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readConfig } from '../utils/config.js';
import { ui } from '../utils/ui-helpers.js';
import { git, gitTexts } from './db-client.js';

/** The databases a migration can be limited to. Local follows uat. */
export type Side = 'uat' | 'prod';
export type Migration = {
  /** Sorts v40, v40-patch-1, v40-patch-2, v41. */
  key: number;
  version: number;
  patch: number;
  file: string;
  sha256: string;
  sql: string;
  only: Side | null;
};

const FILE_NAME = /^v(\d+)(?:-patch-(\d+))?_[a-z0-9_]+\.sql$/;
const PATCHES = 1000;
const MAIN = 'origin/main';
const LOCK_HEADER =
  '# dk db lock: sha256 of each migration (LF line endings). Written by `dk db lock`; never edit by hand.';

export function keyOf(version: number, patch: number): number {
  return version * PATCHES + patch;
}

export function nameOf({ version, patch }: { version: number; patch: number }): string {
  return patch === 0 ? `v${version}` : `v${version}-patch-${patch}`;
}

/** Reads `v40`, `40` or `v40-patch-1`. */
export function parseVersion(text: string): { version: number; patch: number } {
  const match = /^v?(\d+)(?:-patch-(\d+))?$/.exec(text);
  if (!match) {
    throw new Error(`${text} is not a version such as v40 or v40-patch-1`);
  }
  return { version: Number(match[1]), patch: Number(match[2] ?? 0) };
}

/** Hash with LF endings, so a Windows checkout and CI agree on the same file. */
export function hashSql(text: string): string {
  return createHash('sha256')
    .update(text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n'))
    .digest('hex');
}

/** `-- target: uat` or `-- target: prod` as the first line. */
export function targetIn(sql: string): Side | null {
  const found = /^\uFEFF?-- target: (\S+)/.exec(sql)?.[1];
  if (found === undefined) {
    return null;
  }
  if (found !== 'uat' && found !== 'prod') {
    throw new Error(`-- target: ${found} must be uat or prod`);
  }
  return found;
}

export function toMigration(file: string, sql: string): Migration {
  const [, version, patch] = FILE_NAME.exec(file) ?? [];
  if (version === undefined || Number(patch ?? 0) >= PATCHES || patch === '0') {
    throw new Error(
      `Migration names must look like v8_add_coupons.sql or v8-patch-1_fix_index.sql: ${file}`,
    );
  }
  const numbers = { version: Number(version), patch: Number(patch ?? 0) };
  return {
    ...numbers,
    key: keyOf(numbers.version, numbers.patch),
    file,
    sha256: hashSql(sql),
    sql: sql.replace(/^\uFEFF/, ''),
    only: targetIn(sql),
  };
}

export function databaseDir(): string {
  return dirname(paths().dir);
}

export function paths(): { dir: string; lock: string } {
  const db = readConfig()?.database;
  const dir = db?.migrationsDir;
  if (!dir) {
    throw new Error('dk.config.json needs database.migrationsDir');
  }
  return { dir, lock: db.lockFile ?? join(dirname(dir), 'migrations.lock') };
}

export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => toMigration(file, readFileSync(join(dir, file), 'utf8')))
    .toSorted((a, b) => a.key - b.key);
}

/** `file hash` lines. */
export function parseLock(text: string): Map<string, string> {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.split(/\s+/));
  return new Map(entries.map(([file = '', sha = '']) => [file, sha]));
}

function hasRef(ref: string): boolean {
  return git(['rev-parse', '--verify', '--quiet', ref]).trim() !== '';
}

/** The hashes of the migrations of a branch. */
function hashesOn(ref: string, dir: string): Map<string, string> {
  if (!hasRef(ref)) {
    return new Map();
  }
  // `./` makes git read the path from here, also in a repository with several projects.
  const path = `./${dir.replaceAll('\\', '/')}`;
  const files = git(['ls-tree', '--name-only', `${ref}:${path}`])
    .split('\n')
    .filter((file) => FILE_NAME.test(file));
  const texts = gitTexts(files.map((file) => `${ref}:${path}/${file}`));
  return new Map(files.map((file, index) => [file, hashSql(texts[index] ?? '')]));
}

/** Whether the config of a branch says `noProd`. */
function saysNoProd(ref: string): boolean {
  const text = hasRef(ref) ? git(['show', `${ref}:./dk.config.json`]) : '';
  if (text === '') {
    return false;
  }
  const config: { database?: { noProd?: boolean } } | null = JSON.parse(text);
  return config?.database?.noProd === true;
}

/**
 * Files whose prod run has started. `DK_FROZEN_FILE` is the list of infra-service; the prod branch
 * holds only what was applied, unless it was merged while there was no prod database; `frozenUpTo`
 * is for a project that has no prod branch yet.
 */
function frozenHashes(dir: string, onMain: Map<string, string>): Map<string, string> {
  const db = readConfig()?.database;
  const listed = process.env['DK_FROZEN_FILE'];
  const upTo = db?.frozenUpTo;
  if (db?.noProd && upTo !== undefined) {
    throw new Error(
      'dk.config.json has both noProd and frozenUpTo: nothing is frozen without a prod',
    );
  }
  const prodBranch = `origin/${db?.prodBranch ?? 'stable'}`;
  return new Map([
    ...[...onMain].filter(([file]) => upTo !== undefined && toMigration(file, '').version <= upTo),
    ...(saysNoProd(prodBranch) ? [] : hashesOn(prodBranch, dir)),
    ...(listed ? parseLock(readFileSync(listed, 'utf8')) : []),
  ]);
}

const NOISE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|--(?=\s)[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g;

/** The statements of a file on one line each, without comments and with every string emptied. */
export function statementsIn(sql: string): string[] {
  return sql
    .replaceAll(NOISE, (text) => (text.startsWith("'") || text.startsWith('"') ? "''" : ' '))
    .split(';')
    .map((statement) => statement.replaceAll(/\s+/g, ' ').trim())
    .filter((statement) => statement !== '');
}

/** Whether the last statement lacks its semicolon, so that another file can't follow. */
export function endsOpen(sql: string): boolean {
  const text = sql.replaceAll(NOISE, (part) => (/^['"]/.test(part) ? "''" : ' ')).trim();
  return text !== '' && !text.endsWith(';');
}

/** Statements that lose data or break running code: DROP, RENAME, TRUNCATE, ALTER to NOT NULL without a default. */
export function destructiveStatements(sql: string): string[] {
  return statementsIn(sql).filter((statement) => {
    const upper = statement.toUpperCase();
    const notNullWithoutDefault =
      upper.startsWith('ALTER TABLE') && /\bNOT NULL\b/.test(upper) && !/\bDEFAULT\b/.test(upper);
    return /\b(DROP|RENAME|TRUNCATE)\b/.test(upper) || notNullWithoutDefault;
  });
}

const DATA = /^(INSERT|UPDATE|DELETE|REPLACE|SET|SELECT|WITH)\b/i;
const NAME = '((?:`[^`]+`|[\\w$]+))';
const CREATED = new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?${NAME}`, 'i');
const CHANGED = new RegExp(
  `^(?:ALTER TABLE ${NAME}|CREATE (?:UNIQUE )?INDEX \\S+ ON ${NAME})`,
  'i',
);

export function dataStatements(sql: string): string[] {
  // With the strings: a changed value is a changed statement.
  return sql
    .replaceAll(NOISE, (text) => (/^['"]/.test(text) ? text : ' '))
    .split(/;(?=\s|$)/)
    .map((statement) => statement.replaceAll(/\s+/g, ' ').trim())
    .filter((statement) => /^(INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(statement));
}

function tableIn(match: RegExpExecArray | null): string | undefined {
  return (match?.[1] ?? match?.[2])?.replaceAll('`', '').toLowerCase();
}

/** What is wrong with the text of one draft. `newTables` are made by drafts, so they are empty. */
export function contentProblems(sql: string, newTables: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = [];
  const statements = statementsIn(sql);
  if (destructiveStatements(sql).length > 0 && !/^-- destructive: \S/m.test(sql)) {
    problems.push('has a destructive statement: add a line "-- destructive: <reason>"');
  }
  if (targetIn(sql) !== null && statements.some((statement) => !DATA.test(statement))) {
    problems.push('is for one database only, so it may change rows but not the structure');
  }
  for (const statement of statements) {
    if (/^INSERT IGNORE\b/i.test(statement)) {
      problems.push('uses INSERT IGNORE, which hides mistakes: use a "-- check:" line');
    } else if (/^(INSERT|REPLACE)( INTO)? \S+ (VALUES|SELECT)\b/i.test(statement)) {
      problems.push('has an INSERT that does not name its columns');
    }
    if (/^(UPDATE|DELETE)\b/i.test(statement) && !/\bWHERE\b/i.test(statement)) {
      problems.push('has an UPDATE or DELETE without WHERE');
    }
    const table = tableIn(CHANGED.exec(statement));
    if (
      table !== undefined &&
      !newTables.has(table) &&
      !/\bALGORITHM\s*=?\s*(INSTANT|INPLACE)\b/i.test(statement) &&
      !/^-- locks: \S/m.test(sql)
    ) {
      problems.push(
        `changes ${table} without ALGORITHM=INSTANT or INPLACE: name one, or add "-- locks: <reason>"`,
      );
    }
  }
  if (/\$(2[aby]|argon2\w*)\$/.test(sql)) {
    problems.push('holds a password hash: make that account with a script');
  }
  return [...new Set(problems)];
}

export function tablesMadeBy(migrations: readonly Migration[]): Set<string> {
  const names = migrations.flatMap((m) =>
    statementsIn(m.sql).map((statement) => tableIn(CREATED.exec(statement))),
  );
  return new Set(names.filter((name) => name !== undefined));
}

type Known = {
  lock: Map<string, string>;
  frozen: Map<string, string>;
  onMain: Map<string, string>;
};

export function ruleProblems(migrations: Migration[], { lock, frozen, onMain }: Known): string[] {
  const problems: string[] = [];
  const names = migrations.map(nameOf);
  problems.push(
    ...[...new Set(names.filter((name, i) => names.indexOf(name) !== i))].map(
      (name) => `${name} is used by more than one file`,
    ),
  );
  const drafts = migrations.filter((m) => !frozen.has(m.file));
  const newTables = tablesMadeBy(drafts);
  for (const m of migrations) {
    const locked = lock.get(m.file);
    if (locked === undefined) {
      problems.push(`${m.file} is not in the lock: run dk db lock`);
    } else if (locked !== m.sha256) {
      problems.push(`${m.file} differs from its lock hash: run dk db lock`);
    }
    if (frozen.has(m.file) && frozen.get(m.file) !== m.sha256) {
      problems.push(`${m.file} has run on prod and is frozen: put the fix in a new migration`);
    }
  }
  // Files that main has unchanged were checked by the pull request that brought them.
  for (const m of drafts.filter((draft) => onMain.get(draft.file) !== draft.sha256)) {
    problems.push(...contentProblems(m.sql, newTables).map((problem) => `${m.file} ${problem}`));
  }
  if (frozen.size > 0) {
    const lastFrozen = Math.max(...[...frozen.keys()].map((file) => toMigration(file, '').version));
    problems.push(
      ...drafts
        .filter((m) => m.version < lastFrozen || (m.patch > 0 && m.version !== lastFrozen))
        .map((m) =>
          m.patch > 0
            ? `${m.file} must patch v${lastFrozen}, the last version on prod`
            : `${m.file} is below v${lastFrozen}, which has run on prod: give it a higher number`,
        ),
    );
  }
  const files = new Set(migrations.map((m) => m.file));
  problems.push(
    ...[...lock.keys()]
      .filter((file) => !files.has(file))
      .map((file) => `${file} is in the lock but missing: run dk db lock`),
    ...[...frozen.keys()]
      .filter((file) => !files.has(file))
      .map((file) => `${file} has run on prod and was deleted`),
  );
  return problems;
}

export function report(title: string, problems: string[]): void {
  if (problems.length > 0) {
    throw new Error(`${title}\n  ${problems.join('\n  ')}`);
  }
}

function load() {
  const { dir, lock } = paths();
  const onMain = hashesOn(MAIN, dir);
  if (!hasRef(MAIN)) {
    ui.warning(`${MAIN} not found`, 'Every file is checked as if it were new: run git fetch');
  }
  return {
    dir,
    lock,
    migrations: readMigrations(dir),
    known: {
      lock: parseLock(existsSync(lock) ? readFileSync(lock, 'utf8') : ''),
      frozen: frozenHashes(dir, onMain),
      onMain,
    },
  };
}

/** The migrations of this checkout. Throws when one breaks a rule. */
export function loadChecked(): Migration[] {
  const { migrations, known } = load();
  report('Migration rules failed', ruleProblems(migrations, known));
  return migrations;
}

export function dbLock(): void {
  ui.section('🔒 Migration Lock', 'hash every migration file');
  const { lock, migrations, known } = load();
  report(
    'Frozen files changed: undo the edit and put the fix in a new migration',
    migrations
      .filter((m) => known.frozen.has(m.file) && known.frozen.get(m.file) !== m.sha256)
      .map((m) => m.file),
  );
  const text = [LOCK_HEADER, ...migrations.map((m) => `${m.file} ${m.sha256}`), ''].join('\n');
  writeFileSync(lock, text);
  ui.success('Lock written', `${lock}: ${migrations.length} migrations`);
}

export function dbNew(name: string, options: { patch?: boolean }): void {
  ui.section('🆕 New Migration', name);
  const { dir, migrations, known } = load();
  const all = [
    ...migrations,
    ...[...known.onMain.keys(), ...known.frozen.keys()].map((file) => toMigration(file, '')),
  ];
  let next = { version: Math.max(0, ...all.map((m) => m.version)) + 1, patch: 0 };
  if (options.patch) {
    const version = Math.max(...[...known.frozen.keys()].map((f) => toMigration(f, '').version));
    if (!Number.isFinite(version)) {
      throw new Error('Nothing has run on prod yet, so there is nothing to patch');
    }
    const patches = all.filter((m) => m.version === version).map((m) => m.patch);
    next = { version, patch: Math.max(0, ...patches) + 1 };
  }
  const file = `${nameOf(next)}_${name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '_')}.sql`;
  toMigration(file, '');
  writeFileSync(join(dir, file), '-- Why this change is needed.\n', { flag: 'wx' });
  ui.success('Created', `${join(dir, file)}. Write it, then run dk db lock and dk db migrate`);
}
