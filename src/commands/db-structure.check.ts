// Run: npx tsx src/commands/db-structure.check.ts
import assert from 'node:assert';

import { catchUpSql, parseTables, structureDifferences, type Structure } from './db-structure.js';

const structure = (...lines: string[]): Structure => ({
  tables: parseTables(
    `CREATE TABLE \`a\` (\n${lines.join(',\n')}\n) ENGINE=InnoDB AUTO_INCREMENT=7;\n`,
  ),
  code: new Map(),
  seesCode: true,
});
const id = '  `id` int NOT NULL';
const primary = '  PRIMARY KEY (`id`)';

const old = structure(id, '  `code` varchar(20) DEFAULT NULL', primary);
const wider = structure(
  id,
  '  `code` varchar(50) DEFAULT NULL',
  primary,
  '  KEY `by_code` (`code`)',
);
assert.equal(catchUpSql(old, old), '');
assert.match(
  catchUpSql(old, wider),
  /ALTER TABLE `a`\n {2}MODIFY COLUMN `code` varchar\(50\) DEFAULT NULL AFTER `id`,\n {2}ADD KEY `by_code`/,
);
assert.match(catchUpSql(wider, old), /DROP INDEX `by_code`/);
assert.deepEqual(structureDifferences(wider, old), [
  'a.code: expected `code` varchar(50) DEFAULT NULL, found `code` varchar(20) DEFAULT NULL',
  'a KEY by_code: missing',
]);

const renamed = structure(id, '  `coupon` varchar(20) DEFAULT NULL', primary);
assert.throws(() => catchUpSql(old, renamed), /rename/);

const moved = structure('  `code` varchar(20) DEFAULT NULL', id, primary);
assert.match(catchUpSql(old, moved), /MODIFY COLUMN `code` varchar\(20\) DEFAULT NULL FIRST/);
console.log('ok');
