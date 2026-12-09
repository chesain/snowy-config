// A throwaway home shaped like the real one before Slice 2: ~/.agents/skills with the
// 13 caveman-family skills and the kept ones, relative links in ~/.claude/skills, the
// real-folder herdr copy, synced/ and .trash/, a .skill-lock.json of the real shape,
// CLAUDE.md with the herdr paragraph and the snowy:env block, enabledPlugins with the
// listed ids, ~/AGENTS.md, ~/postman/, herdr's plugin registry and installed plugins.
// All values are synthetic.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { FIX, makeHome, tempDir } from './helpers.ts';
import type { HerdrRunner } from '../src/slice2/herdr.ts';

export const S2 = path.join(FIX, 'slice2');
export const S2_SETTINGS = fs.readFileSync(path.join(S2, 'settings.json'), 'utf8');
export const S2_CLAUDE_MD = fs.readFileSync(path.join(S2, 'CLAUDE.md'), 'utf8');
export const S2_LOCK = fs.readFileSync(path.join(S2, 'skill-lock.json'), 'utf8');
export const S2_REGISTRY = fs.readFileSync(path.join(S2, 'herdr-plugins.json'), 'utf8');

export const REMOVED = [
  'cavecrew',
  'caveman-commit',
  'caveman-compress',
  'caveman-discover',
  'caveman-evidence-review',
  'caveman-explore',
  'caveman-help',
  'caveman-learn',
  'caveman-manage',
  'caveman-optimize',
  'caveman-review',
  'caveman-setup',
  'caveman-stats',
  'find-skills',
];
export const NATIVE = ['investigate-first', 'lean-build', 'migration', 'safe-refactor', 'surgical-patch', 'verify-and-stop'];
export const KEPT = ['caveman', 'llm-artifact', ...NATIVE];

export const HERDR_SKILL = '---\nname: herdr\ndescription: Control Herdr, a terminal multiplexer for coding agents. Use only when the user mentions Herdr.\n---\n\n# herdr\n\nSynthetic skill body.\n';

export function skillMd(name: string): string {
  return `---\nname: ${name}\ndescription: >-\n  Synthetic ${name} skill for snowy tests;\n  folded over two lines.\n---\n\n# ${name}\n\nBody text that is never listed.\n`;
}

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

export type S2Opts = { claudeMd?: string | null; herdrCopy?: string | null };

export function makeSlice2Home(opts: S2Opts = {}): string {
  const home = makeHome({ settings: S2_SETTINGS, leftovers: true });
  const agents = path.join(home, '.agents', 'skills');
  const claude = path.join(home, '.claude', 'skills');
  for (const n of [...REMOVED, ...KEPT]) {
    write(path.join(agents, n, 'SKILL.md'), skillMd(n));
    if (n.startsWith('caveman-l') || NATIVE.includes(n)) write(path.join(agents, n, 'agents', 'openai.yaml'), `interface:\n  default_prompt: "$${n}"\n`);
    fs.mkdirSync(claude, { recursive: true });
    fs.symlinkSync(`../../.agents/skills/${n}`, path.join(claude, n));
  }
  write(path.join(agents, 'herdr', 'SKILL.md'), HERDR_SKILL);
  if (opts.herdrCopy !== null) write(path.join(claude, 'herdr', 'SKILL.md'), opts.herdrCopy ?? HERDR_SKILL);
  write(path.join(claude, 'synced', 'bucket-1', 'pdf', 'SKILL.md'), skillMd('pdf'));
  write(path.join(claude, 'synced', 'bucket-1', 'manifest.json'), '{}\n');
  write(path.join(claude, '.trash', '1796364423918-x', 'SKILL.md'), skillMd('old'));
  write(path.join(home, '.agents', '.skill-lock.json'), S2_LOCK);
  if (opts.claudeMd !== null) write(path.join(home, '.claude', 'CLAUDE.md'), opts.claudeMd ?? S2_CLAUDE_MD);
  write(path.join(home, 'AGENTS.md'), '<API_TASKS>\nSynthetic Postman bootstrap note.\n</API_TASKS>\n');
  for (const d of ['collections', 'environments', 'files', 'flows']) fs.mkdirSync(path.join(home, 'postman', d), { recursive: true });
  write(path.join(home, 'postman', 'files', 'readme.txt'), 'synthetic\n');
  write(path.join(home, '.config', 'herdr', 'plugins.json'), S2_REGISTRY);
  write(path.join(home, '.config', 'herdr', 'plugins', 'config', 'testy-cool.herdr-sidebar', 'settings.json'), '{"theme":"x"}\n');
  // installed plugins: two enabled ones with skills and a command, one listed for disabling
  const cache = path.join(home, '.claude', 'plugins', 'cache');
  const inst = (id: string, ver: string, skills: string[], cmds: string[] = []): any => {
    const dir = path.join(cache, ...id.split('@').reverse(), ver);
    for (const s of skills) write(path.join(dir, 'skills', s, 'SKILL.md'), skillMd(s));
    for (const c of cmds) write(path.join(dir, 'commands', `${c}.md`), `---\ndescription: Synthetic ${c} command\n---\nbody\n`);
    return [{ scope: 'user', installPath: dir, version: ver }];
  };
  const installed = {
    version: 2,
    plugins: {
      'postman@anthropic-plugin-directory': inst('postman@anthropic-plugin-directory', '2.0.0', ['api-testing', 'api-mocking']),
      'postman@claude-plugins-official': inst('postman@claude-plugins-official', '2.5.0', ['api-testing', 'api-mocking']),
      'slack@anthropic-plugin-directory': inst('slack@anthropic-plugin-directory', '1.9.0', ['slack-search'], ['standup', 'tasks/build']),
      'github@anthropic-plugin-directory': inst('github@anthropic-plugin-directory', 'c089', []),
    },
  };
  // a manifest that adds a skills folder of its own (like the Notion plugin's "./skills/notion/")
  const slack = installed.plugins['slack@anthropic-plugin-directory'][0].installPath;
  write(path.join(slack, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'slack', skills: './skills/extra/' }) + '\n');
  write(path.join(slack, 'skills', 'extra', 'slack-digest', 'SKILL.md'), skillMd('slack-digest'));
  write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify(installed, null, 2) + '\n');
  return home;
}

/** A fake herdr: `--skill` prints `skill`; `plugin unlink <id>` edits the sandbox registry. */
export function fakeHerdr(home: string, skill: string = HERDR_SKILL): { run: HerdrRunner; calls: string[][] } {
  const calls: string[][] = [];
  const reg = path.join(home, '.config', 'herdr', 'plugins.json');
  return {
    calls,
    run: (args) => {
      calls.push(args);
      if (args.length === 1 && args[0] === '--skill') return skill;
      if (args[0] === 'plugin' && args[1] === 'unlink' && args[2]) {
        const list = JSON.parse(fs.readFileSync(reg, 'utf8'));
        const next = list.filter((x: any) => x.plugin_id !== args[2]);
        if (next.length === list.length) throw Object.assign(new Error(`plugin ${args[2]} is not installed`), { stderr: `error: plugin ${args[2]} is not installed` });
        fs.writeFileSync(reg, JSON.stringify(next, null, 2) + '\n');
        fs.rmSync(path.join(home, '.config', 'herdr', 'plugins', 'config', args[2]), { recursive: true, force: true });
        return `unlinked ${args[2]}\n`;
      }
      throw new Error(`fake herdr: unexpected ${args.join(' ')}`);
    },
  };
}

/** Every path under dir: type, mode, content hash, and for symlinks the raw target. */
export function fullSnapshot(dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      const rel = path.relative(dir, p);
      if (skip(rel)) continue;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(p)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${st.mode & 0o7777}`;
        walk(p);
      } else out[rel] = `file ${st.mode & 0o7777} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`;
    }
  };
  walk(dir);
  return out;
}

/** A copy of the fixture repo whose content/ lists can be edited by one test. */
export function repoCopy(): string {
  const dir = tempDir('repo-');
  fs.cpSync(path.join(FIX, 'repo'), dir, { recursive: true });
  return dir;
}

export const isSnowyData = (rel: string): boolean => rel === '.local' || rel.startsWith('.local/');
