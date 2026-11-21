import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import {
  evidenceLedgerPath,
  readEvidenceLedger,
} from '../../../src/core/evidence/ledger-storage.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { spawnCli } from '../helpers/live-cli-harness.js';

const MANIFEST = 'package.json';
const BEFORE = '{"name":"ci-fixture","version":"1.0.0"}\n';
const AFTER = '{"name":"ci-fixture","version":"1.0.1"}\n';
const FEATURE = 'Set the package version to 1.0.1';
const SECRET = '.env.local';
const SECRET_BEFORE = 'MODE=before\n';
const NOTICE =
  'approval.allowed_paths was retired and is ignored. Remove approval.allowed_paths or approval.allowedPaths from your config.';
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

function setupProject(
  root: string,
  name: string,
  options: {
    isolation?: 'none' | 'worktree';
    retiredPaths?: boolean;
    secretFirst?: boolean;
    failApprovalSave?: boolean;
  } = {},
) {
  const projectDir = join(root, name);
  const stateHome = join(root, `${name}-state`);
  mkdirSync(stateHome);
  const marker = JSON.stringify(join(stateHome, 'build-attempted'));
  const ledgerFailure = options.failApprovalSave
    ? `const sessions = join(${JSON.stringify(projectDir)}, '.splitbrief/sessions');
const [session] = readdirSync(sessions);
symlinkSync(join(sessions, 'missing-evidence'), join(sessions, session, 'evidence.json'));`
    : '';
  createTestGitRepo(projectDir, {
    [MANIFEST]: BEFORE,
    [SECRET]: SECRET_BEFORE,
    'tools/planner.mjs': `import { readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
for await (const chunk of process.stdin) void chunk;
${ledgerFailure}
console.log(${JSON.stringify(JSON.stringify({ result: PLAN }))});
`,
    'tools/implementer.mjs': `import { existsSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
if (${options.secretFirst === true} && !existsSync(${marker})) {
  writeFileSync(${marker}, '');
  writeFileSync(${JSON.stringify(SECRET)}, 'MODE=after\\n');
} else {
  writeFileSync(${JSON.stringify(MANIFEST)}, ${JSON.stringify(AFTER)});
}
`,
  });
  writeConfigYaml(projectDir, {
    ...makeConfig({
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
      workflow: { approve: 'plan', isolation: options.isolation ?? 'worktree' },
      validation: { endChecks: false, testCommand: 'true' },
    }),
    ...(options.retiredPaths && { approval: { allowed_paths: [MANIFEST, '.env.*'] } }),
  });
  const cli = (...args: string[]) =>
    spawnCli({
      args: [
        'dist/cli.js',
        ...args,
        ...(args.includes('--plain') ? [] : ['--json']),
        '--allow-repo-runners',
        '--project',
        projectDir,
      ],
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

it('retired allowed paths never waive a protected write', async () => {
  const root = createTempDir('retired-allowed-paths');
  try {
    const checkout = setupProject(root, 'checkout', { isolation: 'none', retiredPaths: true });
    const worktree = setupProject(root, 'worktree', { retiredPaths: true, secretFirst: true });
    const unsaved = setupProject(root, 'unsaved', { retiredPaths: true, failApprovalSave: true });

    const denied = await checkout.cli('start', FEATURE, '--plain');
    expect(denied.exitCode, denied.stderr).toBe(1);
    expect(denied.stderr).toContain('approval-denied');
    const checkoutRef = checkout.runRef();
    expect(loadState(checkoutRef)).toMatchObject({
      workspace: { kind: 'checkout' },
      pendingRecovery: { files: [MANIFEST], facts: { denialReason: 'APPROVAL_REQUIRED' } },
    });
    expect(readFileSync(join(checkout.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);

    const deniedAgain = await checkout.cli('continue', checkoutRef.sessionId, '--action', 'retry');
    expect(deniedAgain.exitCode, deniedAgain.stderr).toBe(1);
    expect(records(deniedAgain.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
        files: [MANIFEST],
      }),
    );
    expect(loadState(checkoutRef)?.pendingRecovery?.files).toEqual([MANIFEST]);
    expect(readFileSync(join(checkout.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);

    const deniedSecret = await worktree.cli('start', FEATURE, '--allow-protected-writes');
    expect(deniedSecret.exitCode, deniedSecret.stderr).toBe(1);
    const worktreeRef = worktree.runRef();
    expect(records(deniedSecret.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
        files: [SECRET],
      }),
    );
    const state = loadState(worktreeRef);
    expect(state?.pendingRecovery?.files).toEqual([SECRET]);
    const workspace = state?.workspace;
    expect(workspace?.kind).toBe('worktree');
    if (workspace === undefined) throw new Error('Expected a run workspace');
    expect(readFileSync(join(workspace.path, SECRET), 'utf8')).toBe(SECRET_BEFORE);
    expect(readEvidenceLedger(worktreeRef)?.approvals).toEqual([
      expect.objectContaining({
        actionClass: 'package_change',
        actionDescription: 'write package.json',
      }),
    ]);

    const savedStart = await readRunEvents(worktreeRef);
    const resumed = await worktree.cli('continue', worktreeRef.sessionId, '--action', 'retry');
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(records(resumed.stdout)).toContainEqual(
      expect.objectContaining({ type: 'ready_to_apply' }),
    );
    expect(readFileSync(join(workspace.path, MANIFEST), 'utf8')).toBe(AFTER);
    expect(readFileSync(join(worktree.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);
    expect(readEvidenceLedger(worktreeRef)?.approvals).toHaveLength(1);

    const failedSave = await unsaved.cli('start', FEATURE, '--allow-protected-writes');
    expect(failedSave.exitCode, failedSave.stderr).toBe(1);
    expect(records(failedSave.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
        files: [MANIFEST],
      }),
    );
    expect(records(failedSave.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'event',
        data: expect.objectContaining({
          type: 'warning',
          message: expect.stringContaining('Could not save the run evidence'),
        }),
      }),
    );
    const unsavedRef = unsaved.runRef();
    const failedWorkspace = loadState(unsavedRef)?.workspace;
    if (failedWorkspace === undefined) throw new Error('Expected a run workspace');
    expect(readFileSync(join(failedWorkspace.path, MANIFEST), 'utf8')).toBe(BEFORE);
    expect(loadState(unsavedRef)?.pendingRecovery?.files).toEqual([MANIFEST]);
    expect(readEvidenceLedger(unsavedRef)).toBeNull();
    unlinkSync(evidenceLedgerPath(unsavedRef));

    const retriedUnsaved = await unsaved.cli('continue', unsavedRef.sessionId, '--action', 'retry');
    expect(retriedUnsaved.exitCode, retriedUnsaved.stderr).toBe(1);
    expect(records(retriedUnsaved.stdout)).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'approval-denied',
        files: [MANIFEST],
      }),
    );
    expect(loadState(unsavedRef)?.pendingRecovery?.files).toEqual([MANIFEST]);
    expect(readFileSync(join(failedWorkspace.path, MANIFEST), 'utf8')).toBe(BEFORE);
    expect(readEvidenceLedger(unsavedRef)?.approvals ?? []).toEqual([]);

    expect(denied.stderr.split('\n').filter((line) => line.includes(NOTICE))).toHaveLength(1);
    expect(
      records(deniedSecret.stdout).filter(
        (record) =>
          record.type === 'event' &&
          record.data.type === 'warning' &&
          record.data.message === NOTICE,
      ),
    ).toHaveLength(1);
    expect(
      savedStart.events.filter((event) => event.type === 'warning' && event.message === NOTICE),
    ).toHaveLength(1);
  } finally {
    cleanupTempDir(root);
  }
});
