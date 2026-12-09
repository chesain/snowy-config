{{#claude}}
**How to ask:** use the `AskUserQuestion` tool, one question per call, two to four options with the one you recommend first and marked "(Recommended)". The user can always type their own answer.
{{/claude}}
{{#codex}}
**How to ask:** ask in plain chat, one question per message, numbered, with lettered options (a, b, c) and the one you recommend first and marked "(recommended)". Then stop and wait for the answer. Don't switch to Plan mode for this: Plan mode can't write files, and `request_user_input` works only there.
{{/codex}}
