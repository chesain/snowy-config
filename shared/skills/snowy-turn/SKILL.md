---
name: turn
description: Show what this session's turn changed, file by file with +/- counts, and its Changed / Why / Check lines. In Claude the snowy mod shows it in a pane beside the chat.
---
{{#claude}}
The snowy mod that opens the `/snowy:turn` pane is not loaded in this session (mods are off, the folder isn't trusted, or the plugin's mod failed to load). Reply with exactly this one line and nothing else:

`/snowy:turn` needs the snowy mod; in a shell, `snowy turns list --repo .` lists this repo's turns and `snowy turns show <id>` shows one.
{{/claude}}
{{#codex}}
Show the user snowy's record of the newest turn in this repo. Change nothing.

1. Run `snowy turns list --repo .` and pick the newest line whose agent is `codex`. If there is none, or snowy is not installed, say so in one line and stop.
2. Run `snowy turns show <its id>` and show its output as it prints: the files with their +/- counts, then the Changed / Why / Check lines.
{{/codex}}
