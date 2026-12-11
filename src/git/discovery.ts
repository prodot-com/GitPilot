import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { runGit } from './git';

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'out',
  'build',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.idea',
  '.gradle',
  'Pods',
  'DerivedData',
]);

export interface DiscoveryOptions {
  scanNested: boolean;
  depth: number;
}

/**
 * Finds every git repository reachable from the given folders.
 * The folder itself may be inside a repository, in which case the repository
 * root is returned as well.
 */
export async function discoverRepos(
  folders: readonly string[],
  options: DiscoveryOptions,
): Promise<string[]> {
  const found = new Map<string, string>();

  for (const folder of folders) {
    const topLevel = await gitTopLevel(folder);
    if (topLevel) {
      add(found, topLevel);
    }
    if (options.scanNested) {
      await scanDirectory(folder, Math.max(0, options.depth), found);
    }
  }

  return [...found.values()];
}

async function gitTopLevel(cwd: string): Promise<string | undefined> {
  const result = await runGit(['rev-parse', '--show-toplevel'], cwd, 10_000);
  if (result.exitCode !== 0) {
    return undefined;
  }
  const value = result.stdout.trim();
  if (!value) {
    return undefined;
  }
  return normalizeRoot(value);
}

async function scanDirectory(
  directory: string,
  depth: number,
  found: Map<string, string>,
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }

  if (entries.some((entry) => entry.name === '.git')) {
    add(found, directory);
    // Keep scanning for nested repositories (e.g. examples inside a monorepo),
    // but only within the configured depth budget.
  }

  if (depth <= 0) {
    return;
  }

  const children = entries
    .filter((entry) => entry.isDirectory() && !IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.'))
    .map((entry) => path.join(directory, entry.name));

  for (const child of children) {
    await scanDirectory(child, depth - 1, found);
  }
}

export function normalizeRoot(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function add(found: Map<string, string>, root: string): void {
  const key = normalizeRoot(root);
  if (!found.has(key)) {
    found.set(key, path.resolve(root));
  }
}

/** True when `filePath` is inside `root` (or equal to it). */
export function isInside(root: string, filePath: string): boolean {
  const normalizedRoot = normalizeRoot(root);
  const normalizedFile = normalizeRoot(filePath);
  if (normalizedFile === normalizedRoot) {
    return true;
  }
  return normalizedFile.startsWith(normalizedRoot + path.sep);
}
