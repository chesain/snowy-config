// `fixtures` consumer (off by default): records one native payload per agent, version and
// event as a test fixture, redacted before it is written. Turn it on with
// `"consumers": {"fixtures": true}` in pipeline.json; files land in
// $XDG_STATE_HOME/snowy/fixtures/<agent>-<version>/<NativeEvent>.json (latest wins).
// Redaction keeps the shape (every key, every type) and enum values; ids become stable
// placeholders, paths become /redacted/pN.<ext>, and every other string becomes <redacted:LEN>.
import fs from 'node:fs';
import path from 'node:path';
import type { Consumer, ConsumerCtx } from '../daemon/bus.ts';

const ENUM_KEYS = new Set(['hook_event_name', 'permission_mode', 'source', 'reason', 'trigger', 'notification_type', 'tool_name', 'agent_type', 'model', 'kind', 'status', 'level', 'type', 'name']);
const ID_KEYS = new Set(['session_id', 'prompt_id', 'tool_use_id', 'agent_id', 'turn_id', 'request_id', 'thread_id', 'response_id', 'id']);
const PATH_KEYS = new Set(['cwd', 'transcript_path', 'agent_transcript_path', 'scratchpad_dir', 'file_path', 'notebook_path', 'path', 'filePath']);
const ENUMISH = /^[A-Za-z0-9_.:@/-]{1,64}$/;

export function redactPayload(raw: unknown): unknown {
  const ids = new Map<string, string>();
  const paths = new Map<string, string>();
  const walk = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    if (typeof v !== 'string') return v;
    if (ID_KEYS.has(key)) {
      if (!ids.has(v)) ids.set(v, `${key}-${ids.size + 1}`);
      return ids.get(v);
    }
    if (PATH_KEYS.has(key)) {
      if (!paths.has(v)) paths.set(v, `/redacted/p${paths.size + 1}${path.extname(v).slice(0, 8)}`);
      return paths.get(v);
    }
    if (ENUM_KEYS.has(key) && ENUMISH.test(v) && !v.startsWith('/')) return v;
    return `<redacted:${v.length}>`;
  };
  return walk(raw, '');
}

export function fixturesConsumer(): Consumer {
  let ctx: ConsumerCtx;
  return {
    name: 'fixtures',
    defaultOn: false,
    queue: 200,
    start(c) {
      ctx = c;
    },
    async handle(d) {
      if (d.event.inferred) return;
      const ver = (d.event.agent_version ?? 'unknown').replace(/[^0-9A-Za-z.]/g, '');
      const dir = path.join(ctx.paths.stateDir, 'fixtures', `${d.event.agent}-${ver}`);
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      const name = d.event.native.replace(/[^A-Za-z0-9]/g, '');
      await fs.promises.writeFile(path.join(dir, `${name}.json`), JSON.stringify(redactPayload(d.raw), null, 2) + '\n', { mode: 0o600 });
    },
  };
}
