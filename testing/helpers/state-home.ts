import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import './scrub-credentials.js';
import { useTrustHome as isolateCommandHome } from './trust-home.js';
import { cleanupTempDir, createdTempDirs, sandboxProjectDirs } from './temp-dir.js';

// Run isolation resolves its worktrees under the user state directory
// ($XDG_STATE_HOME, else ~/.local/state), so any suite reaching runWorkflow
// writes into the operator's own state directory and leaves this repository's
// directory behind there. Every test file gets a throwaway state home instead,
// set before the file's modules load and removed when the file ends; a file
// that needs its own still overrides the variable itself. The folder is made by
// the first write into it, as a missing ~/.local/state is: `vitest list` loads
// this file and never runs the hook below, so a folder made here would stay.
const stateHome = join(tmpdir(), `splitbrief-test-state-${randomUUID()}`);
process.env.XDG_STATE_HOME = stateHome;

// Test commands must never register throwaway checkouts in the operator's clipboard index.
const commandHome =
  process.env.SPLITBRIEF_REAL_CLI_E2E === '1'
    ? undefined
    : isolateCommandHome('splitbrief-test-home');

// A tsx child lists the shared disk cache folder of the temp folder at start and scans that list
// for each module it loads, so a large cache makes each start take seconds. Every child that
// inherits the test environment compiles in memory instead.
process.env.TSX_DISABLE_CACHE = '1';

afterAll(async () => {
  commandHome?.restore();
  cleanupTempDir(stateHome);
  // Imported only now: a static import here would load the module graph before
  // a test file's `vi.mock` of `node:fs` applies.
  const { disposeNodeRuntime } = await import('./compatible-cli-shim.js');
  disposeNodeRuntime();
  for (const dir of createdTempDirs) cleanupTempDir(dir);
  createdTempDirs.clear();
  const { removeSandboxTempDirs } = await import('../../src/engine/runners/sandbox/state/paths.js');
  for (const dir of sandboxProjectDirs) removeSandboxTempDirs(dir);
  sandboxProjectDirs.clear();
});
