import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHome, run } from './helpers.ts';
import { fakeTools, makeRepo, write } from './scan-helpers.ts';
import type { Finding } from '../src/review/finding.ts';

test('scan hygiene: large files, merge markers, debug leftovers, focused tests; warnings only', async () => {
  const repo = makeRepo({ 'src/old.ts': 'console.log("pre-existing");\n', 'docs/guide.md': 'Title\n=======\n' });
  write(repo, {
    'src/app.ts': ['export function f() {', '  console.log("debug");', '  // console.log("commented out")', '  debugger;', '  return 1;', '}', ''].join('\n'),
    'test/app.test.ts': ['describe.only("f", () => {', '  console.log("fine in tests");', '  fit("works", () => {});', '  it("ok", () => {});', '});', ''].join('\n'),
    'tool.py': ['import pdb', 'def g():', '    breakpoint()', '    pdb.set_trace()', '    obj.breakpoint()', ''].join('\n'),
    'merge.txt': ['a', '<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> branch', ''].join('\n'),
    'docs/guide.md': 'Title\n=======\nmore\n',
    'assets/big.bin': Buffer.alloc(600 * 1024, 1).toString(),
    'src/fine.ts': 'const profit = (x: number) => x; // fit-ish names are fine\n',
  });
  const r = await run(makeHome(), ['scan', 'hygiene', '--json'], { cwd: repo, scanTools: fakeTools() });
  assert.equal(r.code, 0, r.err);
  const list: Finding[] = JSON.parse(r.out);
  const got = list.map((f) => `${f.severity} ${f.file}:${f.line ?? '-'} ${f.title}`).sort();
  assert.deepEqual(got, [
    'INFO src/app.ts:2 console.log added in non-test code',
    'LOW assets/big.bin:- file over 500 kB',
    'LOW merge.txt:2 merge conflict marker added',
    'LOW merge.txt:4 merge conflict marker added',
    'LOW merge.txt:6 merge conflict marker added',
    'LOW src/app.ts:4 debugger statement added',
    'LOW test/app.test.ts:1 focused test (.only) added',
    'LOW test/app.test.ts:3 focused test (fit / fdescribe) added',
    'LOW tool.py:1 pdb/ipdb set_trace or import added',
    'LOW tool.py:3 breakpoint() added',
    'LOW tool.py:4 pdb/ipdb set_trace or import added',
  ]);
  assert.ok(list.every((f) => f.stage === 'hygiene' && f.source === 'hygiene'));
  assert.ok(!r.out.includes('"debug"'), 'evidence shows the matched token, not the line');
  // the setext heading's ======= in docs/guide.md is not a merge marker, and pre-existing code is not reported
  assert.ok(!list.some((f) => f.file === 'docs/guide.md' || f.file === 'src/old.ts'));
});
