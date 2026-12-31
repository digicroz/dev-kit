// Run: npx tsx src/commands/db-migrations.check.ts
import assert from 'node:assert';

import {
  contentProblems,
  destructiveStatements,
  hashSql,
  parseLock,
  ruleProblems,
  toMigration,
} from './db-files.js';
import { planHash, selectPending } from './db-migrate.js';
import { compare, type Applied, type Method } from './db-migrations.js';

assert.equal(hashSql('SELECT 1;\r\n'), hashSql('SELECT 1;\n'));
assert.equal(hashSql('\uFEFFSELECT 1;\n'), hashSql('SELECT 1;\n'));

assert.equal(destructiveStatements('ALTER TABLE a ADD COLUMN b INT NULL;').length, 0);
assert.equal(destructiveStatements('ALTER TABLE a ADD COLUMN b INT NOT NULL DEFAULT 0;').length, 0);
assert.equal(
  destructiveStatements('CREATE TABLE a (id INT NOT NULL, PRIMARY KEY (id));').length,
  0,
);
assert.equal(destructiveStatements("INSERT INTO a VALUES ('drop table x');").length, 0);
assert.equal(destructiveStatements('-- drop later\nSELECT 1;').length, 0);
assert.equal(destructiveStatements('ALTER TABLE a MODIFY b INT NOT NULL;').length, 1);
assert.equal(destructiveStatements('ALTER TABLE a DROP COLUMN b; RENAME TABLE a TO c;').length, 2);

const lock = parseLock('# header\nv1_a.sql aaa\n\nv2_b.sql bbb\n');
assert.deepEqual(
  [...lock.entries()],
  [
    ['v1_a.sql', 'aaa'],
    ['v2_b.sql', 'bbb'],
  ],
);

assert.equal(destructiveStatements("-- can't fail\nDROP TABLE a; -- it's gone").length, 1);

const problems = (sql: string, tables: string[] = []) =>
  contentProblems(sql, new Set(tables)).length;
assert.equal(problems('INSERT INTO a (b) VALUES (1);'), 0);
assert.equal(problems('INSERT INTO a VALUES (1);'), 1);
assert.equal(problems('INSERT IGNORE INTO a (b) VALUES (1);'), 1);
assert.equal(problems('UPDATE a SET b = 1;'), 1);
assert.equal(problems('UPDATE a SET b = 1 WHERE id = 2;'), 0);
assert.equal(problems('ALTER TABLE a ADD COLUMN b INT NULL;'), 1);
assert.equal(problems('ALTER TABLE a ADD COLUMN b INT NULL;', ['a']), 0);
assert.equal(problems('ALTER TABLE a ADD COLUMN b INT NULL, ALGORITHM=INSTANT;'), 0);
assert.equal(problems('-- target: uat\nCREATE TABLE x (id INT PRIMARY KEY);'), 1);
assert.equal(problems("INSERT INTO a (b) VALUES ('$2b$10$abc');"), 1);

const make = (file: string) => toMigration(file, 'SELECT 1;');
const files = [
  make('v40_a.sql'),
  make('v40-patch-1_fix.sql'),
  make('v41_b.sql'),
  make('v42_c.sql'),
];
assert.throws(() => make('v40-patch-0_fix.sql'), /names must look like/);
const ran = (file: string, method: Method = 'migrate', sha?: string): Applied => {
  const { key, version, patch, sha256 } = make(file);
  const row = { key, version, patch, file, method, sql: null, ranSql: null, by: 'x', at: 'now' };
  return { ...row, sha256: sha ?? sha256 };
};
const pick = (rows: ReturnType<typeof compare>, target: 'uat' | 'prod', patch = false) =>
  selectPending(rows, target, { patch }).map((m) => m.file);

const prod = compare(files, [ran('v40_a.sql')], 'prod');
assert.deepEqual(pick(prod, 'prod'), ['v40-patch-1_fix.sql', 'v41_b.sql', 'v42_c.sql']);
assert.deepEqual(pick(prod, 'prod', true), ['v40-patch-1_fix.sql']);

const both = [ran('v40_a.sql'), ran('v41_b.sql')];
assert.deepEqual(pick(compare(files, both, 'uat'), 'uat'), ['v40-patch-1_fix.sql', 'v42_c.sql']);
assert.throws(() => pick(compare(files, both, 'prod'), 'prod'), /strict order/);

const states = compare(
  files,
  [ran('v40_a.sql', 'migrate', 'old'), ran('v41_b.sql', 'start'), ran('v50_gone.sql')],
  'uat',
).map((row) => `${row.name}:${row.state}`);
assert.deepEqual(states, [
  'v40:edited',
  'v40-patch-1:pending',
  'v41:failed',
  'v42:pending',
  'v50:unknown',
]);

assert.notEqual(planHash('prod', files), planHash('prod', files.slice(1)));

const locked = new Map(files.map((m) => [m.file, m.sha256]));
const rules = (frozen: [string, string][]) =>
  ruleProblems(files, { lock: locked, onMain: locked, frozen: new Map(frozen) });
assert.deepEqual(rules([['v40_a.sql', make('v40_a.sql').sha256]]), []);
assert.match(rules([['v40_a.sql', 'other']]).join(), /frozen/);
const later = make('v41_b.sql').sha256;
assert.match(
  rules([
    ['v40_a.sql', make('v40_a.sql').sha256],
    ['v41_b.sql', later],
  ]).join(),
  /must patch v41/,
);
console.log('ok');
