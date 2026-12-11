'use strict';

/**
 * Launches the installed VS Code with the extension under development and runs
 * test/integration/suite.js inside the extension host.
 *
 * Override the editor binary with VSCODE_EXECUTABLE if needed.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const extensionRoot = path.resolve(__dirname, '..', '..');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdeck-fixture-'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdeck-profile-'));

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function createRepo(name) {
  const repo = path.join(fixture, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'gitdeck@example.com']);
  git(repo, ['config', 'user.name', 'GitDeck Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return repo;
}

function locateEditor() {
  if (process.env.VSCODE_EXECUTABLE) {
    return process.env.VSCODE_EXECUTABLE;
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(process.env.ProgramFiles || '', 'Microsoft VS Code', 'Code.exe'),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (found) {
      return found;
    }
    return 'code';
  }
  return process.platform === 'darwin' ? 'code' : 'code';
}

function cleanup() {
  for (const directory of [fixture, profile]) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function main() {
  const api = createRepo('api');
  createRepo('web');

  // Give api a real upstream so the extension's push/pull commands can be tested.
  const bare = path.join(fixture, '.remotes', 'api.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(fixture, ['init', '--bare', '-q', bare]);
  git(api, ['remote', 'add', 'origin', bare]);
  git(api, ['push', '-q', '-u', 'origin', 'HEAD']);
  fs.writeFileSync(path.join(fixture, '.gitdeck-test.json'), JSON.stringify({ bare }));

  const editor = locateEditor();
  const args = [
    `--extensionDevelopmentPath=${extensionRoot}`,
    `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
    '--disable-extensions',
    '--disable-gpu',
    '--skip-welcome',
    `--user-data-dir=${profile}`,
    `--extensions-dir=${path.join(profile, 'extensions')}`,
    fixture,
  ];

  console.log(`Launching ${editor}`);
  const result = spawnSync(editor, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32' && !editor.toLowerCase().endsWith('.exe'),
  });
  cleanup();
  if (result.error) {
    console.error(`Could not launch VS Code: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main();
