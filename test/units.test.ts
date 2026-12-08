import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, detectIndent, parseJsonText, render, roundTrips } from '../src/core/jsonfile.ts';
import { unifiedDiff } from '../src/core/diff.ts';
import { newId } from '../src/core/journal.ts';
import { redactSettings, makeOutput } from '../src/core/redact.ts';
import { classifyCommand, hookBasename, reinsertHooks, removeChains } from '../src/slice1/hooks.ts';
import { addDeny, parseRuleLines, removeDeny } from '../src/slice1/deny.ts';
import { FIX, tempDir } from './helpers.ts';

test('indent detection and style-preserving render', () => {
  for (const [text, indent] of [
    ['{\n  "a": 1\n}\n', '  '],
    ['{\n    "a": 1\n}', '    '],
    ['{\n\t"a": [\n\t\t1\n\t]\n}\n', '\t'],
    ['{}', '  '],
  ] as const) {
    assert.equal(detectIndent(text), indent);
    const doc = parseJsonText('x.json', text, 0o644);
    assert.equal(render(doc), text);
    assert.ok(roundTrips(doc));
  }
  assert.equal(roundTrips(parseJsonText('x.json', '{"a":1}\n', null)), false);
});

test('atomic write keeps mode and refuses when the file changed underneath', () => {
  const dir = tempDir('unit-');
  const f = path.join(dir, 's.json');
  fs.writeFileSync(f, 'one');
  fs.chmodSync(f, 0o604);
  atomicWrite(f, 'two');
  assert.equal(fs.readFileSync(f, 'utf8'), 'two');
  assert.equal(fs.statSync(f).mode & 0o777, 0o604);
  assert.throws(() => atomicWrite(f, 'three', { expectSha: 'not-the-sha' }), /changed on disk/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(dir), ['s.json'], 'no temp files left');
});

test('unified diff', () => {
  assert.equal(unifiedDiff('a\nb\n', 'a\nb\n', 'x', 'y'), '');
  const d = unifiedDiff('1\n2\n3\n4\n5\n6\n7\n8\n9\n', '1\n2\n3\n4\nfive\n6\n7\n8\n9\n', 'a/f', 'b/f');
  assert.equal(d, '--- a/f\n+++ b/f\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n');
  assert.match(unifiedDiff('', 'x\n', 'a', 'b'), /@@ -0,0 \+1,1 @@\n\+x/);
});

test('ids sort in creation order', () => {
  const t = new Date('2026-12-08T00:00:00.000Z');
  const ids = Array.from({ length: 50 }, () => newId(t));
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, 50);
});

test('chain classification and printable basenames', () => {
  assert.equal(classifyCommand("/bin/sh -c 'x' ccdeck-hook node '/Users/a/.claude/agent-dag/hook.js' --provider claude"), 'ccdeck');
  assert.equal(classifyCommand('/Users/a/.config/iterm2/cc-status'), 'cc-status');
  assert.equal(classifyCommand("bash '/Users/a/.claude/hooks/herdr-agent-state.sh' session"), 'herdr');
  assert.equal(hookBasename('python3 /opt/x/guard.py --strict'), 'guard.py');
  assert.equal(hookBasename('FOO=1 /usr/bin/env node ~/bin/thing.js'), 'thing.js');
  assert.equal(hookBasename(''), '<none>');
  assert.equal(hookBasename('cat /plugins/p/hooks/session-start.md'), 'session-start.md');
});

test('remove and re-insert hooks in a mixed group, after the user reordered things', () => {
  const s = {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: '/x/guard.sh' }, { type: 'command', command: '/x/cc-status' }, { type: 'command', command: '/x/lint.sh' }] },
        { hooks: [{ type: 'command', command: '/y/agent-dag/hook.js' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: '/x/cc-status' }] }],
    },
  };
  const { data, removed } = removeChains(s);
  assert.equal(removed.length, 3);
  assert.deepEqual(data, { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/x/guard.sh' }, { type: 'command', command: '/x/lint.sh' }] }] } });
  assert.deepEqual(reinsertHooks(data, removed).data, s);
  // the user added a group in front and re-added one hook by hand
  const edited = structuredClone(data);
  edited.hooks.PreToolUse.unshift({ matcher: 'Edit', hooks: [{ type: 'command', command: '/z/new.sh' }] });
  (edited.hooks as any).Stop = [{ hooks: [{ type: 'command', command: '/x/cc-status' }] }];
  const back = reinsertHooks(edited, removed);
  assert.equal(back.inserted, 2);
  assert.equal(back.skipped, 1);
  const bash = back.data.hooks.PreToolUse.find((g: any) => g.matcher === 'Bash');
  assert.deepEqual(bash.hooks.map((h: any) => h.command), ['/x/guard.sh', '/x/cc-status', '/x/lint.sh']);
  assert.equal(back.data.hooks.Stop.length, 1);
});

test('fixture round trip through remove + reinsert is exact', () => {
  const text = fs.readFileSync(path.join(FIX, 'settings.json'), 'utf8');
  const doc = parseJsonText('s', text, null);
  const { data, removed } = removeChains(doc.data);
  assert.equal(render(doc, reinsertHooks(data, removed).data), text);
});

test('deny rules: parsing, adding once, removing only snowy rules', () => {
  assert.deepEqual(parseRuleLines('# c\n\n ~/.ssh/** \nRead(~/.x)\nBash(rm:*)\n'), ['Read(~/.ssh/**)', 'Read(~/.x)', 'Bash(rm:*)']);
  const base = { permissions: { deny: ['Read(~/.a)'] } };
  const { data, change } = addDeny(base, ['Read(~/.a)', 'Read(~/.b)']);
  assert.deepEqual(change.added, ['Read(~/.b)']);
  data.permissions.deny.push('Read(~/.user)');
  assert.deepEqual(removeDeny(data, change).data, { permissions: { deny: ['Read(~/.a)', 'Read(~/.user)'] } });
  assert.throws(() => addDeny({ permissions: { deny: 'x' } }, ['Read(~/.b)']), /not a list/);
  const real = parseRuleLines(fs.readFileSync(path.join(FIX, '..', '..', 'content', 'permissions', 'deny-read.txt'), 'utf8'));
  assert.ok(real.includes('Read(~/.ssh/**)'));
  assert.ok(real.every((r) => /^Read\(~\/\S+\)$/.test(r)), 'repo rules are home-relative Read rules');
  assert.ok(!real.some((r) => r.includes('.env')), 'project secrets are not denied');
});

test('redaction keeps shape and hides env values and secret-looking keys', () => {
  const r = redactSettings({ env: { A: 'v1', N: { deep: 'v2' } }, apiKeyHelper: '/bin/k', model: 'opus', hooks: { X: [{ command: 'c' }] } });
  assert.deepEqual(r, { env: { A: '<redacted>', N: { deep: '<redacted>' } }, apiKeyHelper: '<redacted>', model: 'opus', hooks: { X: [{ command: 'c' }] } });
  let s = '';
  const o = makeOutput((x) => (s += x), (x) => (s += x));
  o.secrets.add('hunter22');
  o.out('pw=hunter22 and hunter22');
  assert.equal(s, 'pw=<redacted> and <redacted>\n');
});

test('Finder mover: passes the path as an argument, returns the Trash path, explains a blocked Automation prompt', async () => {
  const { finderTrashMover } = await import('../src/slice1/ccdeck.ts');
  const { resolvePaths } = await import('../src/core/paths.ts');
  const dir = tempDir('finder-');
  const item = path.join(dir, 'it"em; rm -rf');
  fs.mkdirSync(item);
  const trash = path.join(dir, 'Trash');
  fs.mkdirSync(trash);
  const paths = { ...resolvePaths({ SNOWY_HOME: dir }), isRealHome: true };
  let seen: string[] = [];
  const mover = finderTrashMover(paths, (args) => {
    seen = args;
    fs.renameSync(args.at(-1)!, path.join(trash, 'x'));
    return path.join(trash, 'x') + '/\n';
  });
  assert.equal(mover(item), path.join(trash, 'x'));
  assert.equal(seen.at(-1), item, 'path is passed as argv, never spliced into the script');
  assert.ok(seen.slice(0, -1).every((a, i) => (i % 2 === 0 ? a === '-e' : !a.includes(item))));
  const blocked = finderTrashMover(paths, () => {
    throw Object.assign(new Error('x'), { stderr: 'execution error: Not authorized to send Apple events to Finder. (-1743)' });
  });
  assert.throws(() => blocked(dir), /Privacy & Security > Automation/);
});
