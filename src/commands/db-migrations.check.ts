// Run: npx tsx src/commands/db-migrations.check.ts
import assert from 'node:assert';

import { compare, destructiveStatements, hashSql, parseLock } from './db-migrations.js';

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

const files = [
  { version: 1, file: 'v1_a.sql', sha256: 'aaa', sql: '' },
  { version: 2, file: 'v2_b.sql', sha256: 'b2', sql: '' },
  { version: 3, file: 'v3_c.sql', sha256: 'ccc', sql: '' },
];
const row = { method: 'baseline', by: 'x', at: 'now' };
const states = compare(files, [
  { version: 1, file: 'v1_a.sql', sha256: 'aaa', ...row },
  { version: 2, file: 'v2_b.sql', sha256: 'bbb', ...row },
  { version: 9, file: 'v9_gone.sql', sha256: 'zzz', ...row },
]).map((r) => `${r.version}:${r.state}`);
assert.deepEqual(states, ['1:applied', '2:edited', '3:pending', '9:unknown']);
console.log('ok');
