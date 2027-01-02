import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import boxen from 'boxen';
import chalk from 'chalk';
import { Command } from 'commander';
import gradientString from 'gradient-string';
import inquirer from 'inquirer';
import ora from 'ora';

import { claudeAdd, claudeStart } from '../src/commands/claude.js';
import { clean } from '../src/commands/clean.js';
import { clearCloneConfig, clone } from '../src/commands/clone.js';
import { updateConfig } from '../src/commands/config.js';
import { dbStatus, dbDumpCreate, dbDumpApply, dbDropAllTables } from '../src/commands/database.js';
import { dbBackup, dbBackupVerify, dbRestore } from '../src/commands/db-backup.js';
import { dbLock, dbNew } from '../src/commands/db-files.js';
import {
  dbBuild,
  dbClone,
  dbDiff,
  dbMigrate,
  dbReset,
  dbTrial,
  dbVerify,
} from '../src/commands/db-migrate.js';
import { dbBaseline, dbCheck, dbMigrationStatus, dbRecord } from '../src/commands/db-migrations.js';
import { dbSeed } from '../src/commands/db-reference.js';
import { deployUat, deployProd, releaseNpmPackage } from '../src/commands/deploy.js';
import { dev } from '../src/commands/dev.js';
import { doctor } from '../src/commands/doctor.js';
import { gen } from '../src/commands/gen.js';
import {
  gitFix,
  gitAddCommit,
  gitAddCommitPush,
  gitAutoCommit,
  gitS2CFix,
} from '../src/commands/git.js';
import { init as runInit } from '../src/commands/init.js';
import { buildAndroidRelease, buildAndroidDebug } from '../src/commands/reactNative.js';
import { dkRun } from '../src/commands/run.js';
import { startSpringBootServices, buildSpringBootServices } from '../src/commands/springBoot.js';
import {
  workspace,
  workspaceInit,
  workspaceConfig,
  workspaceList,
  workspaceScan,
} from '../src/commands/workspace.js';
import { configExists, readConfig, isConfigOutdated } from '../src/utils/config.js';
import { errorMessage } from '../src/utils/errors';
import { ui } from '../src/utils/ui-helpers.js';
import { checkDailyUpdate, getUpdateCommandSuggestion } from '../src/utils/version-check.js';
// Get package.json version
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJson = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
const version = packageJson.version;

// Beautiful animated welcome banner
async function showWelcomeBanner() {
  console.clear();

  // Compact welcome box with better styling
  const welcomeMessage = boxen(
    `${
      gradientString('cyan', 'blue')('🚀 Development Kit') + chalk.gray(` v${version}`)
    }\n${chalk.cyan('━'.repeat(20))}\n${chalk.white('Fast • Beautiful • Modern ⚡')}`,
    {
      padding: { top: 0, bottom: 0, left: 1, right: 1 },
      margin: { top: 0, bottom: 1, left: 0, right: 0 },
      borderStyle: 'round',
      borderColor: 'cyan',
      backgroundColor: '#0a0a1e',
    },
  );

  console.log(welcomeMessage);
}

// Helper function to create styled boxen messages
function createBox(message: string, color: string, backgroundColor = '#0a0a1a') {
  return boxen(message, {
    padding: { top: 0, bottom: 0, left: 1, right: 1 },
    margin: { top: 1, bottom: 1, left: 0, right: 0 },
    borderStyle: 'round',
    borderColor: color,
    backgroundColor,
  });
}

// Show project mode required error
function showProjectModeRequired() {
  console.log('\n');
  console.log(
    createBox(
      `${chalk.red('⚠️ Project Mode Required')}\n${chalk.gray(
        'This command requires dk.config.json',
      )}\n${chalk.cyan("Run 'dk init' to create project configuration")}`,
      'red',
      '#1a0000',
    ),
  );
  process.exit(1);
}

// Handle user cancellation gracefully
function handleCancellation(commandName: string) {
  console.log('\n');
  console.log(
    createBox(
      chalk.yellow('⚠️ ') + chalk.white(`${commandName} cancelled by user`),
      'yellow',
      '#1a1a00',
    ),
  );
}

// Check if error is user cancellation
function isCancellationError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === 'ExitPromptError') ||
    errorMessage(error).includes('SIGINT')
  );
}

// Enhanced command wrapper with loading animation
// Method syntax keeps parameter bivariance so commands with narrower params (e.g. `(skip?: boolean)`) fit.
type CommandAction = { run(...args: unknown[]): unknown }['run'];

function createEnhancedCommand(
  name: string,
  description: string,
  action: CommandAction,
  requiresProject = false,
) {
  return {
    name,
    description: chalk.gray(description),
    async execute(...args: unknown[]) {
      // Check if command requires project mode
      if (requiresProject && !configExists()) {
        showProjectModeRequired();
      }

      const spinner = ora({
        text: chalk.cyan(`Executing ${name}...`),
        spinner: 'dots12',
        color: 'cyan',
      }).start();

      try {
        await new Promise((resolve) => setTimeout(resolve, 300)); // Brief delay for UX
        spinner.stop();
        console.log(chalk.green('✓'), chalk.bold(`${name} ready`));
        await action(...args);
      } catch (error) {
        spinner.stop();

        // Handle user cancellation gracefully
        if (isCancellationError(error)) {
          handleCancellation(name);
          return;
        }

        // Handle other errors
        spinner.fail(chalk.red(`Failed to execute ${name}`));
        console.error(chalk.red('Error:'), error);
        process.exit(1);
      }
    },
  };
}

// Runs a dk claude action without the spinner, which would fight Claude for the terminal
async function claudeAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (isCancellationError(error)) {
      handleCancellation('Claude');
      return;
    }
    console.error(chalk.red('Error:'), errorMessage(error));
    process.exitCode = 1;
  }
}

// Enhanced error handling and beautiful exit
process.on('SIGINT', () => {
  // Only handle SIGINT if we're not in the middle of a prompt
  if (!process.stdin.isTTY || process.stdin.readableEnded) {
    console.log('\n');
    console.log(gradientString('yellow', 'orange')('👋 Thanks for using DK! See you soon! ✨'));
    process.exit(0);
  }
});

process.on('uncaughtException', (error) => {
  console.log('\n');
  console.log(
    createBox(chalk.red('💥 Error: ') + chalk.white(errorMessage(error)), 'red', '#1a0000'),
  );
  console.log(chalk.gray('If you need the latest DK version, run:'));
  console.log(chalk.cyan(`  ${getUpdateCommandSuggestion()}`));
  process.exit(1);
});

// Main execution function
async function main() {
  // Register config upgrade command
  const program = new Command();

  // Detect mode: Project Mode or Standalone Mode
  const projectMode = configExists();
  const mode = projectMode ? 'Project Mode' : 'Standalone Mode';

  const configCmd = program.command('config').description(chalk.gray('Manage dk.config.json'));

  configCmd
    .command('update')
    .description(chalk.gray('Update dk.config.json to latest version'))
    .action(async () => {
      await updateConfig();
    });

  // Show banner only at the start
  await showWelcomeBanner();

  // Display current mode
  const modeColor = projectMode ? 'green' : 'yellow';
  const modeIcon = projectMode ? '📁' : '⚡';
  console.log(
    createBox(
      `${chalk[modeColor](`${modeIcon} ${mode}`)}\n${chalk.gray(
        projectMode
          ? 'Running with project configuration'
          : "Running in standalone mode - some commands require 'dk init'",
      )}`,
      modeColor,
      projectMode ? '#0a1a0a' : '#1a1a00',
    ),
  );

  // Check config version and warn if outdated (only in project mode)
  if (projectMode) {
    const config = readConfig();
    if (isConfigOutdated(config)) {
      ui.warning(
        'Your dk.config.json is outdated.',
        "Run 'dk config update' to update your config file.",
      );
    }
  }

  await checkDailyUpdate(version);

  program
    .name(chalk.bold.cyan('dk'))
    .description(chalk.gray('Modern CLI toolkit with style'))
    .version(version, '-v, --version', chalk.gray('Show version'))
    .helpOption('-h, --help', chalk.gray('Show help'))
    .configureHelp({
      sortSubcommands: true,
      subcommandTerm: (cmd) => chalk.cyan(`  ${cmd.name()}`),
      commandUsage: (cmd) => chalk.yellow(cmd.name()) + chalk.gray(' [options]'),
      commandDescription: (cmd) => `  ${chalk.gray(cmd.description())}`,
      optionTerm: (option) => chalk.green(`  ${option.flags}`),
      optionDescription: (option) => `  ${chalk.gray(option.description)}`,
    });

  program
    .command('run')
    .description(chalk.gray('▶️ Run a command against a target: dk run --env uat -- npm run dev'))
    .requiredOption('--env <target>', 'local, uat or prod')
    .argument('<command...>', 'The command, after --')
    .action(async (command: string[], options: { env?: string }) => {
      try {
        await dkRun(command, options);
      } catch (error) {
        console.error(chalk.red('Error:'), errorMessage(error));
        process.exitCode = 1;
      }
    });

  program
    .command('init')
    .alias('i')
    .description(chalk.gray('🚀 Initialize dk.config.json'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('init', 'Initializing configuration', runInit);
      await cmd.execute(...args);
    });

  program
    .command('clean')
    .alias('c')
    .description(chalk.gray('🧹 Clean temporary files'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('clean', 'Cleaning project', clean, true);
      await cmd.execute(...args);
    });

  const cloneCommand = program
    .command('clone')
    .alias('cl')
    .description(chalk.gray('💼 Manage repositories and clone configuration'));

  const configCommand = cloneCommand
    .command('config')
    .description(chalk.gray('⚙️ Manage clone configuration'));

  cloneCommand.action(async (...args) => {
    const cmd = createEnhancedCommand('clone', 'Starting development server', clone, false);
    await cmd.execute(...args);
  });

  configCommand
    .command('clear')
    .description(chalk.gray('🚀 🧹 Clear saved clone configuration'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'clone configuration',
        'Clear Clone configuration',
        clearCloneConfig,
        false,
      );
      await cmd.execute(...args);
    });
  program
    .command('dev')
    .description(chalk.gray('🚀 Start development server'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('dev', 'Starting development server', dev, true);
      await cmd.execute(...args);
    });

  program
    .command('doctor')
    .alias('dr')
    .description(chalk.gray('🩺 System health check'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('doctor', 'Running diagnostics', doctor);
      await cmd.execute(...args);
    });

  // Claude accounts
  const claudeCommand = program
    .command('claude')
    .description(chalk.gray('🤖 Start Claude here with the account you pick'))
    .argument('[account]', 'Account name; leave out to pick from a list')
    .argument('[args...]', 'Arguments for Claude, after --')
    .action((account: string | undefined, args: string[]) =>
      claudeAction(() => claudeStart(account, args)),
    );

  claudeCommand
    .command('add <name>')
    .description(chalk.gray('➕ Add a Claude account and log in'))
    .action((name: string) => claudeAction(() => claudeAdd(name)));

  claudeCommand
    .command('remote [account] [args...]')
    .description(chalk.gray('📱 Start Remote Control here with the account you pick'))
    .action((account: string | undefined, args: string[]) =>
      claudeAction(() => claudeStart(account, ['remote-control', ...args])),
    );

  // Workspace commands
  const workspaceCommand = program
    .command('workspace')
    .alias('ws')
    .description(chalk.gray('💼 Manage workspaces and modules'));

  workspaceCommand
    .command('init')
    .description(chalk.gray('🚀 Initialize workspace configuration'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Workspace init',
        'Initializing workspace configuration',
        workspaceInit,
      );
      await cmd.execute(...args);
    });

  workspaceCommand
    .command('config')
    .description(chalk.gray('⚙️ Open workspace config in VS Code'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Workspace config',
        'Opening workspace configuration',
        workspaceConfig,
      );
      await cmd.execute(...args);
    });

  workspaceCommand
    .command('list')
    .description(chalk.gray('📋 List all workspaces'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Workspace list', 'Listing workspaces', workspaceList);
      await cmd.execute(...args);
    });

  workspaceCommand
    .command('scan [dir]')
    .description(chalk.gray('🔍 Scan a folder for ws.dk.json files and add them to workspaces'))
    .action(async (dir?: string) => {
      const cmd = createEnhancedCommand('Workspace scan', 'Scanning for ws.dk.json', () =>
        workspaceScan(dir),
      );
      await cmd.execute();
    });

  // Default workspace action (interactive selector)
  workspaceCommand.action(async (...args) => {
    const cmd = createEnhancedCommand('Workspace', 'Opening workspace selector', workspace);
    await cmd.execute(...args);
  });

  // Enhanced Deploy command with beautiful UI
  const deployCommand = program
    .command('deploy')
    .alias('d')
    .description(chalk.gray('🚀 Deploy with confidence'))
    .action(async () => {
      if (!configExists()) {
        showProjectModeRequired();
      }

      const deployConfig = readConfig();
      if (deployConfig?.projectType === 'npm-package') {
        ui.error(
          'Deploy unsupported',
          "This project type uses 'dk release' instead of 'dk deploy'.",
        );
        return;
      }

      try {
        console.log(
          createBox(
            `${gradientString('magenta', 'cyan')('🚀 Deployment Center')}\n${chalk.gray(
              'Choose your destination',
            )}`,
            'magenta',
            '#0a0a1a',
          ),
        );

        const { environment } = await inquirer.prompt({
          type: 'list',
          name: 'environment',
          message: chalk.bold('🎯 Select environment:'),
          choices: [
            {
              name: chalk.green('🔧 UAT') + chalk.gray(' (quick deploy)'),
              value: 'uat',
              short: 'User Acceptance Testing',
            },
            {
              name: chalk.red('🏭 Production') + chalk.gray(' (full pipeline)'),
              value: 'prod',
              short: 'Production',
            },
          ],
          default: 'uat',
        });

        const spinner = ora({
          text: chalk.cyan(`Preparing ${environment} deployment...`),
          spinner: 'dots12',
          color: 'cyan',
        }).start();

        await new Promise((resolve) => setTimeout(resolve, 800));
        spinner.stop();

        if (environment === 'uat') {
          console.log(chalk.green('✓'), chalk.bold('Deploying to Development'));
          await deployUat();
        } else {
          console.log(chalk.red('✓'), chalk.bold('Deploying to Production'));
          await deployProd();
        }
      } catch (error) {
        if (isCancellationError(error)) {
          handleCancellation('Deployment');
          return;
        }
        throw error;
      }
    });

  deployCommand
    .command('uat')
    .description(chalk.gray('🔧 Quick development deploy'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('deploy uat', 'Deploying to uat', deployUat, true);
      await cmd.execute(...args);
    });

  deployCommand
    .command('prod')
    .description(chalk.gray('🏭 Production deployment'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('deploy prod', 'Deploying to prod', deployProd, true);
      await cmd.execute(...args);
    });

  program
    .command('release')
    .description(chalk.gray('📦 Release npm package'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'release',
        'Releasing npm package',
        releaseNpmPackage,
        true,
      );
      await cmd.execute(...args);
    });

  // React Native commands
  const rnCommand = program
    .command('rn')
    .alias('react-native')
    .description(chalk.gray('📱 React Native tools'));

  rnCommand
    .command('build')
    .description(chalk.gray('🔨 Build React Native app'))
    .action(async () => {
      if (!configExists()) {
        showProjectModeRequired();
      }

      try {
        console.log(
          createBox(
            `${gradientString('green', 'blue')('📱 React Native Build Center')}\n${chalk.gray(
              'Choose your build target',
            )}`,
            'green',
            '#0a1a0a',
          ),
        );

        const { buildType } = await inquirer.prompt({
          type: 'list',
          name: 'buildType',
          message: chalk.bold('🎯 Select build type:'),
          choices: [
            {
              name: chalk.green('🤖 Android Release') + chalk.gray(' (with clean)'),
              value: 'android-release',
              short: 'Android Release',
            },
            {
              name: chalk.green('🤖 Android Release') + chalk.gray(' (skip clean)'),
              value: 'android-release-no-clean',
              short: 'Android Release (No Clean)',
            },
            {
              name: chalk.yellow('🔧 Android Debug') + chalk.gray(' (with clean)'),
              value: 'android-debug',
              short: 'Android Debug',
            },
            {
              name: chalk.yellow('🔧 Android Debug') + chalk.gray(' (skip clean)'),
              value: 'android-debug-no-clean',
              short: 'Android Debug (No Clean)',
            },
            {
              name: chalk.gray('🍎 iOS Release') + chalk.gray(' (coming soon)'),
              value: 'ios-release',
              disabled: 'Coming soon',
            },
          ],
          default: 'android-release',
        });

        if (buildType === 'android-release') {
          await buildAndroidRelease();
        } else if (buildType === 'android-release-no-clean') {
          await buildAndroidRelease(true);
        } else if (buildType === 'android-debug') {
          await buildAndroidDebug();
        } else if (buildType === 'android-debug-no-clean') {
          await buildAndroidDebug(true);
        }
      } catch (error) {
        if (isCancellationError(error)) {
          handleCancellation('Build');
          return;
        }
        throw error;
      }
    });

  rnCommand
    .command('build release')
    .alias('br')
    .description(chalk.gray('🚀 Quick Android release build'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'React Native build release',
        'Building Android release',
        buildAndroidRelease,
        true,
      );
      await cmd.execute(...args);
    });

  rnCommand
    .command('build release --no-clean')
    .alias('brnc')
    .description(chalk.gray('🚀 Android release build (skip clean)'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'React Native build release (no clean)',
        'Building Android release without clean',
        () => buildAndroidRelease(true),
        true,
      );
      await cmd.execute(...args);
    });

  rnCommand
    .command('build debug')
    .alias('bd')
    .description(chalk.gray('🔧 Android debug build'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'React Native build debug',
        'Building Android debug',
        buildAndroidDebug,
        true,
      );
      await cmd.execute(...args);
    });

  rnCommand
    .command('build debug --no-clean')
    .alias('bdnc')
    .description(chalk.gray('🔧 Android debug build (skip clean)'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'React Native build debug (no clean)',
        'Building Android debug without clean',
        () => buildAndroidDebug(true),
        true,
      );
      await cmd.execute(...args);
    });

  // Spring Boot commands
  const sbCommand = program
    .command('sb')
    .alias('spring-boot')
    .description(chalk.gray('🍃 Spring Boot microservices tools'));

  sbCommand
    .command('start')
    .description(chalk.gray('🚀 Start all Spring Boot services in order'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Spring Boot start',
        'Starting microservices',
        startSpringBootServices,
        true,
      );
      await cmd.execute(...args);
    });

  sbCommand
    .command('build [mode]')
    .description(chalk.gray('🏗️  Build all Spring Boot services'))
    .action(async (mode, ...args) => {
      const cmd = createEnhancedCommand(
        'Spring Boot build',
        'Building microservices',
        () => buildSpringBootServices(mode),
        true,
      );
      await cmd.execute(...args);
    });

  program
    .command('gen')
    .alias('g')
    .description(chalk.gray('⚡ Run all configured generators'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Generators', 'Running all generators', gen, true);
      await cmd.execute(...args);
    });

  program
    .command('commit')
    .description(chalk.gray('🔄 Auto-commit project-specific files'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Git auto commit',
        'Committing project-specific files',
        gitAutoCommit,
        true,
      );
      await cmd.execute(...args);
    });

  const gitCommand = program.command('git').description(chalk.gray('🔧 Git configuration tools'));

  gitCommand
    .command('fix')
    .description(chalk.gray('🔧 Fix git core.ignorecase configuration'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Git configuration fix',
        'Fixing git ignorecase settings',
        gitFix,
      );
      await cmd.execute(...args);
    });

  gitCommand
    .command('ac')
    .description(chalk.gray('📝 Add all changes and commit'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Git add & commit',
        'Staging and committing changes',
        gitAddCommit,
      );
      await cmd.execute(...args);
    });

  gitCommand
    .command('acp')
    .description(chalk.gray('🚀 Add, commit, and push all changes'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Git add, commit & push',
        'Staging, committing, and pushing changes',
        gitAddCommitPush,
      );
      await cmd.execute(...args);
    });

  const s2cCommand = program.command('s2c').description(chalk.gray('🔧 S2C git tools'));

  s2cCommand
    .command('fix')
    .description(chalk.gray('🔧 Fix s2c ignore and untrack file_details.json'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'S2C fix',
        'Fixing s2c ignore rules and removing tracked file_details.json',
        gitS2CFix,
      );
      await cmd.execute(...args);
    });

  gitCommand
    .command('commit')
    .description(chalk.gray('🔄 Auto-commit project-specific files'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Git auto commit',
        'Committing project-specific files',
        gitAutoCommit,
        true,
      );
      await cmd.execute(...args);
    });

  // Database commands (only for node-express projects)
  const dbCommand = program.command('db').description(chalk.gray('🗃️ Database management tools'));

  dbCommand
    .command('status')
    .description(
      chalk.gray(
        '🔍 MySQL: each migration applied, pending, edited or unknown; others: connectivity',
      ),
    )
    .option('--target <target>', 'local, uat or prod', 'local')
    .action(async (...args) => {
      const isMysql = readConfig()?.database?.dbType === 'mysql';
      const cmd = createEnhancedCommand(
        'Database status',
        'Checking the database',
        isMysql ? dbMigrationStatus : dbStatus,
        true,
      );
      await cmd.execute(...args);
    });

  dbCommand
    .command('check')
    .description(
      chalk.gray('🧾 Migration rules: lock, frozen files, numbering, destructive markers'),
    )
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migration check', 'Checking migrations', dbCheck, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('lock')
    .description(chalk.gray('🔒 Write migrations.lock; refuses to change files that ran on prod'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migration lock', 'Hashing migrations', dbLock, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('baseline')
    .description(
      chalk.gray('📌 Create _dc_schema_migrations and record v1..vN without running them'),
    )
    .requiredOption('--up-to <version>', 'Last version the database already has, e.g. v6')
    .option('--target <target>', 'local, uat or prod', 'local')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migration baseline', 'Baselining', dbBaseline, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('record <version>')
    .description(chalk.gray('✍️ Record a migration that was finished by hand, or undone'))
    .option('--undone', 'Nothing of the failed migration is left in the database')
    .option('--target <target>', 'local, uat or prod', 'local')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migration record', 'Recording', dbRecord, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('migrate')
    .description(chalk.gray('🚚 Apply pending migrations in order (uat and prod: backup first)'))
    .option('--target <target>', 'local, uat or prod', 'local')
    .option('--allow-out-of-order', 'Local and uat: apply files below the highest applied version')
    .option('--patch', 'Prod: only the patches of its last version')
    .option('--dry-run', 'Show what would run; needs only read rights')
    .option('--update-file <file>', 'Your own catch-up SQL for changed drafts')
    .option('--approved <plan>', 'Run only if the plan is still this one')
    .option('--no-backup', 'Uat: rely on the backups of the database host')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migrate', 'Migrating', dbMigrate, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('clone <source>')
    .description(
      chalk.gray("🧬 Rebuild local from the files at uat's versions, copy uat's rows, mask"),
    )
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Clone', 'Cloning', dbClone, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('verify')
    .description(chalk.gray('✅ Fail unless everything ran and the structure matches'))
    .option('--target <target>', 'local, uat or prod', 'local')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Migration verify', 'Verifying', dbVerify, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('new <name>')
    .description(chalk.gray('🆕 Create the next migration file'))
    .option('--patch', 'An urgent fix for prod, numbered after its last version')
    .action(async (name, options, ...args) => {
      const create = async () => dbNew(name, options);
      const cmd = createEnhancedCommand('New migration', 'Creating', create, true);
      await cmd.execute(options, ...args);
    });

  dbCommand
    .command('trial')
    .description(chalk.gray('🧪 Run the pending migrations on a throwaway copy with all rows'))
    .option('--target <target>', 'local, uat or prod', 'uat')
    .option('--from-backup <file>', 'Copy a dk db backup instead of the database')
    .option('--patch', 'Prod: only the patches of its last version')
    .option('--update-file <file>', 'Your own catch-up SQL for changed drafts')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Trial', 'Trying', dbTrial, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('diff')
    .description(chalk.gray('🔍 Compare a database with its migrations, or with another one'))
    .option('--target <target>', 'local, uat or prod', 'uat')
    .option('--with <target>', 'The other database')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Database diff', 'Comparing', dbDiff, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('build')
    .description(chalk.gray('🏗️ Run every migration in an empty throwaway database, for checks'))
    .option('--run <command>', 'A command to run while that database exists, with its URL')
    .option('--target <target>', 'Whose files to include: uat or prod', 'prod')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Clean build', 'Building', dbBuild, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('reset')
    .description(chalk.gray('♻️ Empty the local database and build it from the files'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Reset', 'Resetting', dbReset, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('seed')
    .description(chalk.gray('🌱 Run database/seeds/<target>; never on prod'))
    .option('--target <target>', 'local or uat', 'local')
    .option('--check', 'Only check that the seeds can run twice, on a throwaway database')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Seed', 'Seeding', dbSeed, true);
      await cmd.execute(...args);
    });

  // Database dump commands
  const dumpCommand = dbCommand
    .command('dump')
    .description(chalk.gray('💾 Database backup operations'));

  dumpCommand
    .command('create')
    .description(chalk.gray('📦 Create database backup'))
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Database dump create',
        'Creating database backup',
        dbDumpCreate,
        true,
      );
      await cmd.execute(...args);
    });

  dumpCommand
    .command('apply [version]')
    .description(chalk.gray('📥 Apply database dump'))
    .action(async (version, ...args) => {
      const cmd = createEnhancedCommand(
        'Database dump apply',
        'Applying database dump',
        dbDumpApply,
        true,
      );
      await cmd.execute({ version }, ...args);
    });

  dbCommand
    .command('backup')
    .description(chalk.gray('💾 Gzipped backup with a manifest, saved in DK_BACKUP_DIR'))
    .option('--target <target>', 'local, uat or prod', 'local')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Database backup', 'Backing up', dbBackup, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('backup-verify <file>')
    .description(
      chalk.gray('🔎 Check a backup file; --restore also loads it into a throwaway MySQL'),
    )
    .option('--restore', 'Restore into a throwaway Docker MySQL and compare row counts')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Backup check', 'Checking backup', dbBackupVerify, true);
      await cmd.execute(...args);
    });

  dbCommand
    .command('restore <file>')
    .description(chalk.gray('📥 Replace a database with a backup, then compare row counts'))
    .option('--target <target>', 'local, uat or prod', 'local')
    .option('--force-target', 'Required to restore into uat or prod')
    .action(async (...args) => {
      const cmd = createEnhancedCommand('Database restore', 'Restoring', dbRestore, true);
      await cmd.execute(...args);
    });

  // Database drop commands
  const dropCommand = dbCommand
    .command('drop')
    .description(chalk.gray('🗑️ Database destructive operations'));

  dropCommand
    .command('all-tables')
    .description(chalk.gray('⚠️ Drop all tables (DANGEROUS)'))
    .option('--force', 'Skip confirmation prompts (DANGEROUS)')
    .action(async (...args) => {
      const cmd = createEnhancedCommand(
        'Database drop all tables',
        'Dropping all database tables',
        dbDropAllTables,
        true,
      );
      await cmd.execute(...args);
    });

  // Add help enhancement
  program.on('--help', () => {
    console.log('\n');
    console.log(
      createBox(
        `${gradientString('blue', 'cyan')('💡 Pro Tips')}\n${chalk.gray('• Quick: ')}${chalk.cyan(
          'dk c',
        )}${chalk.gray(', ')}${chalk.cyan('dk dr')}\n${chalk.gray('• Dev: ')}${chalk.cyan(
          'dk dev',
        )}\n${chalk.gray('• Deploy: ')}${chalk.cyan('dk d dev')}\n${chalk.gray(
          '• Release: ',
        )}${chalk.cyan('dk release')}\n${chalk.gray('• RN Release: ')}${chalk.cyan(
          'dk rn br',
        )}\n${chalk.gray('• RN Debug: ')}${chalk.cyan('dk rn bd')}\n${chalk.gray(
          '• No Clean: ',
        )}${chalk.cyan('dk rn brnc')}\n${chalk.gray('• Spring Boot: ')}${chalk.cyan(
          'dk sb start',
        )}\n${chalk.gray('• Generators: ')}${chalk.cyan('dk gen')}\n${chalk.gray(
          '• Git Fix: ',
        )}${chalk.cyan('dk git fix')}\n${chalk.gray('• S2C Fix: ')}${chalk.cyan(
          'dk s2c fix',
        )}\n${chalk.gray('• Git Add & Commit: ')}${chalk.cyan('dk git ac')}\n${chalk.gray(
          '• Git Add, Commit & Push: ',
        )}${chalk.cyan('dk git acp')}\n${chalk.gray('• DB Status: ')}${chalk.cyan(
          'dk db status',
        )}\n${chalk.gray('• DB Dump: ')}${chalk.cyan('dk db dump create')}\n${chalk.gray(
          '• Help: ',
        )}${chalk.cyan('dk --help')}`,
        'blue',
      ),
    );
  });

  // Show interactive menu if no command provided
  if (!process.argv.slice(2).length) {
    await showInteractiveMenu(projectMode);
    return;
  }

  program.parse(process.argv);
}

// Interactive menu when no command is provided
async function showInteractiveMenu(projectMode: boolean) {
  const standaloneCommands = [
    {
      name: '1. 🚀 Init - Initialize project configuration',
      value: 'init',
      command: 'init',
    },
    {
      name: '2. 💼 Workspace - Manage workspaces',
      value: 'workspace',
      command: 'workspace',
    },
    {
      name: '3. 🩺 Doctor - System health check',
      value: 'doctor',
      command: 'doctor',
    },
    {
      name: '4. 🔧 Git Fix - Fix git configuration',
      value: 'git:fix',
      command: 'git fix',
    },
    {
      name: '5. 🔧 S2C Fix - Ignore s2c file_details.json',
      value: 's2c:fix',
      command: 's2c fix',
    },
    {
      name: '6. 📝 Git Add & Commit - Stage and commit',
      value: 'git:ac',
      command: 'git ac',
    },
    {
      name: '7. 🚀 Git Add, Commit & Push',
      value: 'git:acp',
      command: 'git acp',
    },
    {
      name: '7. ❓ Help - Show all commands',
      value: 'help',
      command: '--help',
    },
    { name: '8. ❌ Exit', value: 'exit', command: null },
  ];

  const projectCommands = [
    {
      name: '1. 🧹 Clean - Clean temporary files',
      value: 'clean',
      command: 'clean',
    },
    {
      name: '2. 🚀 Dev - Start development server',
      value: 'dev',
      command: 'dev',
    },
    {
      name: '3. 🚀 Deploy - Deploy application',
      value: 'deploy',
      command: 'deploy',
    },
    {
      name: '4. 📦 Release - Release npm package',
      value: 'release',
      command: 'release',
    },
    {
      name: '3. 🚀 Clone - start cloning',
      value: 'clone',
      command: 'Clone',
    },
    {
      name: '3. 📱 React Native Build',
      value: 'rn:build',
      command: 'rn build',
    },
    {
      name: '4. 🍃 Spring Boot - Start services',
      value: 'sb:start',
      command: 'sb start',
    },
    { name: '5. ⚡ Generators - Run generators', value: 'gen', command: 'gen' },
    {
      name: '6. 🔄 Commit - Auto-commit files',
      value: 'commit',
      command: 'commit',
    },
    { name: '7. 🗃️ Database Status', value: 'db:status', command: 'db status' },
    {
      name: '8. 💾 Database Dump',
      value: 'db:dump',
      command: 'db dump create',
    },
    {
      name: '9. 🩺 Doctor - System health check',
      value: 'doctor',
      command: 'doctor',
    },
    { name: '10. 📝 Git Add & Commit', value: 'git:ac', command: 'git ac' },
    {
      name: '11. 🔧 S2C Fix - Ignore s2c file_details.json',
      value: 's2c:fix',
      command: 's2c fix',
    },
    {
      name: '12. 🚀 Git Add, Commit & Push',
      value: 'git:acp',
      command: 'git acp',
    },
    {
      name: '13. ❓ Help - Show all commands',
      value: 'help',
      command: '--help',
    },
    { name: '13. ❌ Exit', value: 'exit', command: null },
  ];

  const choices = projectMode ? projectCommands : standaloneCommands;

  try {
    const { selectedCommand } = await inquirer.prompt({
      type: 'list',
      name: 'selectedCommand',
      message: chalk.bold('🎯 Select a command to run:'),
      choices,
      pageSize: 15,
      loop: false,
    });

    if (selectedCommand === 'exit') {
      console.log(gradientString('yellow', 'orange')('👋 Thanks for using DK! See you soon! ✨'));
      process.exit(0);
    }

    const selected = choices.find((c) => c.value === selectedCommand);
    if (selected?.command) {
      console.log(chalk.cyan(`\n▶ Running: dk ${selected.command}\n`));
      await executeCommand(selected.command, projectMode);
    }
  } catch (error) {
    if (isCancellationError(error)) {
      console.log(gradientString('yellow', 'orange')('\n👋 Thanks for using DK! See you soon! ✨'));
      process.exit(0);
    }
    throw error;
  }
}

// Execute the selected command directly
async function executeCommand(commandStr: string, projectMode: boolean) {
  const parts = commandStr.split(' ');
  const mainCmd = parts[0];
  const subCmd = parts[1];

  switch (mainCmd) {
    case 'init':
      await runInit();
      break;
    case 'clean':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await clean();
      break;
    case 'clone':
      const { reposUrl } = await inquirer.prompt({
        type: 'input',
        name: 'reposUrl',
        message: chalk.bold('🔗 Enter repository URL :'),
      });
      await clone(reposUrl);

      break;
    case 'dev':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await dev();
      break;
    case 'doctor':
      await doctor();
      break;
    case 'workspace':
      await workspace();
      break;
    case 'deploy':
      if (!projectMode) {
        showProjectModeRequired();
      }
      // Show deploy menu
      const { environment } = await inquirer.prompt({
        type: 'list',
        name: 'environment',
        message: chalk.bold('🎯 Select environment:'),
        choices: [
          {
            name: chalk.green('🔧 Development') + chalk.gray(' (quick deploy)'),
            value: 'dev',
          },
          {
            name: chalk.red('🏭 Production') + chalk.gray(' (full pipeline)'),
            value: 'prod',
          },
        ],
      });
      if (environment === 'dev') {
        await deployUat();
      } else {
        await deployProd();
      }
      break;
    case 'release':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await releaseNpmPackage();
      break;
    case 'rn':
      if (!projectMode) {
        showProjectModeRequired();
      }
      // Show RN build menu
      const { buildType } = await inquirer.prompt({
        type: 'list',
        name: 'buildType',
        message: chalk.bold('🎯 Select build type:'),
        choices: [
          {
            name: chalk.green('🤖 Android Release (with clean)'),
            value: 'release',
          },
          {
            name: chalk.green('🤖 Android Release (skip clean)'),
            value: 'release-nc',
          },
          {
            name: chalk.yellow('🔧 Android Debug (with clean)'),
            value: 'debug',
          },
          {
            name: chalk.yellow('🔧 Android Debug (skip clean)'),
            value: 'debug-nc',
          },
        ],
      });
      if (buildType === 'release') {
        await buildAndroidRelease();
      } else if (buildType === 'release-nc') {
        await buildAndroidRelease(true);
      } else if (buildType === 'debug') {
        await buildAndroidDebug();
      } else if (buildType === 'debug-nc') {
        await buildAndroidDebug(true);
      }
      break;
    case 'sb':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await startSpringBootServices();
      break;
    case 'gen':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await gen();
      break;
    case 'commit':
      if (!projectMode) {
        showProjectModeRequired();
      }
      await gitAutoCommit();
      break;
    case 'git':
      if (subCmd === 'fix') {
        await gitFix();
      } else if (subCmd === 'ac') {
        await gitAddCommit();
      } else if (subCmd === 'acp') {
        await gitAddCommitPush();
      }
      break;
    case 'db':
      if (!projectMode) {
        showProjectModeRequired();
      }
      if (subCmd === 'status') {
        await dbStatus();
      } else if (parts[1] === 'dump' && parts[2] === 'create') {
        await dbDumpCreate();
      }
      break;
    case '--help':
      process.argv = ['node', 'dk', '--help'];
      await main();
      break;
    default:
      break;
  }
}

// Run the main function
main().catch(console.error);
