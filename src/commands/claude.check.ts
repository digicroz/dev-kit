// Run: npx tsx src/commands/claude.check.ts
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  accountDir,
  accountEmail,
  accountEnv,
  accountNameProblem,
  findClaude,
  listAccounts,
  prepareAccount,
} from './claude.js';

const profile = (email: string) => JSON.stringify({ oauthAccount: { emailAddress: email } });

const home = mkdtempSync(join(tmpdir(), 'dk-claude-'));
try {
  assert.deepEqual(listAccounts(home), ['default']);

  for (const skill of ['mine', 'synced', '.trash']) {
    mkdirSync(join(home, '.claude', 'skills', skill), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', skill, 'SKILL.md'), 'x');
  }
  prepareAccount('personal', home);
  prepareAccount('personal', home); // safe to repeat
  const skills = join(accountDir('personal', home), 'skills');
  assert.ok(existsSync(join(skills, 'mine', 'SKILL.md')));
  assert.ok(!existsSync(join(skills, 'synced')));
  assert.ok(!existsSync(join(skills, '.trash')));
  assert.deepEqual(listAccounts(home), ['default', 'personal']);

  // Each account gets its own folder, and default ignores the parent terminal's account.
  const parent = { CLAUDE_CONFIG_DIR: 'other', ANTHROPIC_API_KEY: 'k', KEEP: '1' };
  assert.deepEqual(accountEnv('default', parent, home), { ANTHROPIC_API_KEY: 'k', KEEP: '1' });
  assert.deepEqual(accountEnv('personal', parent, home), {
    CLAUDE_CONFIG_DIR: accountDir('personal', home),
    KEEP: '1',
  });
  assert.equal(parent.CLAUDE_CONFIG_DIR, 'other');

  writeFileSync(join(home, '.claude.json'), profile('work@example.com'));
  assert.equal(accountEmail('default', home), 'work@example.com');
  assert.equal(accountEmail('personal', home), null);
  writeFileSync(join(accountDir('personal', home), '.claude.json'), profile('me@example.com'));
  assert.equal(accountEmail('personal', home), 'me@example.com');

  assert.equal(accountNameProblem('work-2'), null);
  for (const bad of ['', '../x', 'a b', 'Work', 'default', 'remote', 'add']) {
    assert.ok(accountNameProblem(bad), `"${bad}" should be refused`);
  }

  // Newest extension by number, not by text; PATH wins over it.
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const bundled = (v: string) =>
    join(home, '.vscode', 'extensions', `anthropic.claude-code-${v}`, 'resources', 'native-binary');
  for (const dir of [bundled('2.1.99'), bundled('2.1.358'), join(home, 'bin')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, exe), '');
  }
  assert.equal(findClaude('', home), join(bundled('2.1.358'), exe));
  assert.equal(findClaude(join(home, 'bin'), home), join(home, 'bin', exe));
  console.log('ok');
} finally {
  rmSync(home, { recursive: true, force: true });
}
