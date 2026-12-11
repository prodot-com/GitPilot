'use strict';

/**
 * End-to-end check of the compiled status parser and multi-repo discovery
 * against real `git status --porcelain=v2 -z` output.
 * Run: node test/integration-status.js <dir-with-repos>
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { parsePorcelainV2, changeCount } = require('../out/git/status.js');

const roots = process.argv.slice(2);
if (roots.length === 0) {
  console.error('Pass one or more repository paths.');
  process.exit(1);
}

let failed = false;
for (const root of roots) {
  const raw = execFileSync(
    'git',
    ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', '--untracked-files=normal'],
    { cwd: root, encoding: 'utf8' },
  );
  const status = parsePorcelainV2(raw);
  console.log(path.basename(root), '=>', {
    branch: status.branch,
    ahead: status.ahead,
    behind: status.behind,
    staged: status.staged.map((change) => change.path),
    unstaged: status.unstaged.map((change) => change.path),
    untracked: status.untracked.map((change) => change.path),
    conflicts: status.conflicts.map((change) => change.path),
    total: changeCount(status),
  });
  if (!status.branch) {
    failed = true;
    console.error('  ✗ missing branch');
  }
}
process.exit(failed ? 1 : 0);
