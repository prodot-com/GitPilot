'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePorcelainV2, statusLetter, changeCount, branchLabel } = require('../out/git/status.js');

function join(records) {
  return records.join('\0') + '\0';
}

test('parses branch headers, ahead/behind and stash count', () => {
  const raw = join([
    '# branch.oid 1234567890abcdef',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '# stash 3',
  ]);
  const status = parsePorcelainV2(raw);
  assert.equal(status.branch, 'main');
  assert.equal(status.detached, false);
  assert.equal(status.upstream, 'origin/main');
  assert.equal(status.ahead, 2);
  assert.equal(status.behind, 1);
  assert.equal(status.stashCount, 3);
  assert.equal(changeCount(status), 0);
});

test('parses staged, unstaged, untracked and conflicted entries', () => {
  const raw = join([
    '# branch.head feature/x',
    '1 M. N... 100644 100644 100644 aaa bbb src/staged.ts',
    '1 .M N... 100644 100644 100644 aaa bbb src/unstaged.ts',
    '1 MM N... 100644 100644 100644 aaa bbb src/both.ts',
    '? docs/new file.md',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc merge.ts',
  ]);
  const status = parsePorcelainV2(raw);
  assert.equal(status.branch, 'feature/x');
  assert.deepEqual(status.staged.map((change) => change.path), ['src/staged.ts', 'src/both.ts']);
  assert.deepEqual(status.unstaged.map((change) => change.path), ['src/unstaged.ts', 'src/both.ts']);
  assert.deepEqual(status.untracked.map((change) => change.path), ['docs/new file.md']);
  assert.deepEqual(status.conflicts.map((change) => change.path), ['merge.ts']);
  assert.equal(changeCount(status), 6);
});

test('parses renames with the original path from the next NUL token', () => {
  const raw = join([
    '# branch.head main',
    '2 R. N... 100644 100644 100644 aaa bbb R100 src/renamed.ts',
    'src/original.ts',
  ]);
  const status = parsePorcelainV2(raw);
  assert.equal(status.staged.length, 1);
  assert.equal(status.staged[0].path, 'src/renamed.ts');
  assert.equal(status.staged[0].origPath, 'src/original.ts');
  assert.equal(statusLetter(status.staged[0]), 'R');
});

test('handles a detached HEAD and unborn branch', () => {
  const detached = parsePorcelainV2(join(['# branch.head (detached)', '# branch.oid abc']));
  assert.equal(detached.detached, true);
  assert.equal(branchLabel(detached), 'detached HEAD');

  const unborn = parsePorcelainV2(join(['# branch.oid (initial)', '# branch.head main']));
  assert.equal(unborn.branch, 'main');
  assert.equal(unborn.ahead, 0);
  assert.equal(changeCount(unborn), 0);
});

test('ignores ignored entries and tolerates empty output', () => {
  assert.equal(changeCount(parsePorcelainV2('')), 0);
  const status = parsePorcelainV2(join(['# branch.head main', '! dist/']));
  assert.equal(changeCount(status), 0);
});

test('status letters map to source-control style letters', () => {
  const status = parsePorcelainV2(
    join([
      '# branch.head main',
      '1 A. N... 100644 100644 100644 aaa bbb added.ts',
      '1 .D N... 100644 100644 100644 aaa bbb deleted.ts',
      '? untracked.ts',
    ]),
  );
  assert.equal(statusLetter(status.staged[0]), 'A');
  assert.equal(statusLetter(status.unstaged[0]), 'D');
  assert.equal(statusLetter(status.untracked[0]), 'U');
});
