// Run: npm run build && npx tsx src/commands/db-flow.check.ts   (needs Docker or DK_SCRATCH_URL)
// Takes migrations from local to uat to prod with the built CLI, in a throwaway git repository.
import assert from 'node:assert';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { mysqlRows, runSql, type Connection } from './db-client.js';
import { withScratch, type MakeDatabase } from './db-scratch.js';

const cli = resolve('dist/cli.js');
const started = Date.now();
const urlOf = (c: Connection) =>
  `mysql://${c.username}:${c.password}@${c.host}:${c.port}/${c.database}`;

async function column(conn: Connection, name: string): Promise<string | undefined> {
  const rows = await mysqlRows(
    conn,
    `SELECT column_type FROM information_schema.columns WHERE table_schema = DATABASE() AND column_name = '${name}'`,
  );
  return rows[0]?.[0];
}

/** A git repository with its own local, uat and prod databases. */
async function makeProject(make: MakeDatabase) {
  const root = mkdtempSync(join(tmpdir(), 'dk-flow-'));
  const backups = mkdtempSync(join(tmpdir(), 'dk-flow-backup-'));
  const dir = join(root, 'database', 'migrations');
  const git = (...args: string[]) => {
    const done = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
  };
  const write = (file: string, sql: string) => {
    writeFileSync(join(dir, file), sql);
  };
  const [local, uat, prod, spare] = [await make(), await make(), await make(), await make()];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DK_SCRATCH_URL: urlOf(spare),
    DK_ALLOW_UAT: '1',
    DK_ALLOW_PROD: '1',
    DK_BACKUP_DIR: backups,
  };
  const dk = async (args: string) =>
    await new Promise<{ ok: boolean; text: string }>((done) => {
      const child = execFile(
        process.execPath,
        [cli, 'db', ...args.split(' ')],
        { cwd: root, env },
        (error, stdout, stderr) => {
          done({ ok: error === null, text: stdout + stderr });
        },
      );
      child.stdin?.end();
    });
  const passes = async (args: string) => {
    const { ok, text } = await dk(args);
    assert.ok(ok, `dk db ${args} failed:\n${text}`);
    return text;
  };
  const fails = async (args: string, why: RegExp) => {
    const { ok, text } = await dk(args);
    assert.ok(!ok, `dk db ${args} passed:\n${text}`);
    assert.match(text, why);
  };
  const plan = async (args = '') => {
    const text = await passes(`migrate --target prod --dry-run${args}`);
    return /\b([0-9a-f]{16}):/.exec(text)?.[1] ?? '';
  };
  const merge = async (...branches: string[]) => {
    await passes('lock');
    git('add', '-A');
    git('commit', '-qm', 'change', '--allow-empty');
    for (const branch of branches) {
      git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
    }
  };

  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(root, 'dk.config.json'),
    JSON.stringify({
      version: 1,
      projectType: 'node-fastify',
      database: {
        dbType: 'mysql',
        dbUrlEnvName: 'FLOW_URL',
        dbAdminUrlEnvName: 'FLOW_ADMIN',
        migrationsDir: 'database/migrations',
      },
    }),
  );
  for (const [name, conn] of Object.entries({
    '.env': local,
    '.env.uat': uat,
    '.env.prod': prod,
  })) {
    writeFileSync(join(root, name), `FLOW_URL=${urlOf(conn)}\nFLOW_ADMIN=${urlOf(conn)}\n`);
  }
  writeFileSync(join(root, '.gitignore'), '.env*\n');
  git('init', '-q');
  git('config', 'user.email', 'flow@example.test');
  git('config', 'user.name', 'Flow');

  const remove = () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(backups, { recursive: true, force: true });
  };
  return { root, dir, git, write, local, uat, prod, passes, fails, plan, merge, remove };
}
type Project = Awaited<ReturnType<typeof makeProject>>;

const SHOP = 'CREATE TABLE coupons (id INT PRIMARY KEY AUTO_INCREMENT, code VARCHAR(20));\n';

async function everywhereThenFrozen({
  git,
  write,
  uat,
  prod,
  passes,
  fails,
  plan,
  merge,
}: Project): Promise<void> {
  console.log('1. everywhere from nothing');
  write('v1_shop.sql', 'CREATE TABLE coupons (id INT PRIMARY KEY AUTO_INCREMENT);\n');
  write('v2_code.sql', 'ALTER TABLE coupons ADD COLUMN code VARCHAR(20) NULL;\n');
  write('v3_test_rows.sql', "-- target: uat\nINSERT INTO coupons (code) VALUES ('TEST');\n");
  await merge();
  await passes('check');
  await passes('migrate');
  await fails('migrate --target uat', /merged to main/);
  await merge('main');
  await passes('migrate --target uat');
  await fails('migrate --target prod', /release/);
  await merge('release/1');
  await fails('migrate --target prod', /--approved/);
  await fails('migrate --target prod --approved 0000000000000000', /plan is/);
  await passes('trial --target prod');
  await passes(`migrate --target prod --approved ${await plan()}`);
  await passes('verify --target prod');
  assert.equal((await mysqlRows(prod, 'SELECT COUNT(*) FROM coupons'))[0]?.[0], '0');
  assert.equal((await mysqlRows(uat, 'SELECT COUNT(*) FROM coupons'))[0]?.[0], '1');
  await merge('stable');

  console.log('2. what ran on prod is frozen');
  write('v2_code.sql', 'ALTER TABLE coupons ADD COLUMN code VARCHAR(99) NULL;\n');
  await fails('lock', /Frozen/);
  git('checkout', '-q', '--', '.');
}

async function prodComesLater({
  root,
  git,
  write,
  prod,
  passes,
  fails,
  plan,
  merge,
}: Project): Promise<void> {
  console.log('11. no prod yet, then an empty one');
  const config = join(root, 'dk.config.json');
  const withProd = readFileSync(config, 'utf8');
  const prodUrls = readFileSync(join(root, '.env.prod'), 'utf8');
  const setNoProd = (more = '') => {
    writeFileSync(config, withProd.replace('"dbType"', `"noProd":true,${more}"dbType"`));
  };
  write('v1_shop.sql', 'CREATE TABLE coupons (id INT PRIMARY KEY AUTO_INCREMENT);\n');
  setNoProd('"frozenUpTo":1,');
  await fails('check', /both noProd and frozenUpTo/);
  setNoProd();
  await merge('main', 'release/1');
  await fails('verify --target prod', /remove noProd/);
  rmSync(join(root, '.env.prod'));
  assert.match(await passes('verify --target prod'), /No prod database yet/);
  await passes('migrate --target prod --dry-run');
  await fails('migrate --target prod', /remove noProd/);
  await merge('stable');
  // Merged to stable, but it never ran on a prod: still a draft.
  write('v1_shop.sql', SHOP);
  await merge('main');
  await passes('check');

  writeFileSync(config, withProd);
  await merge('main', 'release/2');
  await fails('verify --target prod', /is not set/);
  writeFileSync(join(root, '.env.prod'), prodUrls);
  await fails('verify --target prod', /is empty: run dk db migrate/);
  await fails('diff --target prod', /is empty/);
  await passes('status --target prod');
  await fails('migrate --target prod --patch --dry-run', /nothing to patch/);
  await passes('trial --target prod');
  await passes(`migrate --target prod --approved ${await plan()}`);
  await passes('verify --target prod');
  assert.equal(await column(prod, 'code'), 'varchar(20)');
  await merge('stable');
  write('v1_shop.sql', 'CREATE TABLE coupons (id INT PRIMARY KEY);\n');
  await fails('lock', /Frozen/);
  git('checkout', '-q', '--', '.');
}

async function changedDrafts({
  root,
  write,
  local,
  uat,
  passes,
  fails,
  merge,
}: Project): Promise<void> {
  write('v1_shop.sql', SHOP);
  console.log('3. a draft changes after uat ran it');
  write(
    'v4_note.sql',
    'ALTER TABLE coupons ADD COLUMN note VARCHAR(20) NULL, ALGORITHM=INSTANT;\n',
  );
  await merge('main');
  await passes('migrate --target uat');
  await passes('migrate');
  write(
    'v4_note.sql',
    'ALTER TABLE coupons ADD COLUMN note VARCHAR(50) NULL, ADD INDEX by_note (note), ALGORITHM=INPLACE;\n',
  );
  await merge('main');
  assert.match(
    await passes('migrate --target uat --dry-run'),
    /MODIFY COLUMN `note` varchar\(50\)/,
  );
  assert.equal(await column(uat, 'note'), 'varchar(20)');
  await passes('trial --target uat');
  await passes('migrate --target uat');
  assert.equal(await column(uat, 'note'), 'varchar(50)');
  await passes('verify --target uat');
  await passes('clone uat');
  assert.equal(await column(local, 'note'), 'varchar(50)');

  console.log('4. a rename is not guessed');
  write(
    'v4_note.sql',
    'ALTER TABLE coupons ADD COLUMN remark VARCHAR(50) NULL, ADD INDEX by_note (remark), ALGORITHM=INPLACE;\n',
  );
  await merge('main');
  await fails('migrate --target uat', /rename/);
  const typed = join(root, '..', `${root.split(/[\\/]/).at(-1)}.sql`);
  writeFileSync(typed, 'ALTER TABLE coupons RENAME COLUMN note TO wrong;');
  await fails(`migrate --target uat --update-file ${typed}`, /does not give the structure/);
  assert.equal(await column(uat, 'note'), 'varchar(50)');
  writeFileSync(typed, 'ALTER TABLE coupons RENAME COLUMN note TO remark;');
  await passes(`migrate --target uat --update-file ${typed}`);
  rmSync(typed);
  await passes('verify --target uat');
}

async function hotPatch({ write, prod, passes, plan, merge }: Project): Promise<void> {
  write('v3_shop.sql', SHOP);
  await merge('main', 'release/1');
  await passes(`migrate --target prod --approved ${await plan()}`);
  await merge('stable');
  write(
    'v4_note.sql',
    'ALTER TABLE coupons ADD COLUMN remark VARCHAR(50) NULL, ALGORITHM=INSTANT;\n',
  );
  await merge('main');
  await passes('migrate --target uat');
  console.log('5. a hot patch passes the drafts');
  await passes('new --patch code_index');
  write(
    'v3-patch-1_code_index.sql',
    'ALTER TABLE coupons ADD INDEX by_code (code), ALGORITHM=INPLACE;\n',
  );
  await merge('hotfix/code');
  await passes(`migrate --target prod --patch --approved ${await plan(' --patch')}`);
  assert.equal(await column(prod, 'remark'), undefined);
  await merge('main');
  await passes('migrate --target uat');
  await passes('verify --target uat');
  await merge('release/2');
  await passes(`migrate --target prod --approved ${await plan()}`);
  await passes('diff --target uat --with prod');
  await merge('stable');
}

async function joinedDraftsAndHandEdits({
  dir,
  write,
  uat,
  passes,
  fails,
  merge,
}: Project): Promise<void> {
  write('v1_shop.sql', SHOP);
  console.log('6. drafts removed and joined');
  write('v4-patch-1_late.sql', 'SELECT 1;\n');
  rmSync(join(dir, 'v4-patch-1_late.sql'));
  write('v5_a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);\n');
  write('v6_b.sql', 'CREATE TABLE b (id INT PRIMARY KEY);\n');
  await merge('main');
  await passes('migrate --target uat');
  write('v5_a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);\nCREATE TABLE b (id INT PRIMARY KEY);\n');
  rmSync(join(dir, 'v6_b.sql'));
  await merge('main');
  assert.match(await passes('migrate --target uat'), /Nothing: the structure is the same/);
  await passes('verify --target uat');

  console.log('7. changes by hand are found and block');
  await runSql(uat, 'CREATE INDEX by_hand ON coupons (id, code);');
  await fails('diff --target uat', /by_hand/);
  write('v6_c.sql', 'CREATE TABLE c (id INT PRIMARY KEY);\n');
  await merge('main');
  await fails('migrate --target uat', /by_hand/);
  await runSql(uat, 'DROP INDEX by_hand ON coupons;');
  await passes('migrate --target uat');
}

async function brokenRun({ write, uat, passes, fails, merge }: Project): Promise<void> {
  write('v1_shop.sql', SHOP);
  console.log('8. a run that breaks off');
  write(
    'v7_half.sql',
    'CREATE TABLE half (id INT PRIMARY KEY);\nINSERT INTO nowhere (id) VALUES (1);\n',
  );
  await merge('main');
  await fails('migrate --target uat', /nowhere/);
  await fails('migrate --target uat', /broke off/);
  await fails('verify --target uat', /broke off/);
  await runSql(uat, 'DROP TABLE half;');
  await passes('record v7 --undone --target uat');
  write('v7_half.sql', 'CREATE TABLE half (id INT PRIMARY KEY);\n');
  await merge('main');
  await passes('migrate --target uat');
  await passes('verify --target uat');
}

async function seedsAndRequiredRows({
  root,
  write,
  uat,
  passes,
  fails,
  merge,
}: Project): Promise<void> {
  write('v1_shop.sql', SHOP);
  write('v2_a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);\n');
  await merge();
  console.log('9. seeds and required rows');
  mkdirSync(join(root, 'database', 'seeds', 'local'), { recursive: true });
  const seed = join(root, 'database', 'seeds', 'local', 'a.sql');
  writeFileSync(seed, 'INSERT INTO coupons (code) VALUES (1);\n');
  await fails('seed --check', /second time/);
  writeFileSync(seed, 'INSERT INTO a (id) VALUES (1) ON DUPLICATE KEY UPDATE id = VALUES(id);\n');
  await passes('seed --check');
  await fails('seed --target prod', /Prod gets no seeds/);
  write(
    'v8_roles.sql',
    "CREATE TABLE roles (id INT PRIMARY KEY, code VARCHAR(9));\nINSERT INTO roles (id, code) VALUES (1, 'ADMIN');\n",
  );
  writeFileSync(
    join(root, 'database', 'reference-data.json'),
    '{ "roles": { "key": ["code"], "mode": "exact" } }',
  );
  await merge('main');
  await passes('migrate --target uat');
  await passes('verify --target uat');
  await runSql(uat, "UPDATE roles SET code = 'OTHER' WHERE id = 1;");
  await fails('diff --target uat', /roles lacks/);
}

async function olderHistoryTable({ root, write, local, passes, merge }: Project): Promise<void> {
  write('v1_shop.sql', SHOP);
  write('v2_a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);\n');
  write('v3_later.sql', 'CREATE TABLE later (id INT PRIMARY KEY);\n');
  await merge();
  console.log('10. the history table of dk 1.0.13');
  await passes('reset');
  await runSql(
    local,
    `DROP TABLE _schema_migrations;
     CREATE TABLE _schema_migrations (version INT UNSIGNED NOT NULL, file_name VARCHAR(255) NOT NULL, sha256 CHAR(64) NOT NULL,
       method ENUM('baseline','record','migrate') NOT NULL, applied_by VARCHAR(255) NOT NULL, db_user VARCHAR(255) NOT NULL,
       applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (version));
     DROP TABLE later;`,
  );
  const lock = readFileSync(join(root, 'database', 'migrations.lock'), 'utf8').split('\n');
  for (const line of lock.filter((text) => /^v[1-2]_/.test(text))) {
    const [file = '', sha = ''] = line.split(' ');
    const version = /\d+/.exec(file)?.[0];
    await runSql(
      local,
      `INSERT INTO _schema_migrations (version, file_name, sha256, method, applied_by, db_user) VALUES (${version}, '${file}', '${sha}', 'baseline', 'x', 'x');`,
    );
  }
  await passes('migrate');
  await passes('verify');
}

await withScratch(async (make) => {
  const flows = [
    everywhereThenFrozen,
    prodComesLater,
    changedDrafts,
    hotPatch,
    joinedDraftsAndHandEdits,
    brokenRun,
    seedsAndRequiredRows,
    olderHistoryTable,
  ];
  const results = await Promise.allSettled(
    flows.map(async (flow) => {
      const project = await makeProject(make);
      try {
        await flow(project);
      } finally {
        project.remove();
      }
    }),
  );
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      const message = result.reason instanceof Error ? result.reason.message : 'unknown';
      console.error(`FAILED ${flows[index]?.name}\n${message.replaceAll(/[╭╰│━─╮╯]+/g, '')}`);
      process.exitCode = 1;
    }
  }
});
console.log(
  `${process.exitCode ? 'failed' : 'ok'} in ${Math.round((Date.now() - started) / 1000)}s`,
);
