'use strict';

/**
 * Runs inside the VS Code extension host (`--extensionTestsPath`).
 * Exercises the compiled extension modules against the opened fixture workspace.
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function requireOut(extensionPath, relative) {
  return require(path.join(extensionPath, 'out', relative));
}

async function run() {
  const extension = vscode.extensions.getExtension('gitdeck.gitdeck-vscode');
  assert.ok(extension, 'GitDeck extension should be discoverable');
  await extension.activate();
  assert.ok(extension.isActive, 'GitDeck extension should activate');

  const { RepoManager } = requireOut(extension.extensionPath, 'git/repos.js');
  const manager = new RepoManager();
  try {
    await manager.refresh(true);
    const repos = manager.all;
    assert.equal(repos.length, 2, `expected 2 repositories, found ${repos.map((repo) => repo.name).join(', ')}`);
    const api = repos.find((repo) => repo.name === 'api');
    const web = repos.find((repo) => repo.name === 'web');
    assert.ok(api && web, 'fixture repositories api and web should be discovered');
    for (const repo of repos) {
      assert.equal(repo.error, undefined, `${repo.name} status should not fail`);
      assert.ok(repo.status.branch, `${repo.name} should report a branch`);
    }

    // Untracked file is picked up and can be staged through the extension command.
    fs.writeFileSync(path.join(api.root, 'untracked.txt'), 'hello');
    await manager.refreshRepo(api);
    assert.equal(api.status.untracked.length, 1, 'untracked file should be detected');

    await vscode.commands.executeCommand('gitdeck.stageAll', api.root);
    const staged = git(api.root, ['diff', '--cached', '--name-only']).trim();
    assert.equal(staged, 'untracked.txt', 'gitdeck.stageAll should stage the untracked file');

    await manager.refreshRepo(api);
    assert.equal(api.status.staged.length, 1, 'staged file should be reported');

    await vscode.commands.executeCommand('gitdeck.unstageAll', api.root);
    await manager.refreshRepo(api);
    assert.equal(api.status.staged.length, 0, 'gitdeck.unstageAll should empty the index');
    assert.equal(api.status.untracked.length, 1, 'untracked file should remain after unstage');

    // Discard a tracked modification without a confirmation dialog.
    await vscode.workspace
      .getConfiguration('gitdeck')
      .update('confirmDestructive', false, vscode.ConfigurationTarget.Global);
    const tracked = path.join(web.root, 'README.md');
    fs.appendFileSync(tracked, '\nchanged by smoke test\n');
    await manager.refreshRepo(web);
    assert.ok(web.status.unstaged.length >= 1, 'tracked modification should be detected');

    await vscode.commands.executeCommand('gitdeck.discard', vscode.Uri.file(tracked));
    const workingTree = fs.readFileSync(tracked, 'utf8');
    assert.ok(!workingTree.includes('changed by smoke test'), 'discard should restore the file');

    // Push and pull through the real upstream configured by the fixture.
    const fixture = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(fixture, 'fixture workspace folder should be open');
    const { bare } = JSON.parse(fs.readFileSync(path.join(fixture, '.gitdeck-test.json'), 'utf8'));

    fs.appendFileSync(path.join(api.root, 'README.md'), '\npushed by smoke test\n');
    git(api.root, ['commit', '-qam', 'push from smoke test']);
    await vscode.commands.executeCommand('gitdeck.push', api.root);
    const pushed = git(bare, ['log', '--format=%s', '-1']).trim();
    assert.equal(pushed, 'push from smoke test', 'gitdeck.push should update the remote');

    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdeck-clone-'));
    try {
      git(os.tmpdir(), ['clone', '-q', bare, clone]);
      fs.appendFileSync(path.join(clone, 'README.md'), '\npulled from smoke test\n');
      git(clone, [
        '-c', 'user.email=gitdeck@example.com',
        '-c', 'user.name=GitDeck Test',
        'commit', '-qam', 'remote commit',
      ]);
      git(clone, ['push', '-q']);
      await vscode.commands.executeCommand('gitdeck.pull', api.root);
      const pulled = fs.readFileSync(path.join(api.root, 'README.md'), 'utf8');
      assert.ok(pulled.includes('pulled from smoke test'), 'gitdeck.pull should bring remote commits in');
    } finally {
      try {
        fs.rmSync(clone, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        /* Windows may keep git object files read-only; the OS temp cleaner will handle it. */
      }
    }
  } finally {
    manager.dispose();
  }
}

module.exports = { run };
