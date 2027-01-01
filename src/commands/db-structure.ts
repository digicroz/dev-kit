import {
  clientArgs,
  clientEnv,
  mysqlRows,
  quoteName,
  runChild,
  type Connection,
} from './db-client.js';

/** The history table is dk's own and differs between databases on purpose. */
export const TABLE = '_dc_schema_migrations';
/** Its name before dk 1.3.0. `migrate` renames it; everything that only reads accepts both. */
export const OLD_TABLE = '_schema_migrations';
export const HISTORY_TABLES: readonly string[] = [TABLE, OLD_TABLE];
const HISTORY_NAMES = `('${HISTORY_TABLES.join("', '")}')`;

type Table = {
  /** By column name, in order. */
  columns: Map<string, string>;
  /** PRIMARY KEY, indexes, foreign keys and checks, by their name. */
  keys: Map<string, string>;
  options: string;
  create: string;
};
export type Structure = {
  tables: Map<string, Table>;
  /** Views, triggers, routines and events, by kind and name. */
  code: Map<string, string>;
  /** False when the user may not see triggers and routines, so `code` can't be compared. */
  seesCode: boolean;
};

const CREATE = /^CREATE TABLE `((?:[^`]|``)+)` \(\n([\s\S]*?)\n\) ([^\n]*);$/gm;
const COLUMN = /^`((?:[^`]|``)+)` /;
const KEY = /^(?:UNIQUE |FULLTEXT |SPATIAL )?KEY `((?:[^`]|``)+)`/;
const CONSTRAINT = /^CONSTRAINT `((?:[^`]|``)+)` (FOREIGN KEY|CHECK)/;

function keyName(line: string): string {
  const constraint = CONSTRAINT.exec(line);
  if (constraint) {
    return `${constraint[2]} ${constraint[1]}`;
  }
  return line.startsWith('PRIMARY KEY') ? 'PRIMARY KEY' : `KEY ${KEY.exec(line)?.[1] ?? line}`;
}

export function parseTables(dump: string): Map<string, Table> {
  const tables = new Map<string, Table>();
  for (const [, name = '', body = '', rawOptions = ''] of dump
    .replaceAll('\r\n', '\n')
    .matchAll(CREATE)) {
    if (HISTORY_TABLES.includes(name)) {
      continue;
    }
    const options = rawOptions.replace(/ AUTO_INCREMENT=\d+/, '');
    const table: Table = {
      columns: new Map(),
      keys: new Map(),
      options,
      create: `CREATE TABLE ${quoteName(name)} (\n${body}\n) ${options}`,
    };
    for (const line of body.split('\n').map((text) => text.trim().replace(/,$/, ''))) {
      const column = COLUMN.exec(line)?.[1];
      if (column === undefined) {
        table.keys.set(keyName(line), line);
      } else {
        table.columns.set(column, line);
      }
    }
    tables.set(name, table);
  }
  return tables;
}

const CODE_SQL = `
  SELECT CONCAT('view ', table_name), REPLACE(view_definition, CONCAT('\`', DATABASE(), '\`.'), '')
    FROM information_schema.views WHERE table_schema = DATABASE()
  UNION ALL SELECT CONCAT('trigger ', trigger_name),
      CONCAT_WS(' ', action_timing, event_manipulation, 'ON', event_object_table, action_statement)
    FROM information_schema.triggers WHERE trigger_schema = DATABASE()
  UNION ALL SELECT CONCAT(LOWER(routine_type), ' ', routine_name),
      CONCAT_WS(' ', dtd_identifier, security_type, routine_definition)
    FROM information_schema.routines WHERE routine_schema = DATABASE()
  UNION ALL SELECT CONCAT('event ', event_name),
      CONCAT_WS(' ', execute_at, interval_value, interval_field, status, event_definition)
    FROM information_schema.events WHERE event_schema = DATABASE()`;

export async function readStructure(conn: Connection): Promise<Structure> {
  const args = [
    ...clientArgs(conn),
    '--no-data',
    '--skip-comments',
    '--skip-triggers',
    '--single-transaction',
    '--no-tablespaces',
    '--set-gtid-purged=OFF',
    conn.database,
  ];
  const [dump, code, seen] = await Promise.all([
    runChild('mysqldump', args, clientEnv(conn)),
    mysqlRows(conn, CODE_SQL),
    // The history table always has two triggers; a user that sees none has no TRIGGER right.
    mysqlRows(
      conn,
      `SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ${HISTORY_NAMES}),
        (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = DATABASE() AND event_object_table IN ${HISTORY_NAMES})`,
    ),
  ]);
  return {
    tables: parseTables(dump),
    code: new Map(
      code
        .filter(
          ([name = '']) => !HISTORY_TABLES.some((table) => name.startsWith(`trigger ${table}_no_`)),
        )
        .map(([name = '', body = '']) => [name, body]),
    ),
    seesCode: seen[0]?.[0] === '0' || seen[0]?.[1] !== '0',
  };
}

function mapDifferences(what: string, wanted: Map<string, string>, found: Map<string, string>) {
  const names = [...new Set([...wanted.keys(), ...found.keys()])];
  return names.flatMap((name) => {
    const want = wanted.get(name);
    const have = found.get(name);
    if (want === have) {
      return [];
    }
    if (want === undefined || have === undefined) {
      return [`${what}${name}: ${have === undefined ? 'missing' : 'not in the migrations'}`];
    }
    return [`${what}${name}: expected ${want}, found ${have}`];
  });
}

/** What `found` has differently from `wanted`, one line each. */
export function structureDifferences(wanted: Structure, found: Structure): string[] {
  const names = [...new Set([...wanted.tables.keys(), ...found.tables.keys()])];
  const tables = names.flatMap((name) => {
    const want = wanted.tables.get(name);
    const have = found.tables.get(name);
    if (!want || !have) {
      return [`table ${name}: ${have ? 'not in the migrations' : 'missing'}`];
    }
    const order =
      [...want.columns.keys()].join() !== [...have.columns.keys()].join() &&
      want.columns.size === have.columns.size;
    return [
      ...mapDifferences(`${name}.`, want.columns, have.columns),
      ...mapDifferences(`${name} `, want.keys, have.keys),
      ...(order ? [`${name}: the columns are in another order`] : []),
      ...(want.options === have.options
        ? []
        : [`${name}: expected ${want.options}, found ${have.options}`]),
    ];
  });
  return wanted.seesCode && found.seesCode
    ? [...tables, ...mapDifferences('', wanted.code, found.code)]
    : tables;
}

function missingFrom<T>(from: Map<string, T>, other: Map<string, T>): string[] {
  return [...from.keys()].filter((name) => !other.has(name));
}

/** Column changes, keeping the order of the new version. */
function columnClauses(from: Table, to: Table): string[] {
  const order = [...from.columns.keys()].filter((name) => to.columns.has(name));
  const clauses = missingFrom(from.columns, to.columns).map(
    (name) => `DROP COLUMN ${quoteName(name)}`,
  );
  let previous = '';
  for (const [index, [name, definition]] of [...to.columns].entries()) {
    const place = previous === '' ? 'FIRST' : `AFTER ${quoteName(previous)}`;
    const isNew = !from.columns.has(name);
    if (isNew || order[index] !== name || from.columns.get(name) !== definition) {
      clauses.push(`${isNew ? 'ADD' : 'MODIFY'} COLUMN ${definition} ${place}`);
    }
    if (order[index] !== name) {
      const old = order.indexOf(name);
      if (old !== -1) {
        order.splice(old, 1);
      }
      order.splice(index, 0, name);
    }
    previous = name;
  }
  return clauses;
}

function dropKey(name: string): string {
  if (name === 'PRIMARY KEY') {
    return 'DROP PRIMARY KEY';
  }
  const [, kind = '', key = ''] = /^(FOREIGN KEY|CHECK|KEY) (.*)$/s.exec(name) ?? [];
  return `DROP ${kind === 'KEY' ? 'INDEX' : kind} \`${key}\``;
}

export class NeedsHandwrittenSql extends Error {}

function refuseGuess(from: Map<string, unknown>, to: Map<string, unknown>, where: string): void {
  const gone = missingFrom(from, to);
  const added = missingFrom(to, from);
  if (gone.length > 0 && added.length > 0) {
    throw new NeedsHandwrittenSql(
      `${where}: ${gone.join(', ')} went and ${added.join(', ')} came. That can be a rename`,
    );
  }
}

function isForeign([key]: [string, string]): boolean {
  return key.startsWith('FOREIGN KEY');
}

/**
 * SQL that turns one structure into the other. It is always tried on a copy and compared before it
 * runs anywhere, so a case this misses stops there. A possible rename is never guessed.
 */
export function catchUpSql(from: Structure, to: Structure): string {
  const code = mapDifferences('', to.code, from.code);
  if (code.length > 0) {
    throw new NeedsHandwrittenSql(`A view, trigger, routine or event changed: ${code.join('; ')}`);
  }
  refuseGuess(from.tables, to.tables, 'Tables');
  const first: string[] = [];
  const middle: string[] = [];
  const last: string[] = [];
  for (const [name, next] of to.tables) {
    const old = from.tables.get(name);
    if (!old) {
      middle.push(next.create);
      continue;
    }
    if (old.options !== next.options) {
      throw new NeedsHandwrittenSql(`${name}: its engine, character set or comment changed`);
    }
    refuseGuess(old.columns, next.columns, name);
    const alter = `ALTER TABLE ${quoteName(name)}`;
    const dropped = [...old.keys].filter(([key, line]) => next.keys.get(key) !== line);
    const added = [...next.keys].filter(([key, line]) => old.keys.get(key) !== line);
    first.push(...dropped.filter(isForeign).map(([key]) => `${alter} ${dropKey(key)}`));
    last.push(...added.filter(isForeign).map(([, line]) => `${alter} ADD ${line}`));
    const clauses = [
      ...dropped.filter((key) => !isForeign(key)).map(([key]) => dropKey(key)),
      ...columnClauses(old, next),
      ...added.filter((key) => !isForeign(key)).map(([, line]) => `ADD ${line}`),
    ];
    if (clauses.length > 0) {
      middle.push(`${alter}\n  ${clauses.join(',\n  ')}`);
    }
  }
  const gone = missingFrom(from.tables, to.tables).map((name) => `DROP TABLE ${quoteName(name)}`);
  const statements = [...first, ...gone, ...middle, ...last];
  return statements.length === 0
    ? ''
    : `${['SET FOREIGN_KEY_CHECKS = 0', ...statements, 'SET FOREIGN_KEY_CHECKS = 1'].join(';\n')};\n`;
}
