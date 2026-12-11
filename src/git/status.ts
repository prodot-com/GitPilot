export type ChangeKind = 'staged' | 'unstaged' | 'untracked' | 'conflict';

export interface FileChange {
  /** Path relative to the repository root, using forward slashes. */
  path: string;
  /** Previous path for renames/copies. */
  origPath?: string;
  /** Index status character from porcelain v2 ('.' means unchanged). */
  x: string;
  /** Worktree status character from porcelain v2 ('.' means unchanged). */
  y: string;
  kind: ChangeKind;
}

export interface RepoStatus {
  branch: string | undefined;
  detached: boolean;
  /** True when the branch has no commits yet. */
  initial: boolean;
  upstream: string | undefined;
  ahead: number;
  behind: number;
  stashCount: number;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  conflicts: FileChange[];
}

export function emptyStatus(): RepoStatus {
  return {
    branch: undefined,
    detached: false,
    initial: false,
    upstream: undefined,
    ahead: 0,
    behind: 0,
    stashCount: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
  };
}

export function changeCount(status: RepoStatus): number {
  return (
    status.staged.length +
    status.unstaged.length +
    status.untracked.length +
    status.conflicts.length
  );
}

export function isDirty(status: RepoStatus): boolean {
  return changeCount(status) > 0;
}

export function branchLabel(status: RepoStatus): string {
  if (status.detached) {
    return 'detached HEAD';
  }
  return status.branch ?? '(unknown branch)';
}

/**
 * Parses `git status --porcelain=v2 --branch -z`.
 *
 * The -z form separates records with NUL bytes and, for renames, emits the
 * original path as an extra NUL separated token which we consume here.
 */
export function parsePorcelainV2(raw: string): RepoStatus {
  const status = emptyStatus();
  const tokens = raw.split('\0');

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    if (token.startsWith('# ')) {
      parseHeader(token.slice(2), status);
      continue;
    }

    const type = token[0];
    if (type === '?') {
      status.untracked.push({
        path: normalizePath(token.slice(2)),
        x: '?',
        y: '?',
        kind: 'untracked',
      });
      continue;
    }
    if (type === '!') {
      continue;
    }

    if (type === '1' || type === '2') {
      const fields = token.split(' ');
      const xy = fields[1] ?? '..';
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      const pathIndex = type === '2' ? 9 : 8;
      const path = normalizePath(fields.slice(pathIndex).join(' '));
      let origPath: string | undefined;
      if (type === '2') {
        origPath = normalizePath(tokens[++i] ?? '');
      }
      if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
        status.conflicts.push({ path, origPath, x, y, kind: 'conflict' });
        continue;
      }
      if (x !== '.' && x !== ' ') {
        status.staged.push({ path, origPath, x, y, kind: 'staged' });
      }
      if (y !== '.' && y !== ' ') {
        status.unstaged.push({ path, origPath, x, y, kind: 'unstaged' });
      }
      continue;
    }

    if (type === 'u') {
      const fields = token.split(' ');
      const xy = fields[1] ?? 'UU';
      const path = normalizePath(fields.slice(10).join(' '));
      status.conflicts.push({
        path,
        x: xy[0] ?? 'U',
        y: xy[1] ?? 'U',
        kind: 'conflict',
      });
    }
  }

  return status;
}

function parseHeader(header: string, status: RepoStatus): void {
  if (header.startsWith('branch.oid ')) {
    // Nothing to keep, but a missing oid means the branch is unborn.
    return;
  }
  if (header.startsWith('branch.head ')) {
    const value = header.slice('branch.head '.length).trim();
    if (value === '(detached)') {
      status.detached = true;
    } else {
      status.branch = value;
    }
    return;
  }
  if (header.startsWith('branch.upstream ')) {
    status.upstream = header.slice('branch.upstream '.length).trim();
    return;
  }
  if (header.startsWith('branch.ab ')) {
    const match = /\+(\d+)\s+-(\d+)/.exec(header);
    if (match) {
      status.ahead = Number(match[1]);
      status.behind = Number(match[2]);
    }
    return;
  }
  if (header.startsWith('stash ')) {
    const value = Number(header.slice('stash '.length).trim());
    status.stashCount = Number.isFinite(value) ? value : 0;
  }
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/');
}

/** The single status letter shown in the UI for a change. */
export function statusLetter(change: FileChange): string {
  if (change.kind === 'untracked') {
    return 'U';
  }
  if (change.kind === 'conflict') {
    return '!';
  }
  const raw = change.kind === 'staged' ? change.x : change.y;
  switch (raw) {
    case 'A':
      return 'A';
    case 'D':
      return 'D';
    case 'R':
      return 'R';
    case 'C':
      return 'C';
    case 'T':
      return 'T';
    case 'M':
      return 'M';
    default:
      return 'M';
  }
}

export function statusLabel(change: FileChange): string {
  switch (statusLetter(change)) {
    case 'A':
      return 'Added';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'C':
      return 'Copied';
    case 'T':
      return 'Type changed';
    case 'U':
      return 'Untracked';
    default:
      return 'Modified';
  }
}
