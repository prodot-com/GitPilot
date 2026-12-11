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

export const REPOS_VIEW_ID = 'gitdeck.repos';

type DeckNode = RepoNode | GroupNode | FileNode | MessageNode;

export class RepoNode extends vscode.TreeItem {
  readonly nodeType = 'repo';

  constructor(readonly repo: Repo) {
    super(repo.name, vscode.TreeItemCollapsibleState.None);
    const status = repo.status;
    const count = changeCount(status);
    const parts: string[] = [branchLabel(status)];
    if (status.ahead > 0) {
      parts.push(`↑${status.ahead}`);
    }
    if (status.behind > 0) {
      parts.push(`↓${status.behind}`);
    }
    if (count > 0) {
      parts.push(`${count} change${count === 1 ? '' : 's'}`);
    }
    if (status.stashCount > 0) {
      parts.push(`${status.stashCount} stash${status.stashCount === 1 ? '' : 'es'}`);
    }
    this.description = parts.join('  •  ');
    this.contextValue = repo.error ? 'repo-error' : count > 0 ? 'repo-dirty' : 'repo-clean';
    this.iconPath = new vscode.ThemeIcon(
      'git-branch',
      count > 0 ? new vscode.ThemeColor('gitDecoration.modifiedResourceForeground') : undefined,
    );
    this.collapsibleState =
      count > 0 || Boolean(repo.error)
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
    this.id = `repo:${repo.root}`;
    this.tooltip = repoTooltip(repo);
  }
}

export class GroupNode extends vscode.TreeItem {
  readonly nodeType = 'group';

  constructor(
    readonly repo: Repo,
    readonly group: 'conflict' | 'staged' | 'unstaged' | 'untracked',
    readonly changes: FileChange[],
  ) {
    super(
      groupTitle(group),
      vscode.TreeItemCollapsibleState.Expanded,
    );
    this.description = `${changes.length}`;
    this.contextValue = `group-${group}`;
    this.iconPath = new vscode.ThemeIcon(groupIcon(group));
    this.id = `group:${repo.root}:${group}`;
  }
}

export class FileNode extends vscode.TreeItem {
  readonly nodeType = 'file';

  constructor(
    readonly repo: Repo,
    readonly change: FileChange,
  ) {
    super(path.posix.basename(change.path), vscode.TreeItemCollapsibleState.None);
    const directory = path.posix.dirname(change.path);
    this.description = `${statusLetter(change)}  ${directory === '.' ? '' : directory}`.trimEnd();
    this.contextValue =
      change.kind === 'staged'
        ? 'file-staged'
        : change.kind === 'untracked'
          ? 'file-untracked'
          : 'file-unstaged';
    this.iconPath = new vscode.ThemeIcon(changeIcon(change));
    this.resourceUri = vscode.Uri.file(path.join(repo.root, change.path));
    this.tooltip = new vscode.MarkdownString(
      `**${change.path}**\n\n${statusLabel(change)}${change.origPath ? ` (from \`${change.origPath}\`)` : ''}`,
    );
    this.id = `file:${repo.root}:${change.kind}:${change.path}`;
    this.command = {
      command: 'gitdeck.openDiff',
      title: 'Open Changes',
      arguments: [this],
    };
  }
}

export class MessageNode extends vscode.TreeItem {
  readonly nodeType = 'message';

  constructor(label: string, icon = 'info', command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'message';
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = command;
  }
}

export class ReposTreeProvider implements vscode.TreeDataProvider<DeckNode>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<DeckNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly listener: vscode.Disposable;

  constructor(private readonly manager: RepoManager) {
    this.listener = manager.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: DeckNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: DeckNode): DeckNode[] {
    if (!element) {
      const repos = this.manager.all;
      if (repos.length === 0) {
        const nodes: DeckNode[] = [
          new MessageNode('No git repositories found', 'warning'),
          new MessageNode('Initialize Repository', 'repo', {
            command: 'gitdeck.initRepo',
            title: 'Initialize Repository',
          }),
          new MessageNode('Clone Repository', 'cloud-download', {
            command: 'gitdeck.cloneRepo',
            title: 'Clone Repository',
          }),
        ];
        return nodes;
      }
      return repos.map((repo) => new RepoNode(repo));
    }

    if (element instanceof RepoNode) {
      if (element.repo.error) {
        return [new MessageNode(element.repo.error, 'error')];
      }
      const status = element.repo.status;
      const groups: GroupNode[] = [];
      if (status.conflicts.length > 0) {
        groups.push(new GroupNode(element.repo, 'conflict', status.conflicts));
      }
      if (status.staged.length > 0) {
        groups.push(new GroupNode(element.repo, 'staged', status.staged));
      }
      if (status.unstaged.length > 0) {
        groups.push(new GroupNode(element.repo, 'unstaged', status.unstaged));
      }
      if (status.untracked.length > 0) {
        groups.push(new GroupNode(element.repo, 'untracked', status.untracked));
      }
      return groups.length > 0
        ? groups
        : [new MessageNode('Working tree clean', 'check')];
    }

    if (element instanceof GroupNode) {
      return element.changes.map((change) => new FileNode(element.repo, change));
    }

    return [];
  }

  dispose(): void {
    this.listener.dispose();
    this._onDidChangeTreeData.dispose();
  }
}

function repoTooltip(repo: Repo): vscode.MarkdownString {
  const status = repo.status;
  const lines = [
    `**${repo.name}**`,
    '',
    `$(folder) \`${repo.root}\``,
    `$(git-branch) ${branchLabel(status)}${status.upstream ? ` → \`${status.upstream}\`` : ''}`,
    `$(arrow-up) ${status.ahead} ahead  $(arrow-down) ${status.behind} behind`,
    `$(diff) ${changeCount(status)} changes`,
  ];
  if (status.stashCount > 0) {
    lines.push(`$(archive) ${status.stashCount} stashed changes`);
  }
  if (repo.error) {
    lines.push('', `$(error) ${repo.error}`);
  }
  const markdown = new vscode.MarkdownString(lines.join('\n\n'));
  markdown.supportThemeIcons = true;
  return markdown;
}

function groupTitle(group: 'conflict' | 'staged' | 'unstaged' | 'untracked'): string {
  switch (group) {
    case 'conflict':
      return 'Conflicts';
    case 'staged':
      return 'Staged Changes';
    case 'unstaged':
      return 'Changes';
    case 'untracked':
      return 'Untracked';
  }
}

function groupIcon(group: 'conflict' | 'staged' | 'unstaged' | 'untracked'): string {
  switch (group) {
    case 'conflict':
      return 'warning';
    case 'staged':
      return 'check';
    case 'unstaged':
      return 'edit';
    case 'untracked':
      return 'new-file';
  }
}

function changeIcon(change: FileChange): string {
  if (change.kind === 'conflict') {
    return 'warning';
  }
  switch (statusLetter(change)) {
    case 'A':
    case 'U':
      return 'diff-added';
    case 'D':
      return 'diff-removed';
    case 'R':
    case 'C':
      return 'diff-renamed';
    default:
      return 'diff-modified';
  }
}
