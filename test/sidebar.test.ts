// Slice 8c: snowy draws herdr's sidebar rows. The generated block (golden file), its checks and
// refusals, `snowy switch sidebar on|off` round trips (unchanged file, a user edit, a herdr-radar
// rewrite), reload statuses with rollback, --dry-run, the doctor section, and that nothing reaches
// the real home. All in throwaway homes with a fake herdr socket and invented names.
// SNOWY_UPDATE_GOLDEN=1 rewrites the golden file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { FIX, journalLines, run, snapshot, tempDir } from './helpers.ts';
import { LAYOUT_FILE, OVERLAY, RADAR_PID, RADAR_SIDEBAR, SIDEBAR_CONFIG, fakeCaller, sideHome, sideOpts } from './sidebar-helpers.ts';
import { RADAR_BLOCK, SNOWY_BLOCK, buildBlock, callerFor, checkTables, parseLayout, parseOverlay, planOn, realConfigCheck, revertSidebar, sidebarOwner } from '../src/slice8/sidebar.ts';
import { VIEW } from '../src/slice8/sideview.ts';
import { isTable, parseToml, toTable } from '../src/slice8/sidetoml.ts';
import { resolvePaths } from '../src/core/paths.ts';

const GOLD = path.join(FIX, '..', 'golden', 'sidebar', 'block.toml');
const layout = parseLayout(fs.readFileSync(LAYOUT_FILE, 'utf8'));
const overlay = parseOverlay(OVERLAY);
const tables = (block: string): any => toTable(parseToml(block));
const tokens = (row: any[]): string[] => row.map((c) => (typeof c === 'string' ? c : c.token));
const sha = (f: string): string | null => (fs.existsSync(f) ? crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null);
const REAL_CONF = path.join(os.homedir(), '.config', 'herdr', 'config.toml');
const realBefore = sha(REAL_CONF);

test('the generated block matches the golden file', () => {
  const b = buildBlock(RADAR_SIDEBAR, layout, overlay);
  if (process.env.SNOWY_UPDATE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLD), { recursive: true });
    fs.writeFileSync(GOLD, b.block);
  }
  assert.equal(b.block, fs.readFileSync(GOLD, 'utf8'), 'golden sidebar/block.toml (SNOWY_UPDATE_GOLDEN=1 rewrites it)');
  assert.deepEqual(b.notes, []);
  assert.deepEqual(checkTables(b.tables), []);
});

test('the block: same tables and cells, snowy cells on the title row, the tree rows after it, snowy\'s gap, dark styles, overlay rules only', () => {
  const t = tables(buildBlock(RADAR_SIDEBAR, layout, overlay).block);
  const r = tables(RADAR_SIDEBAR);
  const a = t.ui.sidebar.agents;
  assert.deepEqual(Object.keys(a.rows_by_agent), ['claude', 'gemini'], 'no new rows_by_agent keys');
  for (const rows of [a.rows, a.rows_by_agent.claude, a.rows_by_agent.gemini]) {
    assert.equal(rows.length, 9);
    assert.deepEqual(tokens(rows[2]), ['$snowy_tree', '$split_mark', '$logo', '$logo_working', '$logo_stale', '$snowy_kind', '$title_working', '$title_done', '$title_blocked', '$title_idle']);
    // Slice 8d: the session tree right after the title row; snowy's gap in place of herdr-radar's
    assert.deepEqual(rows.slice(3).map(tokens), [['$snowy_sub1'], ['$snowy_sub2'], ['$snowy_sub3'], ['$snowy_sub_more'], ['$snowy_turn', '$snowy_turn_state', '$snowy_unrev'], ['$snowy_gap']]);
    // the same cells as herdr-radar's, minus snowy's, and its gap swapped
    assert.deepEqual(rows.map((row: any[]) => tokens(row).filter((x) => !x.startsWith('$snowy_'))).filter((x: string[]) => x.length), r.ui.sidebar.agents.rows.map(tokens).filter((x: string[]) => x[0] !== '$gap'));
  }
  assert.ok(!JSON.stringify(t).includes('"$gap"'), 'herdr-radar\'s gap cell is gone from every agent layout');
  const cell = (rows: any[], tok: string): any => rows.flat().find((c: any) => c.token === tok);
  // [style]: today's dark look replaces herdr-radar's colours; [style.by_agent.claude] on top
  assert.equal(cell(a.rows, '$title_working').fg, '#FFCA80');
  assert.equal(cell(a.rows_by_agent.claude, '$title_working').fg, '#FFB68B');
  assert.equal(cell(a.rows_by_agent.gemini, '$title_working').fg, '#A3C5FF');
  assert.equal(cell(t.ui.sidebar.spaces.rows, '$space_blocked').fg, '#FFA5A9');
  // logo rules stay herdr-radar's; workspace rules come from the overlay only
  assert.deepEqual(cell(a.rows, '$logo').rules, [{ contains: '', fg: '#D0A070' }]);
  assert.deepEqual(cell(a.rows, '$group').rules.map((x: any) => x.contains), ['alpha project', 'gamma']);
  assert.equal(cell(a.rows, '$group_stale').rules, undefined);
  assert.deepEqual(t.ui.sidebar.spaces.rows[1].slice(1), ['git_status', 'branch']);
  assert.equal(t.ui.sidebar.spaces.row_gap, 0);
  // the kind cell hides ◆ ◇ ◈, so only ⑂ shows
  const kind = cell(a.rows, '$snowy_kind');
  assert.deepEqual(kind.rules.map((x: any) => [x.equals, x.hide]), [['◆', true], ['◇', true], ['◈', true]]);
});

test('without an overlay the workspace rules are left out, with a warning', () => {
  const b = buildBlock(RADAR_SIDEBAR, layout, null);
  const t = tables(b.block);
  assert.equal(t.ui.sidebar.agents.rows[0][0].rules, undefined);
  assert.equal(t.ui.sidebar.spaces.rows[0][1].rules, undefined);
  assert.match(b.notes.join('\n'), /no overlay file: herdr-radar's 3 workspace colour rules are left out/);
  assert.match(buildBlock(RADAR_SIDEBAR, layout, { $nope: [] }).notes.join('\n'), /\$nope, which is not a workspace token/);
});

test('checks: unknown agent key, more than 16 cells, rules, colours, fields', () => {
  const t = (s: string): string[] => checkTables(toTable(parseToml(s)));
  assert.match(t('[ui.sidebar.agents]\nrows = [["$a"]]\n[ui.sidebar.agents.rows_by_agent]\nnotanagent = [["$a"]]\n').join(), /rows_by_agent\.notanagent: not an agent herdr knows/);
  const wide = Array.from({ length: 17 }, (_, i) => `"$c${i}"`).join(', ');
  assert.match(t(`[ui.sidebar.agents]\nrows = [[${wide}]]\n`).join(), /17 cells \(herdr allows 16\)/);
  const many = Array.from({ length: 17 }, (_, i) => `{ equals = "${i}", hide = true }`).join(', ');
  assert.match(t(`[ui.sidebar.agents]\nrows = [[{ token = "$a", rules = [${many}] }]]\n`).join(), /17 rules/);
  assert.match(t('[ui.sidebar.agents]\nrows = [[{ token = "$a", fg = "red" }]]\n').join(), /not #RGB or #RRGGBB/);
  assert.match(t('[ui.sidebar.agents]\nrows = [[{ token = "$a", bg = "#000" }]]\n').join(), /unknown cell field bg/);
  assert.match(t('[ui.sidebar.agents]\nrows = [[{ token = "$a", rules = [{ equals = "x", contains = "y", hide = true }] }]]\n').join(), /exactly one of/);
  assert.match(t('[ui.sidebar.agents]\nrows = [[{ token = "state_icon", rules = [{ equals = "x", hide = true }] }]]\n').join(), /state_icon: takes no rules/);
  assert.match(t('[ui.sidebar.agents]\nrows = [["nosuchbuiltin"]]\n').join(), /unknown token/);
  assert.deepEqual(t('[ui.sidebar.agents]\nrows = [[{ token = "$a", fg = "#abc", rules = [{ gt = 3, fg = "#ffffff" }] }]]\n'), []);
  // a herdr-radar title row of 15 cells has no room for snowy's two
  const full = RADAR_SIDEBAR.replace('{ token = "$title_idle", fg = "#191919", bold = false, dim = false }', Array.from({ length: 8 }, (_, i) => `{ token = "$title_x${i}" }`).join(', '));
  const p = planOn(SIDEBAR_CONFIG.replace(RADAR_SIDEBAR, full), layout, overlay);
  assert.equal(p.ok, false);
  assert.match((p as any).why.join(), /17 cells/);
});

test('planOn refuses duplicate tables, a missing block, an existing snowy block; owner says who has the tables', () => {
  assert.equal(sidebarOwner(SIDEBAR_CONFIG), 'herdr-radar');
  const dup = SIDEBAR_CONFIG + '\n[ui.sidebar.spaces]\nrow_gap = 1\n';
  assert.match((planOn(dup, layout, overlay) as any).why.join(), /\[ui\.sidebar\.spaces\] declares a sidebar table outside the managed blocks/);
  assert.equal(sidebarOwner(dup), 'broken');
  const none = SIDEBAR_CONFIG.replace(RADAR_SIDEBAR, '');
  assert.match((planOn(none, layout, overlay) as any).why.join(), /herdr-radar's sidebar block is not in config\.toml/);
  assert.equal(sidebarOwner(none), 'nobody');
  const p = planOn(SIDEBAR_CONFIG, layout, overlay);
  assert.ok(p.ok);
  assert.equal(sidebarOwner(p.next), 'snowy');
  assert.match((planOn(p.next, layout, overlay) as any).why.join(), /already in config\.toml/);
  // everything outside the block is byte for byte the same
  const i = SIDEBAR_CONFIG.indexOf(RADAR_BLOCK.begin);
  assert.equal(p.next.slice(0, i), SIDEBAR_CONFIG.slice(0, i));
  assert.ok(p.next.endsWith(SIDEBAR_CONFIG.slice(SIDEBAR_CONFIG.indexOf(RADAR_BLOCK.end) + RADAR_BLOCK.end.length + 1)));
  // revert: snowy's block back to herdr-radar's
  assert.equal(revertSidebar(p.next, { radar: p.radar }).text, SIDEBAR_CONFIG);
  assert.equal(revertSidebar(SIDEBAR_CONFIG, { radar: p.radar }).text, SIDEBAR_CONFIG);
});

test('herdr config check accepts the generated file (real herdr, read-only, skipped without herdr)', (t) => {
  let ok = true;
  try {
    execFileSync('herdr', ['--version'], { stdio: 'ignore' });
  } catch {
    ok = false;
  }
  if (!ok) return t.skip('herdr is not installed');
  const p = planOn(SIDEBAR_CONFIG, layout, overlay);
  assert.ok(p.ok);
  const tmp = tempDir('herdr-check-');
  const check = (text: string): string => {
    try {
      return execFileSync('herdr', ['config', 'check'], { input: text, env: { PATH: process.env.PATH, HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_STATE_HOME: path.join(tmp, 'state'), HERDR_CONFIG_PATH: '/dev/stdin' }, encoding: 'utf8' }).trim();
    } catch (e: any) {
      return `FAILED ${e.stdout}${e.stderr}`;
    }
  };
  assert.equal(check(p.next), 'config: ok');
  assert.match(check(p.next + '\n[ui.sidebar.spaces]\nrow_gap = 1\n'), /^FAILED/, 'a duplicate table is caught');
  assert.deepEqual(fs.readdirSync(tmp), [], 'herdr config check wrote nothing');
});

test('switch sidebar on, then off: an unchanged file gets its exact bytes back; both reloads checked', async () => {
  const h = sideHome();
  const caller = fakeCaller();
  const checked: string[] = [];
  const on = await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller, (t) => (checked.push(t), { ok: true, out: 'config: ok' })) });
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /herdr-radar's sidebar block → snowy's block/);
  assert.match(on.out, /herdr reloaded its config: applied/);
  assert.match(on.out, /herdr-radar's order grouped \(its default; no flag file\) → off/);
  assert.match(on.out, /Agents list now in snowy's order/);
  const after = fs.readFileSync(h.conf, 'utf8');
  assert.equal(sidebarOwner(after), 'snowy');
  assert.deepEqual(checked, [after], 'herdr config check saw exactly the text that was written');
  assert.deepEqual(caller.calls.map((c) => c[0]), ['server.reload_config', 'agent.view.set']);
  assert.deepEqual(caller.calls[1][1], VIEW);
  assert.equal(fs.readFileSync(h.flag, 'utf8'), 'off', 'herdr-radar\'s order off, written as herdr-radar writes it');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.home, '.local', 'state', 'snowy', 'herdr', 'sidebar.json'), 'utf8')).status, 'applied');
  const again = await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) });
  assert.match(again.out, /already on/);
  const off = await run(h.home, ['switch', 'sidebar', 'off'], { env: h.env, ...sideOpts(caller) });
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /restoring .*config\.toml from backup/);
  assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG);
  assert.equal(fs.existsSync(h.flag), false, 'herdr-radar\'s flag file gone again: its default order');
  assert.match(off.out, /snowy's order released \(herdr-radar puts its order back within 15 s\)/);
  assert.deepEqual(caller.calls.map((c) => c[0]), ['server.reload_config', 'agent.view.set', 'server.reload_config', 'agent.view.clear']);
  assert.deepEqual(caller.calls[3][1], { source: 'snowy' });
});

test('herdr-radar\'s order: a chosen order comes back byte for byte; one the user changed since is left alone; off already: no edit', async () => {
  for (const [before, since, end] of [['recent', null, 'recent'], ['grouped\n', 'grouped', 'grouped'], ['off', null, 'off']] as const) {
    const h = sideHome();
    fs.writeFileSync(h.flag, before);
    const caller = fakeCaller();
    const on = await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) });
    assert.equal(on.code, 0, on.err);
    assert.equal(fs.readFileSync(h.flag, 'utf8'), 'off', before);
    if (before === 'off') assert.match(on.out, /nothing to change in .*agent-view\.on/);
    if (since !== null) fs.writeFileSync(h.flag, since); // the user picks herdr-radar's order again (its settings popup writes it bare)
    const off = await run(h.home, ['switch', 'sidebar', 'off'], { env: h.env, ...sideOpts(caller) });
    assert.equal(off.code, 0, off.err);
    assert.equal(fs.readFileSync(h.flag, 'utf8'), since === null ? before : end, before);
    if (since !== null) assert.match(off.err, /herdr-radar's order was changed since \(now "grouped"\); left as is/);
    assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG);
  }
});

test('off after a user edit elsewhere: only snowy\'s block goes back; the edit stays', async () => {
  const h = sideHome();
  const caller = fakeCaller();
  assert.equal((await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) })).code, 0);
  fs.writeFileSync(h.conf, fs.readFileSync(h.conf, 'utf8').replace('sidebar_width = 36', 'sidebar_width = 40'));
  const off = await run(h.home, ['switch', 'sidebar', 'off'], { env: h.env, ...sideOpts(caller) });
  assert.equal(off.code, 0, off.err);
  assert.match(off.err, /undoing only snowy's part: snowy's sidebar block swapped back for herdr-radar's/);
  assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG.replace('sidebar_width = 36', 'sidebar_width = 40'));
});

test('off after herdr-radar rewrote its tab-bar block: that rewrite stays, its sidebar block comes back', async () => {
  const h = sideHome();
  const caller = fakeCaller();
  assert.equal((await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) })).code, 0);
  const rewrite = (s: string): string => s.replace(/# >>> herdr-radar tab-bar block[\s\S]*?# <<< herdr-radar tab-bar block/, '# >>> herdr-radar tab-bar block\ntab_bar_right = [{ type = "zoom" }]\n# <<< herdr-radar tab-bar block');
  fs.writeFileSync(h.conf, rewrite(fs.readFileSync(h.conf, 'utf8')));
  assert.equal((await run(h.home, ['switch', 'sidebar', 'off'], { env: h.env, ...sideOpts(caller) })).code, 0);
  assert.equal(fs.readFileSync(h.conf, 'utf8'), rewrite(SIDEBAR_CONFIG));
});

for (const status of ['partial', 'failed', 'no answer'] as const) {
  test(`reload answers ${status}: the old bytes go back, herdr reloads again, exit 1`, async () => {
    const h = sideHome();
    const caller = fakeCaller([status, 'applied']);
    const r = await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) });
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`herdr's reload answered ${status}`));
    assert.match(r.err, /reloaded the old config: applied/);
    assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG);
    assert.deepEqual(caller.calls.map((c) => c[0]), ['server.reload_config', 'server.reload_config']);
    const j = journalLines(h.home).map((l) => JSON.parse(l));
    assert.deepEqual(j.map((x) => [x.op, x.details.method ?? x.details.feature]), [['edit', 'sidebar'], ['revert', 'rollback']]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.home, '.local', 'state', 'snowy', 'herdr', 'sidebar.json'), 'utf8')).action, 'rollback');
    assert.match((await run(h.home, ['switch', 'sidebar', 'off'], { env: h.env, ...sideOpts(caller) })).out, /nothing to undo/);
  });
}

test('refusals change nothing: herdr-radar missing or stopped, a failing herdr config check, a bad overlay', async () => {
  const cases: [string, ReturnType<typeof sideHome>, any, RegExp][] = [];
  cases.push(['not installed', sideHome({ radar: false }), {}, /herdr-radar \(hhdebb\.herdr-radar\) is not installed/]);
  cases.push(['stopped', sideHome(), { sidebar: { check: () => ({ ok: true, out: '' }), alive: () => false } }, /daemon is not running \(stopped\)/]);
  cases.push(['config check', sideHome(), { sidebar: { check: (t: string) => (t.includes(SNOWY_BLOCK.begin) ? { ok: false, out: 'config: issues found\nsidebar rows may contain at most 16 tokens' } : { ok: true, out: 'config: ok' }), alive: (p: number) => p === RADAR_PID } }, /herdr config check` finds problems/]);
  cases.push(['overlay', sideHome({ overlay: '"$group" = [{ contains = "x", fg = "blue" }]\n' }), {}, /rule field fg has a bad value/]);
  cases.push(['no block', sideHome({ conf: SIDEBAR_CONFIG.replace(RADAR_SIDEBAR, '') }), {}, /not in config\.toml/]);
  for (const [name, h, extra, why] of cases) {
    const caller = fakeCaller();
    const before = snapshot(h.home);
    const r = await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller), ...extra });
    assert.equal(r.code, 1, name);
    assert.match(r.err, why, name);
    assert.deepEqual(snapshot(h.home), before, `${name}: nothing written`);
    assert.deepEqual(caller.calls, [], `${name}: herdr not reloaded`);
  }
});

test('--dry-run prints the change and writes nothing', async () => {
  const h = sideHome();
  const caller = fakeCaller();
  const before = snapshot(h.home);
  const r = await run(h.home, ['switch', 'sidebar', 'on', '--dry-run'], { env: h.env, ...sideOpts(caller) });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\+# >>> snowy sidebar/);
  assert.match(r.out, /-# >>> herdr-radar sidebar block/);
  assert.deepEqual(snapshot(h.home), before);
  assert.deepEqual(caller.calls, []);
});

test('uninstall undoes the sidebar and reloads herdr', async () => {
  const h = sideHome();
  const caller = fakeCaller();
  assert.equal((await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(caller) })).code, 0);
  const u = await run(h.home, ['uninstall'], { env: h.env, ...sideOpts(caller) });
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.readFileSync(h.conf, 'utf8'), SIDEBAR_CONFIG);
  assert.equal(fs.existsSync(h.flag), false);
  assert.deepEqual(caller.calls.map((c) => c[0]), ['server.reload_config', 'agent.view.set', 'server.reload_config', 'agent.view.clear']);
});

test('doctor: owner, herdr-radar, last reload, snowy tokens on live panes, a warning when herdr-radar tokens are missing', async () => {
  const h = sideHome();
  assert.equal((await run(h.home, ['switch', 'sidebar', 'on'], { env: h.env, ...sideOpts(fakeCaller()) })).code, 0);
  const panes = [
    { pane_id: 'w1:p1', agent: 'claude', tokens: { logo: '', title_working: 'x', snowy_kind: '⑂', snowy_busy: '⋯2', snowy_unrev: '●3', snowy_sort: '0001' } },
    { pane_id: 'w1:p2', agent: 'codex', tokens: { snowy_kind: '◇' } },
    { pane_id: 'w1:p3', agent: null, tokens: {} },
  ];
  const d = await run(h.home, ['doctor'], { env: h.env, ...sideOpts(fakeCaller([], panes)) });
  assert.match(d.out, /Sidebar \(Slices 8c, 8d\)/);
  assert.match(d.out, /agent order: snowy's session tree .*; herdr-radar's order: off/);
  assert.match(d.out, /sidebar tables: snowy's block/);
  assert.match(d.out, new RegExp(`herdr-radar: installed, daemon running \\(pid ${RADAR_PID}\\)`));
  assert.match(d.out, /last reload: applied \(on, /);
  assert.match(d.out, /agent panes: w1:p1 claude ⑂ ⋯2 ●3; w1:p2 codex ◇/);
  assert.match(d.out, /tree marks: ◆ Claude · ◇ Codex · ◈ other \(no herdr-radar settings\)/);
  assert.match(d.out, /warning: herdr-radar's tokens are missing on 1 of 2 agent panes \(w1:p2\)/);
  const j = JSON.parse((await run(h.home, ['doctor', '--json'], { env: h.env, ...sideOpts(fakeCaller([], panes)) })).out);
  assert.equal(j.sidebar.owner, 'snowy');
  assert.deepEqual(j.sidebar.panes.map((p: any) => p.missing), [false, true]);
  // a trial home never asks herdr unless a caller is injected
  const none = await run(h.home, ['doctor'], { env: h.env });
  assert.match(none.out, /herdr not asked/);
});

test('the real home is never touched: no default herdr caller or config check outside it', () => {
  const trial = resolvePaths({ SNOWY_HOME: tempDir('home-') });
  assert.equal(callerFor({ paths: trial }), null);
  assert.throws(() => realConfigCheck(trial)(SIDEBAR_CONFIG), /outside the real home/);
  assert.equal(sha(REAL_CONF), realBefore, "herdr's real config.toml is unchanged");
});

test('sidetoml: escapes, literal strings, dotted keys; refuses what it does not read', () => {
  const t = toTable(parseToml(`a = "x\\u00e9\\"y" # c\nb = 'lit\\eral'\n[s.t]\nc.d = [1, -2, true, { e = [] },]\n`));
  assert.deepEqual(t, { a: 'xé"y', b: 'lit\\eral', s: { t: { c: { d: [1, -2, true, { e: [] }] } } } });
  assert.ok(isTable(t.s));
  assert.throws(() => parseToml('[[a]]\n'), /line 1: arrays of tables/);
  assert.throws(() => parseToml('a = """x"""\n'), /multi-line strings/);
  assert.throws(() => parseToml('a = 1.5\n'), /unsupported value/);
  assert.throws(() => toTable(parseToml('[a]\nb = 1\n[a]\nc = 2\n')), /line 3: table \[a\] is declared twice/);
  assert.throws(() => parseToml('a = 1\na = 2\n') && toTable(parseToml('a = 1\na = 2\n')), /defined twice/);
});
