# Snowy Turns

Review what each Claude Code or Codex turn changed, in the VS Code window that has the repo.
Part of snowy-config (Slice 6). snowy's daemon records each agent turn that changes files
(`snowy switch turns on`); this extension shows those records.

- **Snowy Turns view** (its own Snowy button in the activity bar, with the unreviewed count on it): session → turn (files, ±lines, pace level,
  flags) → file (status, who changed it). Click a turn for its multi-file diff, a file for its
  diff. Mark reviewed (one turn) or Mark all reviewed (the view, or one session).
- **Status bar**: `$(git-compare) N unreviewed`; click to open the oldest.
- **Badges**: `T7` on files changed by unreviewed turns.
- **Setting** `snowy.turns.reveal`: `off`, `badge`, `reveal` (default) or `open`. Turns over the
  pace guard's notice size always open.

Each window watches only its own repos (`$XDG_STATE_HOME/snowy/turns/<repoKey>/`), writes a
heartbeat to `$XDG_STATE_HOME/snowy/vscode/windows/` so snowy knows which repos have a window,
and takes reveal requests from `snowy tree` and `snowy turns review` for its repos. Diffs read
snapshot blobs with `git cat-file blob`, so the extension also works in Restricted Mode.

Install: `snowy switch vscode on` (it builds the .vsix first when it is missing), or by hand `code --install-extension dist/snowy-turns-<version>.vsix`.
Build: `npm ci && npm run package`. Tests: `npm test` (a downloaded VS Code, isolated from yours).
