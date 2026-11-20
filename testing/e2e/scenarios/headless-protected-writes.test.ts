import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { spawnCli } from '../helpers/live-cli-harness.js';

const MANIFEST = 'package.json';
const BEFORE = '{"name":"ci-fixture","version":"1.0.0"}\n';
const AFTER = '{"name":"ci-fixture","version":"1.0.1"}\n';
const FEATURE = 'Set the package version to 1.0.1';
const PLAN = makePlanProposal({
  summary: FEATURE,
  decisions: [],
  criteria: [{ id: 'C1', text: 'The package version is 1.0.1', checkIds: ['K1'] }],
  tasks: [
    makeTaskSpec({
      title: FEATURE,
      intent: 'Update the version in package.json.',
      suggestedFiles: [MANIFEST],
      protectedOperations: [{ operation: 'write', path: MANIFEST }],
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    }),
  ],
});

function setupProject(root: string, name: string) {
  const projectDir = join(root, name);
  const stateHome = join(root, `${name}-state`);
  mkdirSync(stateHome);
  createTestGitRepo(projectDir, {
    [MANIFEST]: BEFORE,
    'tools/planner.mjs': `for await (const chunk of process.stdin) void chunk;
console.log(${JSON.stringify(JSON.stringify({ result: PLAN }))});
`,
    'tools/implementer.mjs': `import { writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
writeFileSync(${JSON.stringify(MANIFEST)}, ${JSON.stringify(AFTER)});
`,
  });
  writeConfig(
    projectDir,
    makeConfig({
      planner: {
        kind: 'shell',
        command: 'node',
        args: ['./tools/planner.mjs'],
        outputFormat: 'text',
      },
      implementer: {
        kind: 'agent',
        command: 'node',
        args: ['./tools/implementer.mjs'],
        outputFormat: 'text',
        model: 'fixture',
        contextLength: 200_000,
      },
      reviewer: 'none',
      workflow: { approve: 'plan', isolation: 'worktree' },
      validation: { endChecks: false, testCommand: 'true' },
    }),
  );
  const cli = (...args: string[]) =>
    spawnCli({
      args: ['dist/cli.js', ...args, '--json', '--allow-repo-runners', '--project', projectDir],
      stateHome,
      timeoutMs: 45_000,
      reapProjectDir: projectDir,
    });
  const runRef = () => {
    const sessionId = readActive(projectDir);
    if (sessionId === null) throw new Error('Expected a saved run');
    return { projectDir, sessionId };
  };
  return { projectDir, cli, runRef };
}

function records(stdout: string) {
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
}

it('CI builds a listed manifest change only with explicit consent', async () => {
  const root = createTempDir('headless-protected-writes');
  try {
    const defaults = setupProject(root, 'default');
    const optedIn = setupProject(root, 'opted-in');
    const denied = await defaults.cli('start', FEATURE);
    expect(denied.exitCode, denied.stderr).toBe(1);
    expect(records(denied.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
      }),
    );
    expect(loadState(defaults.runRef())?.pendingRecovery).toMatchObject({
      files: [MANIFEST],
      facts: { denialReason: 'APPROVAL_REQUIRED' },
    });
    expect(readFileSync(join(defaults.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);

    const granted = await optedIn.cli('start', FEATURE, '--allow-protected-writes');
    expect(granted.exitCode, granted.stderr).toBe(0);
    const ref = optedIn.runRef();
    expect(records(granted.stdout)).toContainEqual(
      expect.objectContaining({ type: 'ready_to_apply' }),
    );
    expect(granted.stderr).toContain(
      `Apply with: splitbrief continue ${ref.sessionId} --action apply`,
    );
    const state = loadState(ref);
    const workspace = state?.workspace;
    expect(workspace?.kind).toBe('worktree');
    if (workspace === undefined) throw new Error('Expected a run workspace');
    expect(readFileSync(join(workspace.path, MANIFEST), 'utf8')).toBe(AFTER);
    expect(readFileSync(join(optedIn.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);
    expect(readEvidenceLedger(ref)?.approvals).toEqual([
      expect.objectContaining({
        tier: 'confirm',
        actionClass: 'package_change',
        actionDescription: 'write package.json',
      }),
    ]);

    const applied = await optedIn.cli('continue', ref.sessionId, '--action', 'apply');
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(readFileSync(join(optedIn.projectDir, MANIFEST), 'utf8')).toBe(AFTER);
  } finally {
    cleanupTempDir(root);
  }
});
