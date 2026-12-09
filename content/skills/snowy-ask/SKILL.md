---
name: ask
description: Ask a side question that stays out of the session. In Claude the snowy mod answers it beside the chat; add --tools for read-only tools.
argument-hint: "[--tools] <question>"
---
{{#claude}}
The snowy mod that answers `/snowy:ask` is not loaded in this session (mods are off, the folder isn't trusted, or the plugin's mod failed to load). Reply with exactly this one line and nothing else, and don't answer the question:

Use `/btw <question>` for a side question here; `/snowy:ask` needs the snowy mod.
{{/claude}}
{{#codex}}
Codex has a built-in side chat for this. Reply with exactly this one line and nothing else, and don't answer the question:

Use `/side <question>` for a side question: it sees this conversation, has tools, and keeps its own transcript.
{{/codex}}
