import * as path from 'node:path';
import * as vscode from 'vscode';
import { FileChange, branchLabel, changeCount, statusLetter } from './git/status';
import { Repo, RepoManager } from './git/repos';
import {
  GitError,
  errorMessage,
  networkTimeoutMs,
  runGit,
  runGitOrThrow,
  splitCommandLine,
} from './git/git';
import { log, output } from './logger';
import { ScmManager, buildGitUri } from './scm/scmManager';
import { FileNode, GroupNode, ReposTreeProvider } from './views/reposTree';

export interface CommandDeps {
  manager: RepoManager;
  scm: ScmManager;
  tree: ReposTreeProvider;
}

interface Failure {
  repo: Repo;
  message: string;
}

interface ChangeRef {
  repo: Repo;
  change: FileChange;
}

const LONG_TIMEOUT = 30_000;

export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const register = (id: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, (...args: unknown[]) =>
        handler(args.length <= 1 ? args[0] : args),
      ),
    );
  };

  register('gitdeck.refresh', () => refreshAll(deps));
  register('gitdeck.showOutput', () => output().show());

  register('gitdeck.pull', (arg) => withRepo(deps, arg, 'Pull', (repo) => pullRepo(deps, repo)));
  register('gitdeck.push', (arg) => withRepo(deps, arg, 'Push', (repo) => pushRepo(deps, repo)));
  register('gitdeck.fetch', (arg) => withRepo(deps, arg, 'Fetch', (repo) => fetchRepo(deps, repo)));
  register('gitdeck.sync', (arg) =>
    withRepo(deps, arg, 'Sync', async (repo) => {
      await pullRepo(deps, repo);
      await pushRepo(deps, repo);
    }),
  );

  register('gitdeck.pullAll', () => runForRepos(deps, 'Pull all', deps.manager.all, (repo) => pullRepo(deps, repo)));
  register('gitdeck.pushAll', () => runForRepos(deps, 'Push all', deps.manager.all, (repo) => pushRepo(deps, repo)));
  register('gitdeck.fetchAll', () => runForRepos(deps, 'Fetch all', deps.manager.all, (repo) => fetchRepo(deps, repo)));
  register('gitdeck.syncAll', () =>
    runForRepos(deps, 'Sync all', deps.manager.all, async (repo) => {
      await pullRepo(deps, repo);
      await pushRepo(deps, repo);
    }),
  );

  register('gitdeck.commit', (arg) => commitCommand(deps, arg));
  register('gitdeck.commitAll', (arg) => commitAllCommand(deps, arg, false));
  register('gitdeck.commitAndPush', (arg) => commitAllCommand(deps, arg, true));

  register('gitdeck.stage', (arg) => stageChanges(deps, arg));
  register('gitdeck.unstage', (arg) => unstageChanges(deps, arg));
  register('gitdeck.stageAll', (arg) => withRepo(deps, arg, 'Stage all', (repo) => stageAll(deps, repo)));
  register('gitdeck.unstageAll', (arg) => withRepo(deps, arg, 'Unstage all', (repo) => unstageAll(deps, repo)));
  register('gitdeck.discard', (arg) => discardChanges(deps, arg));
  register('gitdeck.openFile', (arg) => openFile(deps, arg));
  register('gitdeck.openDiff', (arg) => openDiff(deps, arg));

  register('gitdeck.createBranch', (arg) => createBranch(deps, arg));
  register('gitdeck.switchBranch', (arg) => switchBranch(deps, arg));
  register('gitdeck.deleteBranch', (arg) => deleteBranch(deps, arg));

  register('gitdeck.stash', (arg) => stashChanges(deps, arg));
  register('gitdeck.stashPop', (arg) => withRepo(deps, arg, 'Pop stash', (repo) => stashPop(repo)));

  register('gitdeck.log', (arg) => showLog(deps, arg));
  register('gitdeck.reset', (arg) => resetRepo(deps, arg));
  register('gitdeck.addRemote', (arg) => addRemote(deps, arg));
  register('gitdeck.runCommand', (arg) => runCustomCommand(deps, arg));
  register('gitdeck.openTerminal', (arg) => openTerminal(deps, arg));

  register('gitdeck.initRepo', () => initRepo(deps));
  register('gitdeck.cloneRepo', () => cloneRepo(deps));
}

/* ------------------------------------------------------------------ helpers */

function repoFromArg(deps: CommandDeps, arg: unknown): Repo | undefined {
  const candidate = unwrapArgument(arg);
  if (!candidate) {
    return undefined;
  }
  if (typeof candidate === 'string') {
    return deps.manager.findByRoot(candidate) ?? deps.manager.findByPath(candidate);
  }
  if (candidate instanceof vscode.Uri) {
    return candidate.scheme === 'file' ? deps.manager.findByPath(candidate.fsPath) : undefined;
  }
  if (candidate instanceof FileNode || candidate instanceof GroupNode) {
    return candidate.repo;
  }
  const object = candidate as {
    root?: unknown;
    repo?: { root?: unknown };
    resourceUri?: unknown;
    uri?: unknown;
  };
  if (typeof object.root === 'string') {
    return deps.manager.findByRoot(object.root) ?? deps.manager.findByPath(object.root);
  }
  if (object.repo && typeof object.repo.root === 'string') {
    return deps.manager.findByRoot(object.repo.root);
  }
  if (object.resourceUri instanceof vscode.Uri) {
    return deps.manager.findByPath(object.resourceUri.fsPath);
  }
  if (object.uri instanceof vscode.Uri) {
    return deps.manager.findByPath(object.uri.fsPath);
  }
  return undefined;
}

function unwrapArgument(arg: unknown): unknown {
  if (Array.isArray(arg)) {
    for (const item of arg) {
      const found = unwrapArgument(item);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  return arg ?? undefined;
}

async function pickRepo(deps: CommandDeps, arg?: unknown): Promise<Repo | undefined> {
  const direct = repoFromArg(deps, arg);
  if (direct) {
    return direct;
  }
  const repos = deps.manager.all;
  if (repos.length === 0) {
    const action = await vscode.window.showWarningMessage(
      'GitDeck found no git repositories in this workspace.',
      'Clone Repository',
      'Initialize Repository',
    );
    if (action === 'Clone Repository') {
      await vscode.commands.executeCommand('gitdeck.cloneRepo');
    } else if (action === 'Initialize Repository') {
      await vscode.commands.executeCommand('gitdeck.initRepo');
    }
    return undefined;
  }
  if (repos.length === 1) {
    return repos[0];
  }
  const picked = await vscode.window.showQuickPick(
    repos.map((repo) => ({
      label: `$(repo) ${repo.name}`,
      description: `${branchLabel(repo.status)} · ${changeCount(repo.status)} changes`,
      detail: repo.root,
      repo,
    })),
    { placeHolder: 'Select a repository', matchOnDetail: true },
  );
  return picked?.repo;
}

async function refreshAll(deps: CommandDeps): Promise<void> {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'GitDeck: refreshing repositories' },
    () => deps.manager.refresh(true),
  );
  deps.tree.refresh();
}

async function withRepo(
  deps: CommandDeps,
  arg: unknown,
  title: string,
  action: (repo: Repo) => Promise<void>,
): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `GitDeck: ${title}`, cancellable: false },
      () => action(repo),
    );
    vscode.window.setStatusBarMessage(`$(check) ${title}: ${repo.name}`, 4000);
  } catch (error) {
    await reportError(title, repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function reportError(title: string, repo: Repo, error: unknown): Promise<void> {
  const message = errorMessage(error);
  log(`${title} failed in ${repo.name} (${repo.root}): ${message}`);
  if (error instanceof GitError) {
    log(`  command: git ${error.args.join(' ')}`);
  }
  const action = await vscode.window.showErrorMessage(
    `${title} failed in ${repo.name}: ${message}`,
    'Show Output',
  );
  if (action === 'Show Output') {
    output().show();
  }
}

async function runForRepos(
  deps: CommandDeps,
  title: string,
  repos: Repo[],
  action: (repo: Repo) => Promise<void>,
): Promise<void> {
  if (repos.length === 0) {
    vscode.window.showWarningMessage('GitDeck found no git repositories in this workspace.');
    return;
  }
  const failures: Failure[] = [];
  let succeeded = 0;
  let cancelled = false;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `GitDeck: ${title}`,
      cancellable: true,
    },
    async (progress, token) => {
      let index = 0;
      for (const repo of repos) {
        if (token.isCancellationRequested) {
          cancelled = true;
          break;
        }
        index++;
        progress.report({
          message: `${repo.name} (${index}/${repos.length})`,
          increment: 100 / repos.length,
        });
        try {
          await action(repo);
          succeeded++;
        } catch (error) {
          failures.push({ repo, message: errorMessage(error) });
        }
      }
    },
  );

  await deps.manager.refresh();

  if (failures.length > 0) {
    log(`${title} finished with ${failures.length} failure(s):`);
    for (const failure of failures) {
      log(`  ${failure.repo.name}: ${failure.message}`);
    }
    const extra = failures.length > 1 ? ` (+${failures.length - 1} more)` : '';
    const action = await vscode.window.showErrorMessage(
      `${title}: ${succeeded} succeeded, ${failures.length} failed. ${failures[0].repo.name}: ${failures[0].message}${extra}`,
      'Show Output',
    );
    if (action === 'Show Output') {
      output().show();
    }
    return;
  }

  const suffix = cancelled ? ' (cancelled)' : '';
  vscode.window.setStatusBarMessage(
    `$(check) ${title}: ${succeeded} repositor${succeeded === 1 ? 'y' : 'ies'}${suffix}`,
    5000,
  );
}

/* --------------------------------------------------------------- remotes */

async function pullRepo(deps: CommandDeps, repo: Repo): Promise<void> {
  const strategy = vscode.workspace
    .getConfiguration('gitdeck')
    .get<'ff-only' | 'rebase' | 'merge'>('pullStrategy', 'ff-only');
  const args = ['pull'];
  if (strategy === 'ff-only') {
    args.push('--ff-only');
  } else if (strategy === 'rebase') {
    args.push('--rebase');
  } else {
    args.push('--no-rebase');
  }

  if (!repo.status.upstream) {
    const branch = await deps.manager.currentBranch(repo);
    if (!branch) {
      throw new Error('Cannot pull: HEAD is detached and no upstream branch is configured.');
    }
    const remote = (await listRemotes(repo))[0];
    if (!remote) {
      throw new Error('No remote configured. Add a remote first (GitDeck: Add Remote).');
    }
    args.push(remote, branch);
    log(`${repo.name} has no upstream, pulling ${remote}/${branch}`);
  }

  await runGitOrThrow(args, repo.root, networkTimeoutMs());
}

async function pushRepo(deps: CommandDeps, repo: Repo): Promise<void> {
  if (repo.status.detached) {
    throw new Error('Cannot push: HEAD is detached. Switch to a branch first.');
  }
  const branch = await deps.manager.currentBranch(repo);
  if (!branch) {
    throw new Error('Cannot push: no current branch.');
  }
  if (repo.status.upstream) {
    await runGitOrThrow(['push'], repo.root, networkTimeoutMs());
    return;
  }
  const remotes = await listRemotes(repo);
  if (remotes.length === 0) {
    throw new Error('No remote configured. Add a remote first (GitDeck: Add Remote).');
  }
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  await runGitOrThrow(['push', '--set-upstream', remote, branch], repo.root, networkTimeoutMs());
}

async function fetchRepo(_deps: CommandDeps, repo: Repo): Promise<void> {
  await runGitOrThrow(['fetch', '--all', '--prune'], repo.root, networkTimeoutMs());
}

async function listRemotes(repo: Repo): Promise<string[]> {
  const result = await runGit(['remote'], repo.root, 10_000);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/* ------------------------------------------------------------------ commit */

async function commitCommand(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    await deps.manager.refreshRepo(repo);
    let message = deps.scm.messageFor(repo.root).trim();
    if (!message) {
      message = (await promptCommitMessage(repo)) ?? '';
      if (!message) {
        return;
      }
    }

    if (repo.status.conflicts.length > 0) {
      const action = await vscode.window.showWarningMessage(
        `${repo.name} has unresolved merge conflicts. Commit anyway?`,
        { modal: true },
        'Commit Anyway',
      );
      if (action !== 'Commit Anyway') {
        return;
      }
    }

    if (repo.status.staged.length === 0) {
      if (changeCount(repo.status) === 0) {
        vscode.window.showInformationMessage(`${repo.name}: nothing to commit, working tree clean.`);
        return;
      }
      const action = await vscode.window.showWarningMessage(
        `${repo.name}: no staged changes. Stage all changes and commit?`,
        'Stage All & Commit',
      );
      if (action !== 'Stage All & Commit') {
        return;
      }
      await runGitOrThrow(['add', '-A'], repo.root, LONG_TIMEOUT);
    }

    await runGitOrThrow(['commit', '-m', message], repo.root, LONG_TIMEOUT);
    deps.scm.clearMessage(repo.root, deps.scm.messageFor(repo.root));
    const branch = await deps.manager.currentBranch(repo);
    const action = await vscode.window.showInformationMessage(
      `Committed to ${branch ?? 'repository'} in ${repo.name}.`,
      'Push',
    );
    if (action === 'Push') {
      await pushRepo(deps, repo);
    }
  } catch (error) {
    await reportError('Commit', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function commitAllCommand(deps: CommandDeps, arg: unknown, pushAfter: boolean): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    await deps.manager.refreshRepo(repo);
    if (repo.status.conflicts.length > 0) {
      throw new Error('Resolve merge conflicts before committing.');
    }
    if (changeCount(repo.status) === 0) {
      vscode.window.showInformationMessage(`${repo.name}: nothing to commit, working tree clean.`);
      return;
    }
    const message = await promptCommitMessage(repo);
    if (!message) {
      return;
    }
    await runGitOrThrow(['add', '-A'], repo.root, LONG_TIMEOUT);
    await runGitOrThrow(['commit', '-m', message], repo.root, LONG_TIMEOUT);
    deps.scm.clearMessage(repo.root);
    if (pushAfter) {
      await pushRepo(deps, repo);
      vscode.window.setStatusBarMessage(`$(check) Committed and pushed ${repo.name}`, 5000);
    } else {
      const action = await vscode.window.showInformationMessage(
        `Committed to ${repo.name}.`,
        'Push',
      );
      if (action === 'Push') {
        await pushRepo(deps, repo);
      }
    }
  } catch (error) {
    await reportError('Commit', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function promptCommitMessage(repo: Repo): Promise<string | undefined> {
  const branch = branchLabel(repo.status);
  const value = await vscode.window.showInputBox({
    title: `Commit to ${repo.name}`,
    prompt: `Commit message for ${branch}`,
    placeHolder: 'Describe your changes',
    ignoreFocusOut: true,
    validateInput: (input) => (input.trim().length === 0 ? 'A commit message is required' : undefined),
  });
  return value?.trim() || undefined;
}

/* ---------------------------------------------------------------- staging */

function collectChanges(deps: CommandDeps, arg: unknown): ChangeRef[] {
  const refs: ChangeRef[] = [];
  const visit = (value: unknown): void => {
    if (!value) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value instanceof FileNode) {
      refs.push({ repo: value.repo, change: value.change });
      return;
    }
    if (value instanceof GroupNode) {
      value.changes.forEach((change) => refs.push({ repo: value.repo, change }));
      return;
    }
    if (value instanceof vscode.Uri) {
      const repo = deps.manager.findByPath(value.fsPath);
      if (repo && value.scheme === 'file') {
        refs.push({ repo, change: syntheticChange(repo, value.fsPath) });
      }
      return;
    }
    if (typeof value === 'string') {
      const repo = deps.manager.findByPath(value) ?? deps.manager.findByRoot(value);
      if (repo) {
        refs.push({ repo, change: syntheticChange(repo, value) });
      }
      return;
    }
    if (typeof value === 'object') {
      const object = value as {
        repo?: Repo;
        change?: FileChange;
        resourceUri?: vscode.Uri;
        root?: string;
      };
      if (object.repo && object.change) {
        refs.push({ repo: object.repo, change: object.change });
        return;
      }
      if (object.resourceUri instanceof vscode.Uri) {
        const repo = deps.manager.findByPath(object.resourceUri.fsPath);
        if (repo) {
          refs.push({ repo, change: syntheticChange(repo, object.resourceUri.fsPath) });
        }
        return;
      }
      if (typeof object.root === 'string') {
        const repo = deps.manager.findByRoot(object.root);
        if (repo) {
          refs.push({ repo, change: syntheticChange(repo, repo.root) });
        }
      }
    }
  };
  visit(arg);
  return refs;
}

function syntheticChange(repo: Repo, filePath: string): FileChange {
  const relative = path.relative(repo.root, filePath).split(path.sep).join('/');
  const known = findChange(repo, relative);
  if (known) {
    return known;
  }
  return { path: relative, x: 'M', y: 'M', kind: 'unstaged' };
}

function findChange(repo: Repo, relativePath: string): FileChange | undefined {
  const all = [
    ...repo.status.conflicts,
    ...repo.status.staged,
    ...repo.status.unstaged,
    ...repo.status.untracked,
  ];
  return all.find((change) => change.path === relativePath);
}

function groupByRepo(refs: ChangeRef[]): Map<Repo, ChangeRef[]> {
  const grouped = new Map<Repo, ChangeRef[]>();
  for (const ref of refs) {
    const list = grouped.get(ref.repo) ?? [];
    list.push(ref);
    grouped.set(ref.repo, list);
  }
  return grouped;
}

async function stageChanges(deps: CommandDeps, arg: unknown): Promise<void> {
  const refs = collectChanges(deps, arg);
  if (refs.length === 0) {
    vscode.window.showWarningMessage('Select a changed file to stage.');
    return;
  }
  for (const [repo, list] of groupByRepo(refs)) {
    try {
      const paths = list.map((ref) => ref.change.path);
      await runGitOrThrow(['add', '-A', '--', ...paths], repo.root, LONG_TIMEOUT);
    } catch (error) {
      await reportError('Stage', repo, error);
    } finally {
      await deps.manager.refreshRepo(repo).catch(() => undefined);
    }
  }
}

async function unstageChanges(deps: CommandDeps, arg: unknown): Promise<void> {
  const refs = collectChanges(deps, arg);
  if (refs.length === 0) {
    vscode.window.showWarningMessage('Select a staged file to unstage.');
    return;
  }
  for (const [repo, list] of groupByRepo(refs)) {
    try {
      await unstagePaths(deps, repo, list.map((ref) => ref.change.path));
    } catch (error) {
      await reportError('Unstage', repo, error);
    } finally {
      await deps.manager.refreshRepo(repo).catch(() => undefined);
    }
  }
}

async function unstagePaths(deps: CommandDeps, repo: Repo, paths: string[]): Promise<void> {
  if (await deps.manager.hasHead(repo)) {
    await runGitOrThrow(['restore', '--staged', '--', ...paths], repo.root, LONG_TIMEOUT);
    return;
  }
  await runGitOrThrow(['rm', '-r', '--cached', '--', ...paths], repo.root, LONG_TIMEOUT);
}

async function stageAll(deps: CommandDeps, repo: Repo): Promise<void> {
  await deps.manager.refreshRepo(repo);
  if (changeCount(repo.status) === 0) {
    vscode.window.showInformationMessage(`${repo.name}: nothing to stage.`);
    return;
  }
  await runGitOrThrow(['add', '-A'], repo.root, LONG_TIMEOUT);
  await deps.manager.refreshRepo(repo);
}

async function unstageAll(deps: CommandDeps, repo: Repo): Promise<void> {
  await deps.manager.refreshRepo(repo);
  if (repo.status.staged.length === 0) {
    vscode.window.showInformationMessage(`${repo.name}: nothing staged.`);
    return;
  }
  if (await deps.manager.hasHead(repo)) {
    await runGitOrThrow(['reset'], repo.root, LONG_TIMEOUT);
  } else {
    await runGitOrThrow(['rm', '-r', '--cached', '.'], repo.root, LONG_TIMEOUT);
  }
  await deps.manager.refreshRepo(repo);
}

async function discardChanges(deps: CommandDeps, arg: unknown): Promise<void> {
  const refs = collectChanges(deps, arg);
  if (refs.length === 0) {
    vscode.window.showWarningMessage('Select a changed file to discard.');
    return;
  }

  const confirmDestructive = vscode.workspace
    .getConfiguration('gitdeck')
    .get<boolean>('confirmDestructive', true);
  if (confirmDestructive) {
    const label = refs.length === 1 ? `"${refs[0].change.path}"` : `${refs.length} files`;
    const action = await vscode.window.showWarningMessage(
      `Discard all changes in ${label}? This cannot be undone.`,
      { modal: true },
      'Discard',
    );
    if (action !== 'Discard') {
      return;
    }
  }

  for (const [repo, list] of groupByRepo(refs)) {
    try {
      await discardPaths(deps, repo, list.map((ref) => ref.change.path));
    } catch (error) {
      await reportError('Discard', repo, error);
    } finally {
      await deps.manager.refreshRepo(repo).catch(() => undefined);
    }
  }
}

async function discardPaths(deps: CommandDeps, repo: Repo, paths: string[]): Promise<void> {
  const restore: string[] = [];
  const remove: string[] = [];

  // Ask git itself which paths exist in HEAD instead of trusting the cached
  // status; a stale cache must never cause a tracked file to be deleted.
  const trackedInHead = new Set<string>();
  if (await deps.manager.hasHead(repo)) {
    const tree = await runGit(
      ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'HEAD', '--', ...paths],
      repo.root,
      LONG_TIMEOUT,
    );
    if (tree.exitCode === 0) {
      for (const line of tree.stdout.split(/\r?\n/)) {
        if (line.trim()) {
          trackedInHead.add(line.trim().replace(/\\/g, '/'));
        }
      }
    }
  }

  for (const relative of paths) {
    if (trackedInHead.has(relative)) {
      restore.push(relative);
    } else {
      remove.push(relative);
    }
  }

  if (restore.length > 0) {
    const result = await runGit(
      ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...restore],
      repo.root,
      LONG_TIMEOUT,
    );
    if (result.exitCode !== 0) {
      // Fall back to per-file handling so one bad path does not block the rest.
      for (const relative of restore) {
        const single = await runGit(
          ['restore', '--source=HEAD', '--staged', '--worktree', '--', relative],
          repo.root,
          LONG_TIMEOUT,
        );
        if (single.exitCode !== 0) {
          remove.push(relative);
        }
      }
    }
  }

  if (remove.length > 0) {
    await runGit(['rm', '-r', '--cached', '-f', '--', ...remove], repo.root, LONG_TIMEOUT);
    for (const relative of remove) {
      const absolute = path.join(repo.root, relative);
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(absolute), {
          recursive: true,
          useTrash: true,
        });
      } catch {
        /* already gone */
      }
    }
  }
}

/* ------------------------------------------------------------- open files */

async function openFile(deps: CommandDeps, arg: unknown): Promise<void> {
  const refs = collectChanges(deps, arg);
  if (refs.length === 0) {
    vscode.window.showWarningMessage('Select a file to open.');
    return;
  }
  const ref = refs[0];
  const absolute = path.join(ref.repo.root, ref.change.path);
  try {
    await vscode.window.showTextDocument(vscode.Uri.file(absolute), { preview: false });
  } catch {
    vscode.window.showWarningMessage(`File not found: ${ref.change.path} (it may have been deleted).`);
  }
}

async function openDiff(_deps: CommandDeps, arg: unknown): Promise<void> {
  const refs = collectChanges(_deps, arg);
  if (refs.length === 0) {
    vscode.window.showWarningMessage('Select a file to diff.');
    return;
  }
  const { repo, change } = refs[0];
  const absolute = path.join(repo.root, change.path);
  const staged = change.kind === 'staged';
  const original =
    change.kind === 'untracked'
      ? buildGitUri(repo.root, 'EMPTY', absolute)
      : buildGitUri(repo.root, 'HEAD', absolute);
  const modified = staged
    ? buildGitUri(repo.root, ':0', absolute)
    : statusLetter(change) === 'D'
      ? buildGitUri(repo.root, 'EMPTY', absolute)
      : vscode.Uri.file(absolute);
  const title = `${path.posix.basename(change.path)} (${staged ? 'Index' : 'Working Tree'})`;
  await vscode.commands.executeCommand('vscode.diff', original, modified, title);
}

/* ---------------------------------------------------------------- branches */

async function createBranch(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const name = await vscode.window.showInputBox({
    title: `Create branch in ${repo.name}`,
    prompt: 'New branch name',
    placeHolder: 'feature/my-change',
    ignoreFocusOut: true,
    validateInput: (value) => validateBranchName(value),
  });
  if (!name) {
    return;
  }
  try {
    await runGitOrThrow(['switch', '-c', name.trim()], repo.root, LONG_TIMEOUT);
    vscode.window.setStatusBarMessage(`$(git-branch) Switched to ${name.trim()}`, 5000);
  } catch (error) {
    await reportError('Create branch', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function switchBranch(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    const branches = await listBranches(repo);
    const current = repo.status.branch;
    const picked = await vscode.window.showQuickPick(
      branches.map((branch) => ({
        label: `${branch === current ? '$(check) ' : '$(git-branch) '}${branch}`,
        description: branch === current ? 'current' : undefined,
        branch,
      })),
      { placeHolder: 'Switch branch', matchOnDescription: true },
    );
    if (!picked || picked.branch === current) {
      return;
    }
    await runGitOrThrow(['switch', picked.branch], repo.root, LONG_TIMEOUT);
    vscode.window.setStatusBarMessage(`$(git-branch) Switched to ${picked.branch}`, 5000);
  } catch (error) {
    await reportError('Switch branch', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function deleteBranch(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    const branches = (await listBranches(repo)).filter((branch) => branch !== repo.status.branch);
    if (branches.length === 0) {
      vscode.window.showInformationMessage(`${repo.name}: no other local branches to delete.`);
      return;
    }
    const picked = await vscode.window.showQuickPick(branches, {
      placeHolder: 'Delete branch',
    });
    if (!picked) {
      return;
    }
    const confirm = vscode.workspace
      .getConfiguration('gitdeck')
      .get<boolean>('confirmDestructive', true);
    if (confirm) {
      const action = await vscode.window.showWarningMessage(
        `Delete branch "${picked}"?`,
        { modal: true },
        'Delete',
      );
      if (action !== 'Delete') {
        return;
      }
    }
    const result = await runGit(['branch', '-d', picked], repo.root, LONG_TIMEOUT);
    if (result.exitCode !== 0) {
      const force = await vscode.window.showWarningMessage(
        `Branch "${picked}" is not fully merged. Delete it anyway?`,
        { modal: true },
        'Force Delete',
      );
      if (force !== 'Force Delete') {
        return;
      }
      await runGitOrThrow(['branch', '-D', picked], repo.root, LONG_TIMEOUT);
    }
    vscode.window.setStatusBarMessage(`$(trash) Deleted branch ${picked}`, 4000);
  } catch (error) {
    await reportError('Delete branch', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function listBranches(repo: Repo): Promise<string[]> {
  const result = await runGit(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
    repo.root,
    10_000,
  );
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

function validateBranchName(value: string): string | undefined {
  const name = value.trim();
  if (!name) {
    return 'Branch name is required';
  }
  if (name.startsWith('-')) {
    return 'Branch name cannot start with "-"';
  }
  if (/[\s~^:?*\[\\]/.test(name) || name.includes('..') || name.endsWith('/') || name.endsWith('.lock')) {
    return 'That is not a valid branch name';
  }
  return undefined;
}

/* ------------------------------------------------------------------ stash */

async function stashChanges(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  try {
    await deps.manager.refreshRepo(repo);
    if (changeCount(repo.status) === 0) {
      vscode.window.showInformationMessage(`${repo.name}: nothing to stash.`);
      return;
    }
    const message = await vscode.window.showInputBox({
      title: `Stash changes in ${repo.name}`,
      prompt: 'Optional stash message',
      placeHolder: `WIP on ${branchLabel(repo.status)}`,
      ignoreFocusOut: true,
    });
    if (message === undefined) {
      return;
    }
    const args = ['stash', 'push', '--include-untracked'];
    if (message.trim()) {
      args.push('-m', message.trim());
    }
    await runGitOrThrow(args, repo.root, LONG_TIMEOUT);
    vscode.window.setStatusBarMessage(`$(archive) Stashed changes in ${repo.name}`, 4000);
  } catch (error) {
    await reportError('Stash', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function stashPop(repo: Repo): Promise<void> {
  if (repo.status.stashCount === 0) {
    vscode.window.showInformationMessage(`${repo.name}: no stash entries.`);
    return;
  }
  await runGitOrThrow(['stash', 'pop'], repo.root, LONG_TIMEOUT);
}

/* ------------------------------------------------------------------- misc */

async function showLog(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const result = await runGit(
    [
      'log',
      '--graph',
      '--date=short',
      '--pretty=format:%h  %ad  %d %s  (%an)',
      '-n',
      '150',
    ],
    repo.root,
    LONG_TIMEOUT,
  );
  const content =
    result.exitCode === 0
      ? `# ${repo.name} — ${branchLabel(repo.status)}\n\n${result.stdout}`
      : `# git log failed in ${repo.name}\n\n${result.stderr || result.stdout}`;
  await showText(content);
}

async function resetRepo(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const mode = await vscode.window.showQuickPick(
    [
      { label: 'Soft', description: 'Keep changes staged', mode: 'soft' },
      { label: 'Mixed', description: 'Keep changes in the working tree (default)', mode: 'mixed' },
      { label: 'Hard', description: 'Discard all changes', mode: 'hard' },
    ],
    { placeHolder: 'Reset mode' },
  );
  if (!mode) {
    return;
  }
  const reference = await vscode.window.showInputBox({
    title: `Reset ${repo.name}`,
    prompt: 'Reset to which commit?',
    value: 'HEAD~1',
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'A commit is required'),
  });
  if (!reference) {
    return;
  }
  if (mode.mode === 'hard') {
    const confirm = vscode.workspace
      .getConfiguration('gitdeck')
      .get<boolean>('confirmDestructive', true);
    if (confirm) {
      const action = await vscode.window.showWarningMessage(
        `Hard reset ${repo.name} to ${reference}? All uncommitted changes will be lost.`,
        { modal: true },
        'Hard Reset',
      );
      if (action !== 'Hard Reset') {
        return;
      }
    }
  }
  try {
    await runGitOrThrow(['reset', `--${mode.mode}`, reference.trim()], repo.root, LONG_TIMEOUT);
    vscode.window.setStatusBarMessage(`$(history) Reset ${repo.name} (${mode.mode}) to ${reference}`, 5000);
  } catch (error) {
    await reportError('Reset', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function addRemote(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const name = await vscode.window.showInputBox({
    title: `Add remote to ${repo.name}`,
    prompt: 'Remote name',
    value: 'origin',
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'Remote name is required'),
  });
  if (!name) {
    return;
  }
  const url = await vscode.window.showInputBox({
    title: `Add remote "${name.trim()}"`,
    prompt: 'Remote URL (https:// or git@)',
    placeHolder: 'https://github.com/user/repo.git',
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'Remote URL is required'),
  });
  if (!url) {
    return;
  }
  try {
    const existing = await runGit(['remote'], repo.root, 10_000);
    const names = existing.stdout.split(/\r?\n/).map((line) => line.trim());
    if (names.includes(name.trim())) {
      const action = await vscode.window.showWarningMessage(
        `Remote "${name.trim()}" already exists. Update its URL instead?`,
        'Update URL',
      );
      if (action !== 'Update URL') {
        return;
      }
      await runGitOrThrow(['remote', 'set-url', name.trim(), url.trim()], repo.root, LONG_TIMEOUT);
    } else {
      await runGitOrThrow(['remote', 'add', name.trim(), url.trim()], repo.root, LONG_TIMEOUT);
    }
    vscode.window.setStatusBarMessage(`$(link) Remote ${name.trim()} configured`, 4000);
  } catch (error) {
    await reportError('Add remote', repo, error);
  } finally {
    await deps.manager.refreshRepo(repo).catch(() => undefined);
  }
}

async function runCustomCommand(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const input = await vscode.window.showInputBox({
    title: `Run git command in ${repo.name}`,
    prompt: 'Arguments passed to git (the leading "git" is optional)',
    placeHolder: 'status --short',
    value: '',
    ignoreFocusOut: true,
  });
  if (!input || !input.trim()) {
    return;
  }
  let args = splitCommandLine(input.trim());
  if (args[0] === 'git') {
    args = args.slice(1);
  }
  if (args.length === 0) {
    return;
  }

  const result = await runGit(args, repo.root, 5 * 60_000);
  const body = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join('\n');
  const header = [
    `# git ${args.join(' ')}`,
    `# repository: ${repo.root}`,
    `# exit code: ${result.exitCode}`,
    '',
  ].join('\n');
  await showText(`${header}${body || '(no output)'}`);
  if (result.exitCode !== 0) {
    vscode.window
      .showErrorMessage(`git ${args[0]} failed (exit ${result.exitCode}). See the output tab.`, 'Show Log')
      .then((action) => {
        if (action === 'Show Log') {
          output().show();
        }
      });
  }
  await deps.manager.refreshRepo(repo).catch(() => undefined);
}

async function openTerminal(deps: CommandDeps, arg: unknown): Promise<void> {
  const repo = await pickRepo(deps, arg);
  if (!repo) {
    return;
  }
  const terminal = vscode.window.createTerminal({
    name: `GitDeck: ${repo.name}`,
    cwd: repo.root,
  });
  terminal.show();
}

/* ------------------------------------------------------------ init / clone */

async function initRepo(deps: CommandDeps): Promise<void> {
  const existing = new Set(deps.manager.all.map((repo) => repo.root.toLowerCase()));
  const candidates = (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => folder.uri.fsPath)
    .filter((folder) => !existing.has(folder.toLowerCase()));

  const choice = await vscode.window.showQuickPick(
    [
      ...candidates.map((folder) => ({ label: folder, folder })),
      { label: '$(folder-opened) Choose another folder…', folder: undefined },
    ],
    { placeHolder: 'Folder to initialize as a git repository' },
  );
  if (!choice) {
    return;
  }
  let folder = choice.folder;
  if (!folder) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Initialize Repository',
    });
    folder = picked?.[0]?.fsPath;
  }
  if (!folder) {
    return;
  }

  try {
    await runGitOrThrow(['init'], folder, LONG_TIMEOUT);
    await deps.manager.refresh(true);
    vscode.window.showInformationMessage(`Initialized a git repository in ${folder}.`);
  } catch (error) {
    log(`git init failed in ${folder}: ${errorMessage(error)}`);
    const action = await vscode.window.showErrorMessage(
      `Could not initialize ${folder}: ${errorMessage(error)}`,
      'Show Output',
    );
    if (action === 'Show Output') {
      output().show();
    }
  }
}

async function cloneRepo(deps: CommandDeps): Promise<void> {
  const url = await vscode.window.showInputBox({
    title: 'Clone repository',
    prompt: 'Repository URL',
    placeHolder: 'https://github.com/user/repo.git',
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'A repository URL is required'),
  });
  if (!url) {
    return;
  }
  const destination = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: 'Clone Here',
    defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
  });
  if (!destination || destination.length === 0) {
    return;
  }
  const folder = destination[0].fsPath;
  const name = repositoryNameFromUrl(url.trim());
  const target = path.join(folder, name);

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Cloning ${name}`,
        cancellable: false,
      },
      () => runGitOrThrow(['clone', url.trim(), target], folder, networkTimeoutMs()),
    );
    await deps.manager.refresh(true);
    const action = await vscode.window.showInformationMessage(
      `Cloned ${name} into ${folder}.`,
      'Add to Workspace',
    );
    if (action === 'Add to Workspace') {
      const added = vscode.workspace.updateWorkspaceFolders(
        vscode.workspace.workspaceFolders?.length ?? 0,
        0,
        { uri: vscode.Uri.file(target) },
      );
      if (added) {
        await deps.manager.refresh(true);
      }
    }
  } catch (error) {
    log(`git clone failed: ${errorMessage(error)}`);
    const action = await vscode.window.showErrorMessage(
      `Clone failed: ${errorMessage(error)}`,
      'Show Output',
    );
    if (action === 'Show Output') {
      output().show();
    }
  }
}

function repositoryNameFromUrl(url: string): string {
  const cleaned = url.replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:\\]/).filter(Boolean);
  return parts[parts.length - 1] || 'repository';
}

async function showText(content: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    content,
    language: 'plaintext',
  });
  await vscode.window.showTextDocument(document, { preview: true });
}
