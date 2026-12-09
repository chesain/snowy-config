---
name: llm-artifact
description: Save the topic just discussed (or a named one) as a standalone, easy-to-read Markdown note in the Obsidian vault's "LLM Artifacts" folder. Use when the user runs /llm-artifact or $llm-artifact, or asks to save, capture or write up this topic/explanation to Obsidian.
argument-hint: "[topic — leave blank for the most recent one]"
disable-model-invocation: true
---

# LLM Artifact → Obsidian

Write ONE note about ONE topic to:
`~/Obsidian-Vault/LLM Artifacts/` (`~` is your home folder; expand it where a tool needs an absolute path)

## 1. Pick the topic
- Topic = the text after the command ($ARGUMENTS). Blank → the most recent
  topic actually discussed in this conversation.
- Only that topic. Leave out unrelated threads from the same session.
- If the conversation has nothing on it, say so and stop. Don't research or
  invent content unless the user asked for that.

## 2. Write it for a cold reader
Someone opening this in a month, with no access to the chat, should get it.
- Plain language, short sentences. Explain jargon and acronyms the first time.
- No chat references ("as discussed above", "you asked", "earlier I said").
  State facts directly.
- Keep the real numbers, names, file paths, commands and decisions from the
  conversation. Don't add claims that weren't established there; mark
  anything uncertain as "unconfirmed".
- Mock-ups or sample output: label them as examples, not real results.
- NEVER include secrets: passwords, API keys, tokens, webhook or signed URLs,
  connection strings. Refer to them by name (e.g. `SLACK_WORKFLOW_WEBHOOK_URL`).

## 3. Structure
    ---
    title: <Title>
    date: <YYYY-MM-DD>
    tags: [llm-artifact, <2–4 topic tags, lowercase-hyphenated>]
    source: <claude-code | codex>
    project: <current working folder name, if relevant>
    ---

    # <Title>

    > [!summary] TL;DR
    > 1–3 sentences: the answer or takeaway.

    ## Context
    Why this came up, in 2–4 sentences.

    ## <Main sections — as many as the topic needs>
    Use headings, bullets, tables for comparisons, code blocks for commands/SQL.

    ## Decisions & next steps      ← only if there are any
    ## Open questions              ← only if there are any
    ## Glossary                    ← only if 3+ terms need defining

- Use only the sections that have content; skip empty ones.
- External links as normal Markdown links. Don't make `[[wikilinks]]` to
  notes that don't exist.

## 4. Save
- File name: `YYYY-MM-DD <Title>.md` (today's date, Title Case, ≤ 60 chars).
  Remove characters Obsidian can't use: `* " \ / < > : | ? # ^ [ ]`.
- Never overwrite: if the name exists, add ` (2)`, ` (3)`, …
- Write the file, then reply with only:
  - the path
  - an open link: `obsidian://open?vault=Obsidian-Vault&file=LLM%20Artifacts%2F<url-encoded name without .md>`
  - a one-line summary of what's in it
