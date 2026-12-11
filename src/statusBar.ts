import * as vscode from 'vscode';
import { RepoManager } from './git/repos';
import { branchLabel, changeCount } from './git/status';

export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly manager: RepoManager) {
    this.item = vscode.window.createStatusBarItem('gitdeck.status', vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'GitDeck';
    this.disposables.push(
      manager.onDidChange(() => this.update()),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      this.item,
    );
    this.update();
  }

  private activeRepo(): { repo: import('./git/repos').Repo; index: number } | undefined {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.uri.scheme === 'file') {
      const repo = this.manager.findByPath(document.uri.fsPath);
      if (repo) {
        return { repo, index: this.manager.all.indexOf(repo) };
      }
    }
    const repos = this.manager.all;
    if (repos.length === 0) {
      return undefined;
    }
    return { repo: repos[0], index: 0 };
  }

  update(): void {
    const active = this.activeRepo();
    if (!active) {
      this.item.hide();
      return;
    }
    const { repo, index } = active;
    const status = repo.status;
    const parts: string[] = [`$(git-branch) ${branchLabel(status)}`];
    if (status.ahead > 0) {
      parts.push(`$(arrow-up) ${status.ahead}`);
    }
    if (status.behind > 0) {
      parts.push(`$(arrow-down) ${status.behind}`);
    }
    const changes = changeCount(status);
    if (changes > 0) {
      parts.push(`$(circle-filled) ${changes}`);
    }
    if (repo.error) {
      parts.push('$(error)');
    }

    this.item.text = parts.join('  ');
    this.item.command = {
      command: 'gitdeck.sync',
      title: 'Sync repository',
      arguments: [repo.root],
    };
    const tooltip = new vscode.MarkdownString(
      [
        `**GitDeck — ${repo.name}**`,
        '',
        `$(folder) \`${repo.root}\``,
        `$(git-branch) ${branchLabel(status)}${status.upstream ? ` → \`${status.upstream}\`` : ''}`,
        `$(arrow-up) ${status.ahead} ahead · $(arrow-down) ${status.behind} behind`,
        `$(diff) ${changes} changed file${changes === 1 ? '' : 's'}`,
        this.manager.all.length > 1
          ? `\n_Repository ${index + 1} of ${this.manager.all.length} — click to sync._`
          : '\n_Click to sync (pull then push)._',
      ].join('\n'),
    );
    tooltip.supportThemeIcons = true;
    this.item.tooltip = tooltip;
    this.item.show();
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }
}
