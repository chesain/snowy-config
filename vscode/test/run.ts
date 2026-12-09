// Electron tests: download VS Code into .vscode-test/ (once), build the fixture world in a temp
// folder, and run test/suite in a real VS Code window opened on repo A.
//
// Isolation (never touch the user's keychain, VS Code data or snowy state):
// - HOME stays the real one. Pointing HOME elsewhere makes Electron's safeStorage look for a
//   keychain that does not exist, and macOS then shows a "Keychain Not Found" dialog.
// - --use-mock-keychain (Chromium: a mock keychain instead of the login keychain) and
//   --use-inmemory-secretstorage (VS Code: secrets in memory) keep the keychain out entirely.
// - --user-data-dir and --extensions-dir point into a per-run folder under .vscode-test that is
//   removed afterwards; --disable-extensions, --disable-telemetry, --disable-crash-reporter.
// - snowy's state goes to the temp folder through SNOWY_HOME and XDG_STATE_HOME (the extension
//   honours XDG_STATE_HOME only inside SNOWY_HOME when SNOWY_HOME is not the real home).
// Run: npm test (compiles first). SNOWY_VSCODE_VERSION picks the build (default 1.149.0);
// SNOWY_ELECTRON_ONLY=<n> runs only the first n tests (a short smoke run).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runTests } from '@vscode/test-electron';
import { buildFixture } from './fixture.ts';

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = path.join(ext, '.vscode-test');
fs.mkdirSync(cache, { recursive: true });
const fx = buildFixture();
const fxFile = path.join(fx.root, 'fixture.json');
fs.writeFileSync(fxFile, JSON.stringify(fx, null, 2));
// VS Code's IPC socket lives in the user-data folder: keep that path short (unix sockets: 104 bytes)
const run = fs.mkdtempSync(path.join(cache, 'run-'));

let code = 1;
try {
  code = await runTests({
    version: process.env.SNOWY_VSCODE_VERSION || '1.149.0',
    cachePath: cache,
    extensionDevelopmentPath: ext,
    extensionTestsPath: path.join(ext, 'out', 'test', 'suite', 'index.js'),
    launchArgs: [
      fx.repoA.worktree,
      '--use-mock-keychain',
      '--use-inmemory-secretstorage',
      '--disable-extensions',
      // built-in auth extensions read VS Code's secret storage at start (in memory here); keep them off
      '--disable-extension',
      'vscode.github-authentication',
      '--disable-extension',
      'vscode.microsoft-authentication',
      '--disable-telemetry',
      '--disable-crash-reporter',
      '--skip-welcome',
      '--skip-release-notes',
      '--user-data-dir',
      path.join(run, 'data'),
      '--extensions-dir',
      path.join(run, 'ext'),
    ],
    extensionTestsEnv: {
      SNOWY_HOME: fx.home,
      XDG_STATE_HOME: fx.stateHome,
      SNOWY_TEST_FIXTURE: fxFile,
      SNOWY_ELECTRON_ONLY: process.env.SNOWY_ELECTRON_ONLY,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  // the window closed: its heartbeat must be gone (deactivate)
  const wdir = path.join(fx.state, 'vscode', 'windows');
  const left = fs.existsSync(wdir) ? fs.readdirSync(wdir).filter((n) => n.endsWith('.json')) : [];
  if (left.length) {
    console.error(`not ok - heartbeat removed on deactivate: ${left.join(', ')} left`);
    code = 1;
  } else console.log('ok - heartbeat removed on deactivate');
} catch (e: any) {
  console.error(`electron tests failed: ${e?.message ?? e}`);
  code = 1;
} finally {
  stopLeftovers();
  if (process.env.SNOWY_TEST_KEEP !== '1') {
    fs.rmSync(fx.root, { recursive: true, force: true });
    fs.rmSync(run, { recursive: true, force: true });
  }
}
process.exit(code);

/** Helper processes of the downloaded VS Code can outlive the window by a few seconds: wait, then stop them. */
function stopLeftovers(): void {
  const app = path.join(cache, 'vscode-');
  const pids = (): number[] =>
    String(spawnSync('pgrep', ['-f', app]).stdout ?? '')
      .split('\n')
      .map(Number)
      .filter((n) => n > 0 && n !== process.pid);
  for (let i = 0; i < 40 && pids().length; i++) spawnSync('sleep', ['0.25']);
  for (const pid of pids()) {
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`stopped leftover test VS Code process ${pid}`);
    } catch {
      /* gone */
    }
  }
}
