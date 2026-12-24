// Run: npx tsx src/commands/db-migrate.check.ts
import assert from 'node:assert';

import { checksIn } from './db-migrate.js';

const sql = [
  '-- Unique email per customer.',
  '-- check: SELECT COUNT(*) FROM customers GROUP BY email HAVING COUNT(*) > 1',
  '-- check: SELECT COUNT(*) FROM customers WHERE email IS NULL',
  'ALTER TABLE customers ADD UNIQUE INDEX customers_email (email);',
].join('\n');
assert.deepEqual(checksIn(sql), [
  'SELECT COUNT(*) FROM customers GROUP BY email HAVING COUNT(*) > 1',
  'SELECT COUNT(*) FROM customers WHERE email IS NULL',
]);
assert.deepEqual(checksIn('SELECT 1;\n  -- check: indented lines do not count'), []);
console.log('ok');
