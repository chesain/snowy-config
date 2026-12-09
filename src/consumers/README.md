# Consumers: how later slices plug into the event pipeline

The daemon (`src/daemon/`) turns every hook call from Claude Code and Codex into one
`snowy.event.v1` envelope (`src/pipeline/event.ts`) and hands it to **consumers**. A consumer is a
plain object; you never touch the daemon's core to add one.

```ts
import type { Consumer } from '../daemon/bus.ts';
```

| Field | Type | What it does |
|---|---|---|
| `name` | `string` | Unique. Also the consumer's switch in `pipeline.json` |
| `defaultOn` | `boolean` (default `true`) | Used when `pipeline.json` says nothing about this consumer |
| `events` | `string[] \| '*'` (default `'*'`) | Which events reach `handle()` (filter syntax below) |
| `queue` | `number` (default 1000) | Bounded queue. When it is full, events are **dropped for this consumer only** and counted |
| `handle(d)` | `(d: Delivered) => void \| Promise<void>` | **Async work.** Runs after the agent already has its reply, one event at a time, in arrival order. Throwing is counted as an error and logged; it never reaches the agent |
| `sync` | `{ events, deadlineMs?, reply(d) }` | **Sync replies.** Called *before* the daemon answers the hook, for these events only. Return a `Reply` (or nothing) within `deadlineMs` (default 1000, capped at 2000) |
| `routes` | `Route[]` | Extra HTTP routes on the daemon, e.g. `GET /v1/tree` |
| `start(ctx)` / `stop()` | | Called when the daemon starts and stops. `start()` also runs when a reload (`SIGHUP`) switches the consumer on. `ctx = { paths, now, log }` |
| `off()` | `() => void \| Promise<void>` | Optional. Called when a reload switches a running consumer off (`stop()` is not called then); `start()` runs again if it comes back on |

`Delivered = { event: EventV1, raw }`. `event` is the redacted envelope (safe to log or stream).
`raw` is the agent's native payload, prompt and tool input included: **keep it in memory only**;
anything you persist must be redacted first (see `log.ts` and `fixtures.ts`).

## Event filters

An entry matches when it equals one of:
- a snowy event name: `tool.pre`, `turn.start`, `session.end`, … (the list is `EVENTS` in `src/pipeline/event.ts`)
- `native:<NativeEvent>`: `native:PreToolUse`, `native:Notification`
- an agent-scoped name: `codex:tool.pre`, `claude:native:StopFailure`
- `*`

## Async (the default)

```ts
export function countEdits(): Consumer {
  let n = 0;
  return {
    name: 'edit-count',
    events: ['tool.post'],
    handle: (d) => {
      if (d.event.tool?.class === 'edit') n++;
    },
    routes: [{ method: 'GET', path: '/v1/edit-count', handle: (_req, res) => res.end(JSON.stringify({ n })) }],
  };
}
```

Register it in `src/consumers/index.ts` (one import, one list entry). The daemon answers the
hook first (Claude's observe-only `http` hooks get `204` before any work starts) and then queues
the event for every enabled consumer. A slow consumer only fills its own queue.

## Sync replies

```ts
export function gate(): Consumer {
  return {
    name: 'review-gate',
    defaultOn: false,
    sync: {
      events: ['turn.start'],
      deadlineMs: 50,
      reply: (d) => (reviewPending(d.event.repo) ? { block: { reason: 'Review the last turn first: snowy turns review' } } : { context: 'snowy: 0 unreviewed turns' }),
    },
  };
}
```

```ts
type Reply = { context?: string; block?: { reason: string }; systemMessage?: string };
```

Merging when several consumers reply to one event (`mergeReplies` in `src/pipeline/reply.ts`):
- `context` strings concatenate (blank line between them, in registration order);
- any `block` wins; the reasons concatenate;
- `systemMessage`s join with ` · `;
- a consumer that misses its deadline or throws is ignored and counted as `late`/`errors`:
  **the hook fails open**.

How the merged reply reaches each agent (`mapReply`; exit code is always 0 with JSON on stdout,
or no output at all):

| Native event | `context` | `block` |
|---|---|---|
| Claude `SessionStart` (command hook via snowy-hook) | `hookSpecificOutput.additionalContext` | not possible (dropped, logged) |
| Claude `UserPromptSubmit` (command hook) | `hookSpecificOutput.additionalContext` | `{"decision":"block","reason":…}` |
| Claude `PreToolUse` (`http` hook: the reply is the 2xx JSON body) | `hookSpecificOutput.additionalContext` | `hookSpecificOutput.permissionDecision:"deny"` + `permissionDecisionReason` |
| Claude `PermissionRequest` | dropped | `hookSpecificOutput.decision {behavior:"deny", message}` |
| Claude `PostToolUse`, `Stop`, `SubagentStop` | `hookSpecificOutput.additionalContext` | `{"decision":"block","reason":…}` (Stop: Claude keeps going) |
| Codex `SessionStart`, `SubagentStart` | `hookSpecificOutput.additionalContext` | dropped |
| Codex `UserPromptSubmit` | `hookSpecificOutput.additionalContext` | `{"decision":"block","reason":…}` |
| Codex `PreToolUse` | `hookSpecificOutput.additionalContext` | `permissionDecision:"deny"` + a non-empty reason (Codex rejects `ask` and a plain `allow`) |
| Codex `PermissionRequest` | dropped | `hookSpecificOutput.decision {behavior:"deny", message}` |
| Codex `PostToolUse` | `hookSpecificOutput.additionalContext` | `{"decision":"block","reason":…}` (replaces the tool result). Wired `async: true`, so Codex applies only context, at its next safe point |
| Codex `Stop`, `SubagentStop` | dropped | `{"decision":"block","reason":…}` (Codex turns the reason into a new prompt) |

`systemMessage` becomes the top-level `systemMessage` everywhere except Codex `SessionEnd`.
Only events in each agent's `syncCapable` list (`src/pipeline/claude.ts`, `codex.ts`) ever wait
for sync consumers; the rest are answered at once.

Deadlines in practice: Claude's `http` hooks time out after 5 s and its command hooks after 10 s;
Codex's after 10 s (3 s for `SessionEnd` and `Interrupt`). Keep `deadlineMs` well below that; the
bus caps it at 2000 ms (Slice 5's `PreToolUse` barrier).

## Routes

```ts
routes: [{ method: 'GET', path: '/v1/tree', handle: (req, res, url) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(tree)); } }]
```

Routes get the same hardening as the built-in ones (127.0.0.1 or the unix socket only,
`X-Snowy: 1`, no `Origin`, `Host` checked) before your handler runs. Paths match exactly. A
route exists only while its consumer is switched on.

Built-in routes: `POST /v1/hook/<agent>/<NativeEvent>`, `GET /v1/health`, and
`GET /v1/events?since=<id>`, an NDJSON stream of envelopes (no `since`: live events only;
`since=` or `since=0`: everything still buffered, about the last 2,000 events; `since=<id>`:
buffered events after that id, then live).

From Node, `sockRequest(paths, 'GET', '/v1/tree')` in `src/daemon/control.ts` talks to the
daemon over its unix socket. From a shell:
`curl --unix-socket "$TMPDIR/snowy-$(id -u)/snowy.sock" -H 'X-Snowy: 1' http://snowy/v1/health`.

## Switches

`$XDG_CONFIG_HOME/snowy/pipeline.json` (optional):

```json
{ "port": 47615, "consumers": { "log": true, "fixtures": false } }
```

The daemon reads it at start and on `SIGHUP`; `snowy daemon restart` also works. `snowy daemon
status` and `snowy doctor` show each consumer's switch and its handled, queued, dropped, error
and late-reply counts.

## Shipped consumers

- `log` (on): redacted daily NDJSON in `$XDG_STATE_HOME/snowy/events/<date>.jsonl`, kept 30 days.
- `fixtures` (off): one redacted native payload per agent, version and event in
  `$XDG_STATE_HOME/snowy/fixtures/<agent>-<version>/<Event>.json`, for normalizer tests after an
  agent update.
- `turns` (off; Slice 5): start and stop snapshots, the `PreToolUse` barrier, turn records. Route `GET /v1/turns`.
- `sessions` (off; Slice 8): the session graph and herdr sidebar tokens. Since Slice 8d each sync reads herdr's `agent.list` and sends the tree under each session (`snowy_sub1`–`3`, `snowy_sub_more`, `snowy_turn`, `snowy_turn_state`, `snowy_unrev`), a fork's corner (`snowy_tree`), `snowy_kind`, `snowy_gap` and `snowy_sort` (src/slice8/sidetree.ts); `snowy_busy` (running subagents, Slice 7's count with its 2-hour cutoff) stays as data. With snowy's tree layout in herdr's config it sets snowy's agent view on start and after a herdr restart, and releases it with its tokens on stop. Routes `/v1/tree`, `/v1/tree/stream`, `/v1/tree/health` (now with `agentList` and `view`), `POST /v1/tree/seen`.
  `snowy_busy`: running subagents, counted as Slice 7 does, with a 2-hour cutoff; a Claude subagent that sends no
  SubagentStop, such as a web-fetch stand-in, is settled from its meta file). Routes `/v1/tree`, `/v1/tree/stream`,
  `/v1/tree/health`, `POST /v1/tree/seen`. The tokens show in herdr's sidebar after `snowy switch sidebar on` (Slice 8c).
- `vscode` (off; Slice 6): opens VS Code for a turn no window shows. Route `GET /v1/vscode`.
- `paceguard` (off; Slice 6): sync on `turn.start`; warns or blocks after a large unreviewed turn. Route `GET /v1/paceguard`.
- `herdr` (off; Slice 7): `pane.report_agent` state per herdr pane, deferring to herdr's own identity. Route `GET /v1/herdr`.
- `notify` (off; Slice 7): one "needs you" notification per change, through herdr or macOS. Route `GET /v1/notify`.

## Testing a consumer

Run an in-process daemon in a temp home (see `test/pipeline-helpers.ts`):

```ts
const d = await startDaemon({ consumers: [myConsumer()] });
await d.post('claude', 'PreToolUse', fixture('claude', 'PreToolUse'));
await d.daemon.bus.idle();
await d.stop();
```
