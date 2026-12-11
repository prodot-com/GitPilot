import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { RepoManager } from './git/repos';
import { disposeLogger, log } from './logger';
import { GitContentProvider, ScmManager } from './scm/scmManager';
import { StatusBarController } from './statusBar';
import { REPOS_VIEW_ID, ReposTreeProvider } from './views/reposTree';

let autoRefreshTimer: ReturnType<typeof setInterval> | undefined;
let saveDebounce: ReturnType<typeof setTimeout> | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log('GitDeck is activating.');

  const manager = new RepoManager();
  const tree = new ReposTreeProvider(manager);
  const scm = new ScmManager(manager);
  const statusBar = new StatusBarController(manager);
  const contentProvider = new GitContentProvider(manager);

  context.subscriptions.push(
    manager,
    tree,
    scm,
    statusBar,
    vscode.window.registerTreeDataProvider(REPOS_VIEW_ID, tree),
    vscode.workspace.registerTextDocumentContentProvider('gitdeck', contentProvider),
  );

  registerCommands(context, { manager, scm, tree });

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      log('Workspace folders changed, rediscovering repositories.');
      await manager.refresh(true);
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme !== 'file') {
        return;
      }
      if (!manager.findByPath(document.uri.fsPath)) {
        return;
      }
      scheduleStatusRefresh(manager);
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration('gitdeck')) {
        return;
      }
      startAutoRefresh(manager);
      if (
        event.affectsConfiguration('gitdeck.scanDepth') ||
        event.affectsConfiguration('gitdeck.scanNestedRepos')
      ) {
        await manager.refresh(true);
      }
    }),
    new vscode.Disposable(() => {
      stopAutoRefresh();
      if (saveDebounce) {
        clearTimeout(saveDebounce);
        saveDebounce = undefined;
      }
    }),
  );

  startAutoRefresh(manager);

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'GitDeck: discovering repositories' },
      () => manager.refresh(true),
    );
  } catch (error) {
    log(`Initial repository discovery failed: ${String(error)}`);
  }
  log(`GitDeck activated with ${manager.all.length} repository(ies).`);
}

export function deactivate(): void {
  stopAutoRefresh();
  if (saveDebounce) {
    clearTimeout(saveDebounce);
    saveDebounce = undefined;
  }
  disposeLogger();
}

function scheduleStatusRefresh(manager: RepoManager): void {
  if (saveDebounce) {
    clearTimeout(saveDebounce);
  }
  saveDebounce = setTimeout(() => {
    saveDebounce = undefined;
    void manager.refresh(false).catch(() => undefined);
  }, 700);
}

function startAutoRefresh(manager: RepoManager): void {
  stopAutoRefresh();
  const seconds = vscode.workspace
    .getConfiguration('gitdeck')
    .get<number>('autoRefreshInterval', 30);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return;
  }
  autoRefreshTimer = setInterval(() => {
    void manager.refresh(false).catch(() => undefined);
  }, Math.max(5, seconds) * 1000);
}

function stopAutoRefresh(): void {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = undefined;
  }
}
