// `snowy switch shell-path on|off`: the ~/.zshrc block that puts ~/.local/bin on PATH, its dry run,
// the cases it leaves alone, and the doctor line. Every home is a throwaway one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { envFor, makeHome, run, snapshot } from './helpers.ts';

const BLOCK = '# snowy:shell-path:begin\nexport PATH="$HOME/.local/bin:$PATH"\n# snowy:shell-path:end\n';
const zsh = (home: string, extra: NodeJS.ProcessEnv = {}) => ({ env: envFor(home, { PATH: '/usr/bin:/bin', SHELL: '/bin/zsh', ...extra }) });
const zshrc = (home: string) => path.join(home, '.zshrc');

test('shell-path on: a dry run writes nothing; on creates ~/.zshrc with the block; again: nothing; off: gone', async () => {
  const home = makeHome();
  const before = snapshot(home);
  const dry = await run(home, ['switch', 'shell-path', 'on', '--dry-run'], zsh(home));
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /shell-path: would put ~\/\.local\/bin on PATH at the end of ~\/\.zshrc, adding:\n\+# snowy:shell-path:begin\n\+export PATH="\$HOME\/\.local\/bin:\$PATH"\n/);
  assert.deepEqual(snapshot(home), before);
  const on = await run(home, ['switch', 'shell-path', 'on'], zsh(home));
  assert.equal(on.code, 0, on.err);
  assert.match(on.out, /shell-path: put ~\/\.local\/bin on PATH at the end of ~\/\.zshrc \(new terminals pick it up\)/);
  assert.equal(fs.readFileSync(zshrc(home), 'utf8'), BLOCK);
  const doc = await run(home, ['doctor'], zsh(home));
  assert.match(doc.out, /~\/\.local\/bin on PATH: no \(~\/\.zshrc adds it; open a new terminal\)/);
  const again = await run(home, ['switch', 'shell-path', 'on'], zsh(home));
  assert.match(again.out, /shell-path: nothing to change in ~\/\.zshrc/);
  const off = await run(home, ['switch', 'shell-path', 'off'], zsh(home));
  assert.equal(off.code, 0, off.err);
  assert.equal(fs.existsSync(zshrc(home)), false, 'the file snowy created is gone');
});

test('shell-path on appends to an existing ~/.zshrc; off leaves the user\'s lines, including later ones', async () => {
  const home = makeHome();
  fs.writeFileSync(zshrc(home), 'alias ll="ls -l"\nexport SOME_TOKEN=secret-value\n');
  const dry = await run(home, ['switch', 'shell-path', 'on', '--dry-run'], zsh(home));
  assert.doesNotMatch(dry.out + dry.err, /secret-value|alias ll/, 'a dry run never shows what is already in ~/.zshrc');
  fs.writeFileSync(zshrc(home), 'alias ll="ls -l"\n');
  assert.equal((await run(home, ['switch', 'shell-path', 'on'], zsh(home))).code, 0);
  assert.equal(fs.readFileSync(zshrc(home), 'utf8'), `alias ll="ls -l"\n\n${BLOCK}`);
  fs.appendFileSync(zshrc(home), 'export EDITOR=vim\n');
  const off = await run(home, ['switch', 'shell-path', 'off'], zsh(home));
  assert.equal(off.code, 0, off.err);
  assert.equal(fs.readFileSync(zshrc(home), 'utf8'), 'alias ll="ls -l"\nexport EDITOR=vim\n', 'snowy\'s separator goes too');
});

test('shell-path on changes nothing when ~/.local/bin is on PATH, ~/.zshrc has it, or the shell is not zsh', async () => {
  const home = makeHome();
  const before = snapshot(home);
  const onPath = await run(home, ['switch', 'shell-path', 'on'], zsh(home, { PATH: `${path.join(home, '.local', 'bin')}:/usr/bin` }));
  assert.match(onPath.out, /shell-path: ~\/\.local\/bin is on PATH already; nothing to change/);
  const bash = await run(home, ['switch', 'shell-path', 'on'], zsh(home, { SHELL: '/bin/bash' }));
  assert.match(bash.out, /shell-path: skipped: the shell is \/bin\/bash, not zsh; put ~\/\.local\/bin on PATH in its startup file/);
  const doc = await run(home, ['doctor'], zsh(home));
  assert.match(doc.out, /~\/\.local\/bin on PATH: no \(`snowy switch shell-path on` adds it for zsh\)/);
  assert.deepEqual(snapshot(home), before);
  fs.writeFileSync(zshrc(home), 'export PATH="$HOME/.local/bin:$PATH"\n');
  const has = await run(home, ['switch', 'shell-path', 'on'], zsh(home));
  assert.match(has.out, /shell-path: ~\/\.zshrc already puts \.local\/bin on PATH; open a new terminal to pick it up/);
  assert.equal(fs.readFileSync(zshrc(home), 'utf8'), 'export PATH="$HOME/.local/bin:$PATH"\n');
});
