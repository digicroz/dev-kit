import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { readConfig } from '../utils/config.js';
import { ui } from '../utils/ui-helpers.js';
import { parseDatabaseUrl } from './database.js';
import {
  clientArgs,
  clientEnv,
  mysqlRows,
  quoteName,
  runChild,
  splitLines,
  sqlString,
  toSqlText,
  type Connection,
} from './db-client.js';

/** Makes an empty database with the character set of `like`, or of the server. */
export type MakeDatabase = (like?: Connection) => Promise<Connection>;
let current: { server: Connection; ownsServer: boolean } | null = null;

async function waitForMysql(conn: Connection): Promise<void> {
  let cause: unknown;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      await mysqlRows(conn, 'SELECT 1');
      return;
    } catch (error) {
      cause = error;
      await sleep(1000);
    }
  }
  const reason = cause instanceof Error ? cause.message : String(cause);
  throw new Error(`Throwaway MySQL did not start within 2 minutes: ${reason}`, { cause });
}

async function withServer<T>(use: () => Promise<T>): Promise<T> {
  // CI has a MySQL service beside the job, and no Docker inside it.
  const url = process.env['DK_SCRATCH_URL'];
  if (url) {
    current = { server: { ...parseDatabaseUrl(url), database: 'mysql' }, ownsServer: false };
    return await use().finally(() => {
      current = null;
    });
  }
  const version = readConfig()?.database?.mysqlVersion ?? '8.4';
  const name = `dk-scratch-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  // MYSQL_ROOT_PASSWORD is passed by name, so the value never shows on a command line.
  const env = { ...process.env, MYSQL_ROOT_PASSWORD: password };
  const args = ['run', '-d', '--rm', '--name', name, '-e', 'MYSQL_ROOT_PASSWORD'];
  args.push('-p', '127.0.0.1::3306', `mysql:${version}`);
  args.push('--sql-require-primary-key=ON', '--log-bin-trust-function-creators=1');
  ui.info('Throwaway MySQL', `${name} (mysql:${version})`);
  await runChild('docker', args, env);
  try {
    const mapped = (await runChild('docker', ['port', name, '3306'], env)).trim().split('\n')[0];
    const port = Number(mapped?.split(':').pop());
    current = {
      server: { host: '127.0.0.1', port, username: 'root', password, database: 'mysql' },
      ownsServer: true,
    };
    await waitForMysql(current.server);
    return await use();
  } finally {
    current = null;
    // A failed cleanup must not hide the real result; `docker ps` shows a leftover container.
    await runChild('docker', ['rm', '-f', '-v', name], env).catch(() => '');
  }
}

/** Databases that exist only while `use` runs. A nested call uses the same server. */
export async function withScratch<T>(use: (make: MakeDatabase) => Promise<T>): Promise<T> {
  if (current === null) {
    return await withServer(() => withScratch(use));
  }
  const { server, ownsServer } = current;
  const made: string[] = [];
  try {
    return await use(async (like) => {
      const database = `dk_scratch_${randomBytes(4).toString('hex')}`;
      let suffix = '';
      if (like) {
        const [settings] = await mysqlRows(
          like,
          'SELECT @@character_set_database, @@collation_database, @@GLOBAL.sql_mode',
        );
        const [charset = '', collation = '', mode = ''] = settings ?? [];
        suffix = ` CHARACTER SET ${charset} COLLATE ${collation}`;
        // DigitalOcean runs in ANSI mode, where "text" is a name. The copy must read SQL the same way.
        if (ownsServer) {
          await mysqlRows(server, `SET GLOBAL sql_mode = ${sqlString(mode)}`);
        }
      }
      await mysqlRows(server, `CREATE DATABASE ${quoteName(database)}${suffix}`);
      made.push(database);
      return { ...server, database };
    });
  } finally {
    if (!ownsServer && made.length > 0) {
      const drops = made.map((name) => `DROP DATABASE IF EXISTS ${quoteName(name)}`);
      await mysqlRows(server, drops.join('; '));
    }
  }
}

/** `code` is triggers and routines, which a read-only user may not see. */
export async function copyDatabase(
  from: Connection,
  to: Connection,
  { rows, code }: { rows: boolean; code: boolean },
): Promise<void> {
  const args = [
    ...clientArgs(from),
    '--single-transaction',
    ...(code ? ['--routines', '--triggers'] : ['--skip-triggers']),
    ...(rows ? ['--hex-blob'] : ['--no-data']),
    '--no-tablespaces',
    '--set-gtid-purged=OFF',
    from.database,
  ];
  await runChild('mysql', [...clientArgs(to), to.database], clientEnv(to), (load) =>
    runChild('mysqldump', args, clientEnv(from), (dump) =>
      pipeline(dump.stdout, splitLines, toSqlText, load.stdin),
    ),
  );
}
