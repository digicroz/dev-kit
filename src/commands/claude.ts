import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import chalk from 'chalk';
import inquirer from 'inquirer';

import { shellQuote } from './run.js';

const DEFAULT = 'default';
const ADD_NEW = '+new'; // not a valid account name, so it cannot clash
const RESERVED = new Set([DEFAULT, 'add', 'remote', 'help']);
// These win over the account's own login, so a named account must not inherit them.
const AUTH_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

export function accountDir(name: string, home = homedir()): string {
  return join(home, '.dk-claude', 'accounts', name);
}

/** Returns a problem with the name, or null. Names become folder names, so they are strict. */
export function accountNameProblem(name: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
    return 'Use lowercase letters, numbers, - and _ for the account name';
  }
  return RESERVED.has(name) ? `"${name}" is reserved, choose another name` : null;
}

export function listAccounts(home = homedir()): string[] {
  const root = accountDir('', home);
  const added = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && accountNameProblem(e.name) === null)
        .map((e) => e.name)
    : [];
  return [DEFAULT, ...added];
}

/** Environment for one Claude process. `default` is ~/.claude, whatever the parent terminal uses. */
export function accountEnv(
  name: string,
  base: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env['CLAUDE_CONFIG_DIR'];
  if (name !== DEFAULT) {
    for (const key of AUTH_VARS) {
      delete env[key];
    }
    env['CLAUDE_CONFIG_DIR'] = accountDir(name, home);
  }
  return env;
}

/** Email of the logged-in account, or null. Claude keeps the profile apart from the tokens. */
export function accountEmail(name: string, home = homedir()): string | null {
  const file = join(name === DEFAULT ? home : accountDir(name, home), '.claude.json');
  try {
    const email: unknown = JSON.parse(readFileSync(file, 'utf8'))?.oauthAccount?.emailAddress;
    return typeof email === 'string' ? email : null;
  } catch {
    return null; // no login yet
  }
}

/** Creates the account folder and shares the global CLAUDE.md and the user's own skills with it. */
export function prepareAccount(name: string, home = homedir()): void {
  const dir = accountDir(name, home);
  const skills = join(dir, 'skills');
  mkdirSync(skills, { recursive: true });
  if (!existsSync(join(dir, 'CLAUDE.md'))) {
    writeFileSync(join(dir, 'CLAUDE.md'), '@~/.claude/CLAUDE.md\n');
  }
  const shared = join(home, '.claude', 'skills');
  for (const skill of existsSync(shared) ? readdirSync(shared) : []) {
    // `synced` and dot folders are managed by Claude per account: sharing them would mix accounts.
    if (skill === 'synced' || skill.startsWith('.') || existsSync(join(skills, skill))) {
      continue;
    }
    if (existsSync(join(shared, skill, 'SKILL.md'))) {
      symlinkSync(join(shared, skill), join(skills, skill), 'junction');
    }
  }
}

/** `claude` from PATH, else the copy inside the newest VS Code extension. */
export function findClaude(pathVar = process.env['PATH'] ?? '', home = homedir()): string {
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    const found = names.map((n) => join(dir, n)).find((file) => existsSync(file));
    if (found) {
      return found;
    }
  }
  const extensions = join(home, '.vscode', 'extensions');
  const bundled = (existsSync(extensions) ? readdirSync(extensions) : [])
    .filter((d) => d.startsWith('anthropic.claude-code-'))
    .map((d) => join(extensions, d, 'resources', 'native-binary', names[0] ?? 'claude'))
    .filter((file) => existsSync(file))
    .reduce((a, b) => (a.localeCompare(b, undefined, { numeric: true }) > 0 ? a : b), '');
  if (!bundled) {
    throw new Error('Claude Code not found. Install it: https://code.claude.com/docs/en/setup');
  }
  return bundled;
}

async function runClaude(account: string, args: string[]): Promise<number> {
  const file = findClaude();
  const options = { env: accountEnv(account), stdio: 'inherit' as const };
  // Windows can only start a .cmd through the shell.
  const child = file.endsWith('.cmd')
    ? spawn([file, ...args].map((arg) => shellQuote(arg)).join(' '), { ...options, shell: true })
    : spawn(file, args, options);
  return await new Promise<number>((done, reject) => {
    child.on('error', reject);
    child.on('close', (code) => done(code ?? 1));
  });
}

function assertSupported(): void {
  if (process.platform === 'darwin') {
    throw new Error('dk claude does not support macOS yet: logins are kept in the Keychain there');
  }
}

/** `dk claude add <name>`: logs in inside a new folder, so the other logins are not touched. */
export async function claudeAdd(name: string): Promise<void> {
  assertSupported();
  const problem = accountNameProblem(name);
  if (problem) {
    throw new Error(problem);
  }
  const existing = accountEmail(name);
  if (existing) {
    throw new Error(`Account "${name}" already exists (${existing})`);
  }
  prepareAccount(name);
  const code = await runClaude(name, ['auth', 'login']);
  if (code !== 0) {
    throw new Error(`Login did not finish. Try again with: dk claude add ${name}`);
  }
  console.log(chalk.green(`✓ Added ${name} (${accountEmail(name) ?? 'logged in'})`));
}

async function pickAccount(): Promise<string> {
  const { account } = await inquirer.prompt({
    type: 'list',
    name: 'account',
    message: chalk.bold('Claude account for this session:'),
    choices: [
      ...listAccounts().map((name) => ({
        name: `${name} ${chalk.gray(accountEmail(name) ?? 'not logged in')}`,
        value: name,
      })),
      { name: chalk.cyan('+ Add new account'), value: ADD_NEW },
    ],
  });
  if (account !== ADD_NEW) {
    return account;
  }
  const { name } = await inquirer.prompt({
    type: 'input',
    name: 'name',
    message: 'Name for the account (for example personal):',
    validate: (value: string) =>
      accountNameProblem(value) ??
      (listAccounts().includes(value) ? `Account "${value}" already exists` : true),
  });
  await claudeAdd(name);
  return name;
}

/** Starts Claude in this folder and terminal only; `args` go to Claude as they are. */
export async function claudeStart(account: string | undefined, args: string[]): Promise<void> {
  assertSupported();
  if (account !== undefined && !listAccounts().includes(account)) {
    throw new Error(`No account "${account}". Have: ${listAccounts().join(', ')}`);
  }
  const name = account ?? (await pickAccount());
  if (name !== DEFAULT) {
    prepareAccount(name); // picks up skills added since the last start
  }
  console.log(chalk.gray(`Claude account: ${name} (${accountEmail(name) ?? 'not logged in'})`));
  process.exitCode = await runClaude(name, args);
}
