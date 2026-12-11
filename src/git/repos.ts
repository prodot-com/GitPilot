import * as path from 'node:path';
import * as vscode from 'vscode';
import { discoverRepos, isInside, normalizeRoot } from '../git/discovery';
import { GitError, errorMessage, runGit } from '../git/git';
import { emptyStatus, isDirty, parsePorcelainV2, RepoStatus } from '../git/status';
import { log } from '../logger';

export interface Repo {
  /** Absolute, original-case repository root. */
  root: string;
  /** Friendly display name. */
  name: string;
  /** Live status, or an empty status when it could not be read. */
  status: RepoStatus;
  /** Set when git failed for this repository. */
  error?: string;
}

/**
 * Owns the list of known repositories, their git status and refresh lifecycle.
 */
export class RepoManager implements vscode.Disposable {
  private readonly repos = new Map<string, Repo>();
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private inFlight: Promise<void> | undefined;
  private disposed = false;

  get all(): Repo[] {
    return [...this.repos.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get isEmpty(): boolean {
    return this.repos.size === 0;
  }

  findByRoot(root: string): Repo | undefined {
    return this.repos.get(normalizeRoot(root));
  }

  /** Finds the deepest known repository containing the given file or folder. */
  findByPath(filePath: string): Repo | undefined {
    let match: Repo | undefined;
    for (const repo of this.repos.values()) {
      if (isInside(repo.root, filePath)) {
        if (!match || repo.root.length > match.root.length) {
          match = repo;
        }
      }
    }
    return match;
  }

  /**
   * Refreshes repository discovery and/or status.
   * Serialized so parallel callers cannot interleave.
   */
  async refresh(rediscover = false): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        /* previous failure is surfaced by its own caller */
      }
    }
    const run = this.doRefresh(rediscover).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = run;
    await run;
  }

  private async doRefresh(rediscover: boolean): Promise<void> {
    const configuration = vscode.workspace.getConfiguration('gitdeck');
    let roots: string[];
    if (rediscover || this.repos.size === 0) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      roots = await discoverRepos(
        folders.map((folder) => folder.uri.fsPath),
        {
          scanNested: configuration.get<boolean>('scanNestedRepos', true),
          depth: configuration.get<number>('scanDepth', 2),
        },
      );
    } else {
      roots = [...this.repos.values()].map((repo) => repo.root);
    }

    const wanted = new Map<string, string>();
    for (const root of roots) {
      wanted.set(normalizeRoot(root), root);
    }

    for (const key of [...this.repos.keys()]) {
      if (!wanted.has(key)) {
        this.repos.delete(key);
        log(`Removed repository ${key}`);
      }
    }

    for (const [key, root] of wanted) {
      if (!this.repos.has(key)) {
        this.repos.set(key, { root, name: path.basename(root) || root, status: emptyStatus() });
      }
    }

    this.applyUniqueNames();
    await this.loadStatuses([...this.repos.values()]);
    this._onDidChange.fire();
  }

  /** Updates status for a single repo without rediscovering. */
  async refreshRepo(repo: Repo): Promise<void> {
    await this.loadStatuses([repo]);
    this._onDidChange.fire();
  }

  private async loadStatuses(repos: Repo[]): Promise<void> {
    const limit = 4;
    let index = 0;
    const workers = Array.from({ length: Math.min(limit, repos.length) }, async () => {
      while (index < repos.length) {
        const repo = repos[index++];
        await this.loadStatus(repo);
      }
    });
    await Promise.all(workers);
  }

  private async loadStatus(repo: Repo): Promise<void> {
    const result = await runGit(
      ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', '--untracked-files=normal'],
      repo.root,
      30_000,
    );
    if (result.exitCode !== 0) {
      repo.error = errorMessage(
        new GitError(['status'], repo.root, result),
      );
      log(`Status failed for ${repo.root}: ${repo.error}`);
      repo.status = emptyStatus();
      return;
    }
    repo.error = undefined;
    repo.status = parsePorcelainV2(result.stdout);
  }

  private applyUniqueNames(): void {
    const byName = new Map<string, Repo[]>();
    for (const repo of this.repos.values()) {
      const name = path.basename(repo.root) || repo.root;
      const list = byName.get(name) ?? [];
      list.push(repo);
      byName.set(name, list);
    }
    for (const [name, list] of byName) {
      if (list.length === 1) {
        list[0].name = name;
        continue;
      }
      for (const repo of list) {
        const parent = path.basename(path.dirname(repo.root)) || repo.root;
        repo.name = `${parent}/${name}`;
      }
    }
  }

  get dirtyCount(): number {
    return this.all.filter((repo) => isDirty(repo.status)).length;
  }

  async readFile(repo: Repo, ref: string, filePath: string): Promise<string> {
    const relative = path.relative(repo.root, filePath).split(path.sep).join('/');
    const result = await runGit(['show', `${ref}:${relative}`], repo.root, 15_000);
    return result.exitCode === 0 ? result.stdout : '';
  }

  async currentBranch(repo: Repo): Promise<string | undefined> {
    if (repo.status.branch && !repo.status.detached) {
      return repo.status.branch;
    }
    const result = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repo.root, 10_000);
    if (result.exitCode !== 0) {
      return undefined;
    }
    const value = result.stdout.trim();
    return value && value !== 'HEAD' ? value : undefined;
  }

  async hasHead(repo: Repo): Promise<boolean> {
    const result = await runGit(['rev-parse', '--verify', 'HEAD'], repo.root, 10_000);
    return result.exitCode === 0;
  }

  dispose(): void {
    this.disposed = true;
    this._onDidChange.dispose();
  }
}
