import * as path from 'node:path';
import * as vscode from 'vscode';
import { Repo, RepoManager } from '../git/repos';
import {
  FileChange,
  branchLabel,
  changeCount,
  statusLabel,
  statusLetter,
} from '../git/status';

export interface GitDeckUriParams {
  root: string;
  ref: 'HEAD' | ':0' | 'EMPTY';
  path: string;
}

export function buildGitUri(root: string, ref: GitDeckUriParams['ref'], filePath: string): vscode.Uri {
  const params: GitDeckUriParams = { root, ref, path: filePath };
  return vscode.Uri.file(filePath).with({
    scheme: 'gitdeck',
    query: JSON.stringify(params),
  });
}

export function parseGitUri(uri: vscode.Uri): GitDeckUriParams | undefined {
  if (uri.scheme !== 'gitdeck') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(uri.query) as Partial<GitDeckUriParams>;
    if (typeof parsed.root === 'string' && typeof parsed.path === 'string' && parsed.ref) {
      return { root: parsed.root, ref: parsed.ref, path: parsed.path };
    }
  } catch {
    /* ignore malformed uris */
  }
  return undefined;
}

/** Serves `git show <ref>:<path>` content so VS Code can render diffs. */
export class GitContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly manager: RepoManager) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = parseGitUri(uri);
    if (!params) {
      return '';
    }
    if (params.ref === 'EMPTY') {
      return '';
    }
    const repo = this.manager.findByRoot(params.root) ?? this.manager.findByPath(params.path);
    if (!repo) {
      return '';
    }
    return this.manager.readFile(repo, params.ref, params.path);
  }
}

interface Control {
  repo: Repo;
  scm: vscode.SourceControl;
  working: vscode.SourceControlResourceGroup;
  index: vscode.SourceControlResourceGroup;
  lastBranch: string | undefined;
}

/**
 * Publishes one Source Control panel per repository, with commit box,
 * stage/unstage groups, quick diff and push/pull/sync buttons.
 */
export class ScmManager implements vscode.Disposable {
  private readonly controls = new Map<string, Control>();
  private readonly listener: vscode.Disposable;

  constructor(private readonly manager: RepoManager) {
    this.listener = manager.onDidChange(() => this.update());
  }

  get allRepos(): Repo[] {
    return this.manager.all;
  }

  messageFor(root: string): string {
    return this.controls.get(root)?.scm.inputBox.value ?? '';
  }

  clearMessage(root: string, expected?: string): void {
    const control = this.controls.get(root);
    if (!control) {
      return;
    }
    if (expected === undefined || control.scm.inputBox.value === expected) {
      control.scm.inputBox.value = '';
    }
  }

  update(): void {
    const seen = new Set<string>();
    for (const repo of this.manager.all) {
      seen.add(repo.root);
      const control = this.controls.get(repo.root) ?? this.createControl(repo);
      this.populate(control, repo);
    }
    for (const [root, control] of [...this.controls]) {
      if (!seen.has(root)) {
        control.scm.dispose();
        this.controls.delete(root);
      }
    }
  }

  private createControl(repo: Repo): Control {
    const scm = vscode.scm.createSourceControl(
      'gitdeck',
      'GitDeck',
      vscode.Uri.file(repo.root),
    );
    scm.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri) => {
        if (uri.scheme !== 'file') {
          return undefined;
        }
        const owner = this.manager.findByPath(uri.fsPath);
        return owner ? buildGitUri(owner.root, 'HEAD', uri.fsPath) : undefined;
      },
    };
    scm.acceptInputCommand = {
      command: 'gitdeck.commit',
      title: 'Commit',
      arguments: [repo.root],
    };
    scm.statusBarCommands = [
      {
        command: 'gitdeck.sync',
        title: 'Sync Changes',
        tooltip: 'Pull then push',
        arguments: [repo.root],
      },
      {
        command: 'gitdeck.pull',
        title: 'Pull',
        tooltip: 'Pull from the upstream branch',
        arguments: [repo.root],
      },
      {
        command: 'gitdeck.push',
        title: 'Push',
        tooltip: 'Push to the upstream branch',
        arguments: [repo.root],
      },
    ];

    const working = scm.createResourceGroup('working', 'Changes');
    working.hideWhenEmpty = true;
    const index = scm.createResourceGroup('index', 'Staged Changes');
    index.hideWhenEmpty = true;

    const control: Control = { repo, scm, working, index, lastBranch: undefined };
    this.controls.set(repo.root, control);
    return control;
  }

  private populate(control: Control, repo: Repo): void {
    const { scm, working, index } = control;
    const status = repo.status;
    const branch = branchLabel(status);
    if (control.lastBranch !== branch) {
      scm.inputBox.placeholder = `Message (Ctrl+Enter to commit on "${branch}")`;
      control.lastBranch = branch;
    }

    working.resourceStates = [
      ...status.conflicts.map((change) => this.createState(repo, change, false)),
      ...status.unstaged.map((change) => this.createState(repo, change, false)),
      ...status.untracked.map((change) => this.createState(repo, change, false)),
    ];
    index.resourceStates = [
      ...status.conflicts.map((change) => this.createState(repo, change, true)),
      ...status.staged.map((change) => this.createState(repo, change, true)),
    ];

    scm.count = changeCount(status);
  }

  private createState(
    repo: Repo,
    change: FileChange,
    staged: boolean,
  ): vscode.SourceControlResourceState {
    const absolute = path.join(repo.root, change.path);
    const uri = vscode.Uri.file(absolute);
    const base = path.posix.basename(change.path);
    const original =
      change.kind === 'untracked'
        ? buildGitUri(repo.root, 'EMPTY', absolute)
        : buildGitUri(repo.root, 'HEAD', absolute);
    const modified = staged
    ? buildGitUri(repo.root, ':0', absolute)
    : statusLetter(change) === 'D'
      ? buildGitUri(repo.root, 'EMPTY', absolute)
      : uri;

    return {
      resourceUri: uri,
      contextValue: staged ? 'gitdeck-staged' : 'gitdeck-unstaged',
      decorations: {
        tooltip: `${change.path} — ${statusLabel(change)}`,
        strikeThrough: change.kind === 'staged' && statusLetter(change) === 'D',
        faded: change.kind === 'untracked',
      },
      command: {
        command: 'vscode.diff',
        title: 'Open Changes',
        arguments: [
          original,
          modified,
          `${base} (${staged ? 'Index' : 'Working Tree'})`,
        ],
      },
    };
  }

  dispose(): void {
    this.listener.dispose();
    for (const control of this.controls.values()) {
      control.scm.dispose();
    }
    this.controls.clear();
  }
}
