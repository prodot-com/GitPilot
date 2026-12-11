# GitDeck

**Multi-repo Git management for VS Code.** See every repository in your workspace, then push, pull, fetch, commit and run any git command — one repo at a time or **all at once**.

GitDeck ships as a VS Code extension *and* as an npm package with a matching CLI, so the same sync can run from the editor, a terminal or CI.

---

## Features

- **All repositories, one view** — workspace roots, nested folders, monorepos and worktrees are discovered automatically.
- **Source Control integration** — each repository gets its own Source Control panel with a commit box, staged/unstaged groups, gutter quick diff and push/pull/sync buttons.
- **Push / pull / fetch / sync everything** — dedicated `… All` commands with a per-repository progress report.
- **Full git toolbox** — commit, stage, unstage, discard, branches, stash, reset, log, remotes, clone and init.
- **Run any git command** — a command palette entry accepts arbitrary git arguments (`rebase -i`, `tag`, `submodule update`, …) and shows the output in an editor tab.
- **Status bar** — active branch, ahead/behind counters and changed-file count; click to sync.
- **CLI included** — `gitdeck pull`, `gitdeck status`, `gitdeck sync` and more for scripts and CI.

---

## Install

### VS Code / Cursor / VSCodium

Extensions are installed from the marketplace or from a `.vsix` file, not from npm.

```bash
# from the command line
code --install-extension gitdeck-vscode-0.1.0.vsix
```

Or open the Extensions view, click `…` → **Install from VSIX…** and pick the file.
To publish your own build, see [Publishing](#publishing).

### npm CLI

The npm package is called **`gitdeck-vscode`** (the name `gitdeck` was already taken on npm)
and installs the `gitdeck` command:

```bash
npm install -g gitdeck-vscode

gitdeck status
gitdeck pull
gitdeck sync --json
gitdeck exec -- log --oneline -5
```

---

## Usage

Open the **GitDeck** icon in the activity bar. Every repository is listed with its branch, ahead/behind counters and change counts. Expand a repository to see staged, unstaged and untracked files.

Right-click a repository for the full command set, or use the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and type `GitDeck`.

### Multi-repo commands

| Command | What it does |
| --- | --- |
| **GitDeck: Pull All Repositories** | `git pull` in every repository |
| **GitDeck: Push All Repositories** | `git push` in every repository |
| **GitDeck: Fetch All Repositories** | `git fetch --all --prune` in every repository |
| **GitDeck: Sync All Repositories** | pull, then push, in every repository |

Progress is reported per repository. If something fails, GitDeck shows the first error and writes the full log to the **GitDeck** output channel.

### Single-repository commands

- Pull, Push, Fetch, Sync
- Stage All & Commit, Commit & Push
- Stage / Unstage / Discard changes
- Create, switch and delete branches
- Stash and pop
- Show log, Reset (soft/mixed/hard), Add remote
- Open Git terminal, Run Git command
- Clone or initialize a repository

### SCM panel

The built-in Source Control view shows one **GitDeck · repo-name** section per repository with:

- a commit message box (Enter commits staged changes),
- **Changes** and **Staged Changes** groups with stage/unstage/discard actions,
- side-by-side diffs against `HEAD` (or the index for staged files),
- quick diff decorations in the editor gutter,
- pull / push / sync buttons in the SCM title bar.

The panel updates automatically after commands, on save and on a configurable interval.

---

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `gitdeck.scanNestedRepos` | `true` | Discover repositories nested inside workspace folders |
| `gitdeck.scanDepth` | `2` | Directory depth used when scanning for nested repositories |
| `gitdeck.pullStrategy` | `ff-only` | `ff-only`, `rebase` or `merge` |
| `gitdeck.autoRefreshInterval` | `30` | Seconds between background status refreshes (`0` disables) |
| `gitdeck.confirmDestructive` | `true` | Confirm discard, hard reset and branch deletion |
| `gitdeck.networkTimeout` | `180` | Timeout in seconds for network operations |

---

## CLI reference

```
gitdeck <command> [options] [-- git-args...]

Commands
  status            Branch, ahead/behind and change counts
  fetch             Fetch all remotes in every repository
  pull              Pull every repository
  push              Push every repository
  sync              Pull then push every repository
  log [count]       Compact log for every repository
  exec <args...>    Run an arbitrary git command in every repository

Options
  -C, --cwd <dir>       Start directory (default: current directory)
  -d, --depth <n>       Scan depth for nested repositories (default: 2)
      --include-clean   Show repositories without changes in status
      --json            Machine-readable output
      --no-color        Disable ANSI colors
  -h, --help            Help
  -v, --version         Version
```

Examples:

```bash
# check every repo under the current monorepo
gitdeck status

# pull everything, fail the script if any repo fails
gitdeck pull

# audit branch state as JSON in CI
gitdeck status --json > git-state.json

# run an arbitrary command everywhere
gitdeck exec -- branch --show-current
```

---

## How it works

- Git is invoked directly via `child_process.execFile` — no shell, no `node_modules` runtime dependencies, no bundled git binary.
- Status comes from `git status --porcelain=v2 --branch -z`, which is stable across git versions and handles spaces/renames safely.
- Interactive prompts are disabled (`GIT_TERMINAL_PROMPT=0`) so operations never hang. Credential helpers such as Git Credential Manager still run and can open their own UI.
- Diffs use a `gitdeck:` virtual document provider backed by `git show <ref>:<path>`, so the SCM view and the gutter quick diff work without checking anything out.

### Authentication

Use the same credentials git already uses in your terminal:

```bash
git config --global credential.helper manager   # Windows
git config --global credential.helper osxkeychain
```

If a push needs interaction that a helper cannot satisfy, run it from the integrated terminal:

> **GitDeck: Open Git Terminal**

---

## Development

```bash
npm install
npm run compile      # or: npm run watch
npm test             # unit tests for the status parser
npm run test:integration   # launches VS Code and runs the extension host smoke test
npm run package      # builds gitdeck-vscode-<version>.vsix
```

Press `F5` in VS Code to launch an Extension Development Host with GitDeck loaded.

Project layout:

```
src/
  extension.ts        activation, auto-refresh, watchers
  commands.ts         all extension commands
  git/                git process runner, status parser, discovery, repo manager
  scm/                Source Control panels and the git:// content provider
  views/              repositories tree view
  statusBar.ts        status bar controller
bin/gitdeck.js        npm CLI
test/                 parser tests
scripts/make-icon.js  dependency-free PNG icon generator
```

### Publishing

**VS Code Marketplace** (primary distribution for the extension):

```bash
# one-time
npm install -g @vscode/vsce
vsce login <your-publisher-id>

# change "publisher" in package.json to your real publisher id first
npm run package
vsce publish --no-dependencies --allow-missing-repository
```

> `--allow-missing-repository` suppresses the warning about the absent `repository`
> field. Once you push this project to GitHub, add a `repository` entry to
> `package.json` and you can drop the flag.

**npm** (the package + `gitdeck` CLI):

```bash
npm login
npm publish            # publishes "gitdeck-vscode"
```

`package.json` already contains `bin`, `files` and a `prepublishOnly` build step, so `npm publish` compiles TypeScript first and ships only the runtime output, CLI, icons and docs.

> Note: VS Code does not install extensions from npm. Publish the `.vsix` to the Marketplace (or any registry that serves the file) and keep npm for the CLI and tooling. The npm package name is `gitdeck-vscode` because `gitdeck` was already registered on npm; the installed command is still `gitdeck`.

---

## Troubleshooting

- **"No git repositories found"** — increase `gitdeck.scanDepth`, or make sure the folder contains a `.git` directory/file.
- **"dubious ownership"** — git refuses repositories owned by another user; run `git config --global --add safe.directory <path>`.
- **Pull fails on diverged branches** — switch `gitdeck.pullStrategy` from `ff-only` to `rebase` or `merge`.
- **Push fails with no upstream** — GitDeck automatically pushes with `--set-upstream` to `origin` (or the first remote) when a branch has no upstream.
- **Need the raw command output** — every invocation is logged with its exit code in the **GitDeck** output channel (`GitDeck: Show Output`).

---

## License

MIT
