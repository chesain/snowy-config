# snowy herdr plugin

The session tree inside [herdr](https://herdr.dev) 0.9.5+, linked by `snowy switch tree on`
(`herdr plugin link <repo>/adapters/herdr-plugin`) and unlinked by `snowy switch tree off`.

| Entry | What |
|---|---|
| pane `tree` (split) | `snowy tree --compact`: the tree view in a narrow side pane |
| pane `graph` (popup) | `snowy tree`: the graph view |
| action `open-tree` | opens the `tree` pane to the right of the focused pane |
| action `review` | `snowy tree review`: the focused pane's session, newest unreviewed turn, opened in VS Code |

herdr's own sidebar rows get three tokens from the snowy daemon's `sessions` consumer
(`pane.report_metadata`, source `snowy`): `$snowy_kind` (◆ Claude, ◇ Codex, ⑂ fork),
`$snowy_unrev` (`●3` when turns wait for review) and `$snowy_sort` (snowy's tree order, for
`agent.view.set`). Add them to `[ui.sidebar.agents] rows` to show them.

Bind a key to an action with a `[[keys.command]]` entry of `type = "plugin_action"` and
`command = "snowy.open-tree"`.
