// `snowy vendor herdr [--dry-run]`: refresh content/skills/herdr/SKILL.md from the installed
// herdr (`herdr --skill`) and pin it in snowy.lock to that herdr version. Writes into the repo
// only (like `snowy gen`); commit the result, then `snowy sync` links it as before.
import fs from 'node:fs';
import path from 'node:path';
import { readTextOrNull } from '../core/jsonfile.ts';
import { callHerdr } from '../prune/herdr.ts';
import { frontmatter } from '../prune/doctor.ts';
import type { Ctx } from '../safety/ops.ts';
import { gitTree, loadLock, LOCK_FILE } from './content.ts';
import type { LockEntry } from './content.ts';
import { repoPath } from '../core/layout.ts';

export function vendorHerdr(ctx: Ctx, dryRun: boolean): number {
  const { paths, o } = ctx;
  const v = callHerdr(ctx.herdr ?? null, ['--version']);
  const sk = v.ok ? callHerdr(ctx.herdr ?? null, ['--skill']) : v;
  if (!sk.ok || !v.ok) {
    o.err(`snowy: vendor herdr: ${sk.ok ? 'herdr failed' : sk.why}; nothing was changed`);
    return 1;
  }
  const version = /(\d+\.\d+\.\d+\S*)/.exec(v.out)?.[1];
  if (!version) {
    o.err(`snowy: vendor herdr: can't read a version from \`herdr --version\` ("${v.out.trim().slice(0, 40)}"); nothing was changed`);
    return 1;
  }
  if (frontmatter(sk.out).name !== 'herdr') {
    o.err('snowy: vendor herdr: `herdr --skill` did not print a skill named herdr; nothing was changed');
    return 1;
  }
  const dir = repoPath(paths.repoDir, 'skills', 'herdr');
  const file = path.join(dir, 'SKILL.md');
  const lock = loadLock(paths.repoDir);
  const old: LockEntry = lock.skills.herdr ?? { source: 'https://github.com/herdrdev/herdr', path: 'skills/herdr', license: 'Apache-2.0', licenseFiles: ['shared/licenses/herdr/LICENSE'], vendoredFrom: 'herdr --skill' };
  if (readTextOrNull(file) === sk.out && old.herdrVersion === version) {
    o.out(`vendor herdr: shared/skills/herdr is current (herdr ${version})`);
    return 0;
  }
  o.out(`vendor herdr: ${dryRun ? 'would write' : 'write'} shared/skills/herdr/SKILL.md from \`herdr --skill\` and pin herdr ${version} in ${LOCK_FILE}${old.herdrVersion && old.herdrVersion !== version ? ` (was ${old.herdrVersion})` : ''}`);
  if (dryRun) return 0;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, sk.out);
  const entry: LockEntry = { ...old, tag: `v${version}`, tree: gitTree(dir), vendoredFrom: 'herdr --skill', herdrVersion: version };
  // a commit pins only the version it was checked against
  if (old.herdrVersion !== version) delete entry.commit;
  lock.skills.herdr = entry;
  lock.skills = Object.fromEntries(Object.entries(lock.skills).sort(([a], [b]) => (a < b ? -1 : 1)));
  fs.writeFileSync(path.join(paths.repoDir, LOCK_FILE), JSON.stringify(lock, null, 2) + '\n');
  o.out('vendor herdr: done; commit shared/skills/herdr and snowy.lock, then run `snowy sync`');
  return 0;
}
