// Run: npx tsx src/commands/db-client.check.ts
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { targetUrl } from './db-client.js';

const start = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'dk-db-client-'));
process.chdir(dir);
try {
  writeFileSync('.env', 'DK_CHECK_USER=local-user\nDK_CHECK_ADMIN=local-admin\n');
  assert.equal(targetUrl('local', 'DK_CHECK_ADMIN'), 'local-admin');
  assert.throws(() => targetUrl('uat', 'DK_CHECK_USER'), /not set in \.env\.uat/);

  // CI has no env files, only real variables.
  process.env['DK_CHECK_CI'] = 'ci-user';
  assert.equal(targetUrl('uat', 'DK_CHECK_CI'), 'ci-user');

  writeFileSync('.env.uat', 'DK_CHECK_USER=uat-user\n');
  assert.equal(targetUrl('uat', 'DK_CHECK_USER'), 'uat-user');
  assert.throws(
    () => targetUrl('uat', 'DK_CHECK_ADMIN'),
    /not set in \.env\.uat .*; the one in \.env/,
  );

  process.env['DK_CHECK_ADMIN'] = 'from-ci';
  assert.equal(targetUrl('uat', 'DK_CHECK_ADMIN'), 'from-ci');
} finally {
  process.chdir(start);
  rmSync(dir, { recursive: true });
}
console.log('ok');
