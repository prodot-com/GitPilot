# Changelog

All notable changes to GitDeck are documented here.

## 0.1.0 — 2026-12-11

### Added

- Multi-repository discovery for workspace folders, nested folders and git worktrees.
- GitDeck activity-bar view listing every repository with branch, ahead/behind,
  staged, unstaged and untracked changes.
- Source Control panels per repository with commit box, stage/unstage groups,
  quick diff in the gutter and per-repository sync buttons.
- Commands: pull, push, fetch, sync, and their `… All` variants across every repository.
- Commit, stage all, unstage all, discard, open file and open diff.
- Branch create/switch/delete, stash/pop, log, reset, add remote.
- "Run Git Command…" for any git command in a selected repository.
- Clone and initialize repositories without leaving VS Code.
- Status bar entry showing the active repository branch and sync state.
- `gitdeck` CLI (published to npm) with `status`, `fetch`, `pull`, `push`, `sync`,
  `log` and `exec` across all repositories.
- Settings for pull strategy, scan depth, auto refresh, destructive confirmations
  and network timeout.
- Unit tests for the porcelain v2 status parser.
