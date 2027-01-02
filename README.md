# 🚀 Development Kit (DK)

> A comprehensive CLI toolkit for modern development workflows - featuring task automation, project cleaning, and developer utilities built with TypeScript.

[![npm version](https://img.shields.io/npm/v/@digicroz/dev-kit.svg)](https://www.npmjs.com/package/@digicroz/dev-kit)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/digicroz/dev-kit.svg)](https://github.com/digicroz/dev-kit/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/digicroz/dev-kit.svg)](https://github.com/digicroz/dev-kit/issues)

## ✨ Features

- 🧹 **Project Cleanup** - Clean temporary files and build artifacts
- 🚀 **Smart Deployment** - Automated deployment workflows with version management
- 🩺 **Health Diagnostics** - System and environment health checks
- ⚡ **Fast & Modern** - Built with TypeScript and optimized for performance
- 🎨 **Beautiful UI** - Rich terminal interface with colors and animations

## 📦 Quick Start

### Option 1: Global Installation (Recommended)

```bash
npm install -g @digicroz/dev-kit
```

After global installation, use `dk` directly from anywhere:

```bash
dk --help
dk doctor
dk clean
```

### Option 2: Local Project Usage

```bash
# Install locally
npm install @digicroz/dev-kit

# Use with npx
npx dk --help
npx dk clean
```

### Option 3: Development Setup

```bash
# Clone and setup for development
git clone https://github.com/digicroz/dev-kit.git
cd dev-kit
npm install
npm run build

# Run your local build (see Local Testing below)
node dist/cli.js --help
```

## 🎯 Quick Commands

Once installed globally, here are the most common commands:

```bash
# Check system health and DK installation
dk doctor

# Clean your project
dk clean

# Deploy to development
dk deploy dev

# Deploy to production (with version management)
dk deploy prod

# Get help
dk --help
```

## 📖 Detailed Usage

### 🧹 `dk clean`

Clean temporary folders and files from your project.

**What it cleans:**

- `node_modules/` directories
- Build artifacts (`dist/`, `build/`)
- Temporary files and caches
- Log files

**Usage:**

```bash
dk clean
```

### 🚀 `dk deploy`

Deployment commands with smart workflows and version management.

#### Deploy to Development

```bash
dk deploy dev
```

- Pushes main branch to dev branch with force
- Quick and simple development deployment

#### Deploy to Production

```bash
dk deploy prod
```

**Comprehensive production workflow:**

- ✅ Pulls latest changes from stable branch
- ✅ Checks for uncommitted changes
- ✅ Ensures you're on the main branch
- ✅ Auto-increments version if needed
- ✅ Creates deployment commit with timestamp
- ✅ Pushes changes to main branch
- ✅ Creates pull request from main to stable
- ✅ Opens PR in browser

### 🤖 `dk claude`

Start Claude Code with the account you pick. The choice applies to that terminal only, so two terminals can use different accounts at the same time, even in the same folder.

```bash
dk claude                         # Pick an account (or add one), then start Claude here
dk claude personal                # Start with that account
dk claude personal -- --continue  # Pass arguments to Claude after --
dk claude remote personal         # Start Remote Control here with that account
dk claude add personal            # Add an account and log in
```

- `default` is your normal login in `~/.claude`. Added accounts live in `~/.dk-claude/accounts/<name>`, which holds their login: keep it private.
- Your global `CLAUDE.md` and your own skills are shared. History, settings, plugins and MCP logins are separate for each account.
- Two sessions in one folder can overwrite each other's edits; use separate git worktrees if both change code.
- Uses `claude` from your PATH, or the copy inside the VS Code extension. macOS is not supported yet.

### 🩺 `dk doctor`

Run comprehensive system and environment diagnostics.

**Checks:**

- DK installation status
- Node.js and npm compatibility
- Git availability and repository status
- Available DK commands
- Current project status

**Usage:**

```bash
dk doctor
```

## ⚙️ Configuration

### Deployment Tracking

DK uses a `deploy.json` file to track deployment history and manage versions:

```json
{
  "last_deploy": "2025-07-05 14:30:00",
  "hash": "abc123def456",
  "version": "1.2.3"
}
```

This file is automatically created and updated during production deployments.

## 🔧 Prerequisites for Production Deployment

Before using `dk deploy prod`, ensure you have:

1. **✅ Git Repository**
   - Must be a git repository
   - Requires `main` and `stable` branches

2. **✅ GitHub CLI**

   ```bash
   # Install GitHub CLI
   npm install -g @github/cli

   # Authenticate
   gh auth login
   ```

3. **✅ Clean Working Directory**
   - No uncommitted changes
   - All changes should be committed

4. **✅ Correct Branch**
   - Must be on `main` branch for production deployment

## 🛠️ Development

### Building the Project

```bash
npm run build      # Build once
npm run dev        # Build and watch for changes
```

### Local Testing

Use `dkl` to run your local build, so it stays separate from the published `dk`.

On Windows, create `dkl.cmd` in a folder on your PATH:

```bat
@node "C:\path\to\dev-kit\dist\cli.js" %*
```

On macOS or Linux, add an alias to your shell profile:

```bash
alias dkl='node "/path/to/dev-kit/dist/cli.js"'
```

Then build and run it from any project:

```bash
npm run build      # In this repo, after each change (or keep npm run dev running)
dkl doctor         # Your local build
dk doctor          # The published version
```

`dkl` runs real commands, so `dkl deploy prod` really deploys. See [LOCAL_DEV.md](LOCAL_DEV.md) for
more detail, including how to test without touching your real config.

### Available Scripts

```bash
npm run build           # Build the project
npm run dev             # Build and watch for changes
npm run clean           # Clean build artifacts
npm run deploy:dev      # Alias for 'dk deploy dev'
npm run deploy:prod     # Alias for 'dk deploy prod'
```

## 🐛 Troubleshooting

### Common Issues

**1. `dk: command not found`**

```bash
# Reinstall globally
npm install -g @digicroz/dev-kit

# Or check if npm global bin is in PATH
npm config get prefix
```

**2. Permission errors on Windows**

```bash
# Run PowerShell as Administrator, then:
npm install -g @digicroz/dev-kit
```

**3. Deploy command fails**

```bash
# Check prerequisites
dk doctor

# Ensure GitHub CLI is authenticated
gh auth status
```

### Getting Help

```bash
# Show help
dk --help

# Run diagnostics
dk doctor

# Check version
dk --version
```

**Need more help?**

- 📖 [Read the full documentation](https://github.com/digicroz/dev-kit#readme)
- 🐛 [Report a bug](https://github.com/digicroz/dev-kit/issues/new)
- 💡 [Request a feature](https://github.com/digicroz/dev-kit/issues/new)
- 💬 [Join discussions](https://github.com/digicroz/dev-kit/discussions)

## 🤝 Contributing

We welcome contributions! Here's how to get started:

1. **Fork the repository**
2. **Clone your fork**
   ```bash
   git clone https://github.com/your-username/dev-kit.git
   cd dev-kit
   ```
3. **Install dependencies**
   ```bash
   npm install
   ```
4. **Make your changes**
5. **Build and test**
   ```bash
   npm run build
   dkl doctor        # Run your local build, see Local Testing above
   ```
6. **Submit a pull request**

### Development Guidelines

- Use TypeScript for all new code
- Follow the existing code style
- Add tests for new features
- Update documentation as needed

## 📄 License

MIT License - see the [LICENSE](LICENSE) file for details.

## 🙏 Acknowledgments

- Built with [TypeScript](https://www.typescriptlang.org/)
- CLI framework powered by [Commander.js](https://github.com/tj/commander.js/)
- Beautiful terminal UI with [Boxen](https://github.com/sindresorhus/boxen) and [Chalk](https://github.com/chalk/chalk)

---

<div align="center">

**Made with ❤️ for developers who love beautiful and efficient tools**

[Report Bug](https://github.com/digicroz/dev-kit/issues) • [Request Feature](https://github.com/digicroz/dev-kit/issues) • [Documentation](https://github.com/digicroz/dev-kit#readme)

</div>

## Database migrations (MySQL)

Migrations are plain SQL files: `v41_add_coupons.sql`, or `v40-patch-1_fix_index.sql` for an urgent fix
that goes ahead of the ones that wait. A file is a draft until its run on prod starts, and frozen after
that. The files of the prod branch (`prodBranch`, by default `stable`) count as frozen.

| Command                                         | What it does                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `dk db new <name> [--patch]`                    | Creates the next file                                                              |
| `dk db lock`, `dk db check`                     | Writes the hashes; checks names, frozen files and risky SQL                        |
| `dk db migrate [--target uat\|prod]`            | Applies what is pending. On local and uat it also brings changed drafts up to date |
| `dk db migrate --dry-run`                       | Shows the plan and its SQL. Needs only read rights                                 |
| `dk db migrate --target prod --approved <plan>` | Runs only if the plan is still the approved one                                    |
| `dk db trial --target <t>`                      | The same run on a throwaway copy with all rows                                     |
| `dk db verify --target <t>`                     | Fails unless everything ran and the structure matches                              |
| `dk db diff [--with <t>]`                       | Compares a database with its migrations, or with another database                  |
| `dk db clone uat`                               | Local becomes a masked copy of uat                                                 |
| `dk db reset`, `dk db build`, `dk db seed`      | Builds local again; a clean build for checks; test rows                            |
| `dk db record vN [--undone]`                    | After a run broke off: says what a person did about it                             |

- No prod database yet: set `"noProd": true` in the `database` part of `dk.config.json`. Nothing is
  frozen, and `migrate --dry-run` and `verify` pass for prod. Remove it once the database exists; dk
  refuses it when a prod URL is set, and a missing URL without it is still an error.
- An empty prod database needs no baseline: `migrate` builds it from the files.
- Renames and changed `INSERT`, `UPDATE` or `DELETE` statements in a draft are never guessed. Give the
  SQL yourself with `--update-file`.
- The first line `-- target: uat` or `-- target: prod` limits a file to one side. It may change rows only.
- What ran is recorded in the table `_dc_schema_migrations`. Before dk 1.3.0 it was `_schema_migrations`:
  `migrate`, `record` and `clone` (local only) rename it and keep every row, and commands that only read
  accept both names. A dk older than 1.3.0 does not find the new name, so update it everywhere first. Do
  not follow its advice to run `baseline`.
- `trial`, `verify`, `diff` and changed drafts need a throwaway MySQL: Docker, or a server in
  `DK_SCRATCH_URL`.
