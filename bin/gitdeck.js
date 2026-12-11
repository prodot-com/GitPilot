#!/usr/bin/env node
'use strict';

/**
 * GitDeck CLI — run push / pull / fetch / sync across every git repository
 * found under the current folder. Also published to npm as `gitdeck`.
 */

const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const path = require('node:path');

const VERSION = '0.1.0';
const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'vendor', 'dist', 'out',
  'build', 'target', 'coverage', '.next', '.nuxt', '.cache', '.venv', 'venv', 'env',
  '__pycache__', '.idea', '.gradle', 'Pods', 'DerivedData',
]);

const HELP = `
GitDeck ${VERSION} — multi-repo git management

Usage:
  gitdeck <command> [options] [-- git-args...]

Commands:
  status            Show branch, ahead/behind and change counts
  fetch             Fetch all remotes in every repository
  pull              Pull every repository
  push              Push every repository
  sync              Pull then push every repository
  log [count]       Show a compact log for every repository
  exec <args...>    Run an arbitrary git command in every repository
  help              Show this help

Options:
  -C, --cwd <dir>       Start directory (default: current directory)
  -d, --depth <n>       How deep to scan for nested repos (default: 2)
      --include-clean   Also show repositories with no changes in status
      --json            Machine-readable JSON output
      --no-color        Disable colors
  -h, --help            Show this help
  -v, --version         Print version

Examples:
  gitdeck status
  gitdeck pull
  gitdeck sync --json
  gitdeck exec -- log --oneline -5
  gitdeck status -C C:\\Projects -d 3
`;

function parseArgs(argv) {
  const options = { cwd: process.cwd(), depth: 2, json: false, color: true, includeClean: false, command: undefined, rest: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      options.rest.push(...argv.slice(i + 1));
      break;
    }
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      case '-C':
      case '--cwd':
        options.cwd = argv[++i] || options.cwd;
        break;
      case '-d':
      case '--depth':
        options.depth = Number(argv[++i]);
        break;
      case '--json':
        options.json = true;
        options.color = false;
        break;
      case '--no-color':
        options.color = false;
        break;
      case '--include-clean':
        options.includeClean = true;
        break;
      default:
        positional.push(arg);
    }
  }
  options.command = positional.shift();
  options.rest = [...positional, ...options.rest];
  if (!Number.isFinite(options.depth) || options.depth < 0) {
    options.depth = 2;
  }
  options.color = options.color && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  return options;
}

const color = (options, code, text) => (options.color ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = (options, text) => color(options, '1', text);
const dim = (options, text) => color(options, '2', text);
const green = (options, text) => color(options, '32', text);
const red = (options, text) => color(options, '31', text);
const yellow = (options, text) => color(options, '33', text);
const cyan = (options, text) => color(options, '36', text);

function run(args, cwd, timeout = 120000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GCM_INTERACTIVE: 'never' },
      },
      (error, stdout, stderr) => {
        let code = 0;
        if (error) {
          const candidate = error.code;
          code = typeof candidate === 'number' ? candidate : 1;
          if (error.killed) {
            code = 124;
          }
        }
        resolve({ stdout: stdout || '', stderr: stderr || '', code });
      },
    );
  });
}

async function isValidRepo(dir) {
  try {
    const stat = await fsp.stat(path.join(dir, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

async function scan(dir, depth, found) {
  if (await isValidRepo(dir)) {
    found.set(normalize(dir), path.resolve(dir));
    // Keep scanning for nested repositories within the depth budget.
  }
  if (depth <= 0) {
    return;
  }
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      continue;
    }
    await scan(path.join(dir, entry.name), depth - 1, found);
  }
}

function normalize(dir) {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function discover(cwd, depth) {
  const found = new Map();
  const absolute = path.resolve(cwd);
  // Adopt the enclosing repository when the start folder is inside one.
  const top = await run(['rev-parse', '--show-toplevel'], absolute, 10000);
  if (top.code === 0 && top.stdout.trim()) {
    found.set(normalize(top.stdout.trim()), path.resolve(top.stdout.trim()));
  }
  await scan(absolute, depth, found);
  return [...found.values()];
}

function parseStatus(raw) {
  const result = { branch: '(unknown)', detached: false, upstream: undefined, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, stash: 0 };
  for (const line of raw.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      if (value === '(detached)') {
        result.detached = true;
        result.branch = 'detached HEAD';
      } else {
        result.branch = value;
      }
    } else if (line.startsWith('# branch.upstream ')) {
      result.upstream = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        result.ahead = Number(match[1]);
        result.behind = Number(match[2]);
      }
    } else if (line.startsWith('# stash ')) {
      result.stash = Number(line.slice('# stash '.length).trim()) || 0;
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.split(' ')[1] || '..';
      if (xy[0] !== '.' && xy[0] !== ' ') result.staged++;
      if (xy[1] !== '.' && xy[1] !== ' ') result.unstaged++;
    } else if (line.startsWith('u ')) {
      result.conflicts++;
    } else if (line.startsWith('? ')) {
      result.untracked++;
    }
  }
  return result;
}

async function statusOf(repo) {
  const result = await run(['status', '--porcelain=v2', '--branch', '--show-stash'], repo);
  if (result.code !== 0) {
    return { error: (result.stderr || result.stdout).trim() || `git exited with ${result.code}` };
  }
  return parseStatus(result.stdout);
}

function describe(status) {
  const parts = [status.branch];
  if (status.ahead) parts.push(`↑${status.ahead}`);
  if (status.behind) parts.push(`↓${status.behind}`);
  const changes = status.staged + status.unstaged + status.untracked + status.conflicts;
  if (changes) parts.push(`${changes} change${changes === 1 ? '' : 's'}`);
  if (status.stash) parts.push(`${status.stash} stash`);
  return parts.join('  ');
}

async function printStatus(repos, options) {
  const rows = [];
  for (const repo of repos) {
    rows.push({ name: path.basename(repo) || repo, root: repo, ...(await statusOf(repo)) });
  }

  if (options.json) {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return rows;
  }

  const interesting = options.includeClean ? rows : rows.filter((row) => row.error || row.staged + row.unstaged + row.untracked + row.conflicts > 0);
  const show = interesting.length ? interesting : rows;
  process.stdout.write(bold(options, `GitDeck — ${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'}`) + '\n\n');
  for (const row of show) {
    if (row.error) {
      process.stdout.write(`${red(options, '✗')} ${bold(options, row.name)}  ${dim(options, row.root)}\n    ${red(options, row.error)}\n`);
      continue;
    }
    const changes = row.staged + row.unstaged + row.untracked + row.conflicts;
    const marker = changes ? yellow(options, '●') : green(options, '✓');
    process.stdout.write(`${marker} ${bold(options, row.name)}  ${cyan(options, describe(row))}\n   ${dim(options, row.root)}\n`);
  }
  process.stdout.write(`\n${dim(options, 'Use "gitdeck pull|push|fetch|sync" to update every repository.')}\n`);
  return rows;
}

async function pushRepo(repo) {
  const status = await statusOf(repo);
  if (status.error) {
    return { code: 1, stdout: '', stderr: status.error };
  }
  if (status.detached) {
    return { code: 1, stdout: '', stderr: 'HEAD is detached. Switch to a branch before pushing.' };
  }
  if (status.upstream) {
    return run(['push'], repo);
  }
  const remotes = await run(['remote'], repo);
  const names = remotes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const remote = names.includes('origin') ? 'origin' : names[0];
  if (!remote) {
    return { code: 1, stdout: '', stderr: 'No remote configured. Add one with: git remote add origin <url>' };
  }
  return run(['push', '--set-upstream', remote, status.branch], repo);
}

async function runForEach(repos, label, action, options) {
  const results = [];
  let failures = 0;
  if (!options.json) {
    process.stdout.write(bold(options, `${label} — ${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'}`) + '\n\n');
  }
  for (const repo of repos) {
    const name = path.basename(repo) || repo;
    if (!options.json) {
      process.stdout.write(`${cyan(options, '→')} ${name} ${dim(options, repo)}\n`);
    }
    const result = await action(repo);
    if (!options.json) {
      if (result.code === 0) {
        process.stdout.write(`  ${green(options, '✓')} ${dim(options, 'ok')}\n`);
      } else {
        const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(0, 4).join('\n  ');
        process.stdout.write(`  ${red(options, '✗')} ${red(options, `exit ${result.code}`)}\n  ${red(options, detail)}\n`);
      }
    }
    if (result.code !== 0) {
      failures++;
    }
    results.push({ repo, name, code: result.code, stdout: result.stdout, stderr: result.stderr });
  }

  if (options.json) {
    process.stdout.write(JSON.stringify({ command: label, total: repos.length, ok: repos.length - failures, failed: failures, results }, null, 2) + '\n');
  } else {
    const summary = failures === 0
      ? green(options, `Done: ${repos.length - failures}/${repos.length} succeeded.`)
      : red(options, `Done: ${repos.length - failures}/${repos.length} succeeded, ${failures} failed.`);
    process.stdout.write(`\n${summary}\n`);
  }
  if (failures > 0) {
    process.exitCode = 1;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.version) {
    process.stdout.write(VERSION + '\n');
    return;
  }

  const command = options.command || 'status';
  const repos = await discover(options.cwd, options.depth);
  if (repos.length === 0) {
    process.stderr.write(`No git repositories found in ${path.resolve(options.cwd)} (depth ${options.depth}).\n`);
    process.exitCode = 1;
    return;
  }

  switch (command) {
    case 'status':
      await printStatus(repos, options);
      break;
    case 'fetch':
      await runForEach(repos, 'Fetching', (repo) => run(['fetch', '--all', '--prune'], repo), options);
      break;
    case 'pull':
      await runForEach(repos, 'Pulling', (repo) => run(['pull', '--ff-only'], repo), options);
      break;
    case 'push':
      await runForEach(repos, 'Pushing', pushRepo, options);
      break;
    case 'sync':
      await runForEach(repos, 'Syncing', async (repo) => {
        const pull = await run(['pull', '--ff-only'], repo);
        if (pull.code !== 0) {
          return pull;
        }
        return pushRepo(repo);
      }, options);
      break;
    case 'log': {
      const count = options.rest[0] || '10';
      await runForEach(repos, 'Log', (repo) => run(['log', '--graph', '--oneline', '--decorate', '-n', String(count)], repo), options);
      break;
    }
    case 'exec':
      if (options.rest.length === 0) {
        process.stderr.write('gitdeck exec requires git arguments, e.g. gitdeck exec -- log --oneline -5\n');
        process.exitCode = 1;
        return;
      }
      await runForEach(repos, 'Git exec', (repo) => run(options.rest, repo), options);
      break;
    case 'help':
      process.stdout.write(HELP);
      break;
    default:
      process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
