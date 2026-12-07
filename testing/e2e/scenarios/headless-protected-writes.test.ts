import { realpathSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import {
  evidenceLedgerPath,
  readEvidenceLedger,
} from '../../../src/core/evidence/ledger-storage.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { spawnCli } from '../helpers/live-cli-harness.js';

const MANIFEST = 'package.json';
const BEFORE = '{"name":"ci-fixture","version":"1.0.0"}\n';
const AFTER = '{"name":"ci-fixture","version":"1.0.1"}\n';
const FEATURE = 'Set the package version to 1.0.1';
const SECRET = '.env.local';
const SECRET_BEFORE = 'MODE=before\n';
const TERMINAL_CHOICES =
  'In the terminal, choose Try again to approve or deny the protected write, or choose End run.';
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
  createTestGitRepo(projectDir, { [MANIFEST]: BEFORE, [SECRET]: SECRET_BEFORE });
  const planner = join(stateHome, 'planner.mjs');
  const implementer = join(stateHome, 'implementer.mjs');
  writeFileSync(
    planner,
    `import { readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
for await (const chunk of process.stdin) void chunk;
${ledgerFailure}
console.log(${JSON.stringify(JSON.stringify({ result: PLAN }))});
`,
  );
  writeFileSync(
    implementer,
    `import { existsSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
if (${options.secretFirst === true} && !existsSync(${marker})) {
  writeFileSync(${marker}, '');
  writeFileSync(${JSON.stringify(SECRET)}, 'MODE=after\\n');
} else {
  writeFileSync(${JSON.stringify(MANIFEST)}, ${JSON.stringify(AFTER)});
}
`,
  );
  writeConfigYaml(projectDir, {
    ...makeConfig({
      planner: {
        kind: 'shell',
        command: 'node',
        args: [planner],
        outputFormat: 'text',
      },
      implementer: {
        kind: 'agent',
        command: 'node',
        args: [implementer],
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
  const openRecovery = async (command: string, retry = false) => {
    const terminalEnv = safeChildEnvironment(root);
    await trustDeclaredRunners({
      projectDir,
      config: loadConfig(projectDir).config,
      pathEnv: terminalEnv.PATH ?? '',
      stateDir: join(root, '.splitbrief', 'trust'),
    });
    await withBuiltCliTerminal(
      {
        executable: '/bin/sh',
        argv: ['-c', 'splitbrief() { exec "$TEST_NODE" dist/cli.js "$@"; }\n' + command],
        env: { ...terminalEnv, TEST_NODE: process.execPath, XDG_STATE_HOME: stateHome },
        viewport: { cols: 120, rows: 40 },
        requirement: 'required',
      },
      async (child, screen, _buffer, until) => {
        await until(() => expect(screen()).toMatch(/r +Try again/u), { timeout: 15_000 });
        expect(screen()).toContain('End run');
        if (retry) {
          child.write('r');
          await until(
            () => {
              expect(screen()).toContain('Confirm');
              expect(screen()).toContain(MANIFEST);
            },
            { timeout: 15_000 },
          );
        }
      },
    );
  };
  return { projectDir, cli, runRef, openRecovery };
}

function printedCommand(
  stderr: string,
  { sessionId, projectDir }: { sessionId: string; projectDir: string },
): string {
  const match = /^Continue with: (.+)$/mu.exec(stderr);
  if (!match?.[1]) throw new Error(`Missing continue command in ${stderr}`);
  expect
    .soft(match[1])
    .toBe(`splitbrief continue ${sessionId} --project ${shellQuoteArg(realpathSync(projectDir))}`);
  expect.soft(stderr).toContain(`${match[0]}\n${TERMINAL_CHOICES}\n`);
  return match[1];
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
    const defaults = setupProject(root, "operator's project");
    const optedIn = setupProject(root, 'opted-in');
    const denied = await defaults.cli('start', FEATURE);
    expect(denied.exitCode, denied.stderr).toBe(1);
    const hint = printedCommand(denied.stderr, defaults.runRef());
    const output = records(denied.stdout);
    expect.soft(output).toContainEqual(
      expect.objectContaining({
        type: 'event',
        data: expect.objectContaining({ type: 'recovery_prompted', resumeCommand: hint }),
      }),
    );
    const recovery = output.find((record) => record.type === 'recovery_required');
    if (!recovery) throw new Error('Missing recovery_required record');
    expect(recovery).toMatchObject({ reason: 'approval-denied', resumeCommand: hint });
    expect(loadState(defaults.runRef())?.pendingRecovery).toMatchObject({
      files: [MANIFEST],
      facts: { denialReason: 'APPROVAL_REQUIRED' },
    });
    expect(readFileSync(join(defaults.projectDir, MANIFEST), 'utf8')).toBe(BEFORE);

    await defaults.openRecovery(recovery.resumeCommand, true);
    const granted = await optedIn.cli('start', FEATURE, '--allow-protected-writes');
    expect(granted.exitCode, granted.stderr).toBe(0);
    const ref = optedIn.runRef();
    expect(records(granted.stdout)).toContainEqual(
      expect.objectContaining({ type: 'ready_to_apply' }),
    );
    expect(granted.stderr).toContain(
      `Apply with: splitbrief continue ${ref.sessionId} --project ${shellQuoteArg(realpathSync(ref.projectDir))} --action apply --json`,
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
    await checkout.openRecovery(printedCommand(denied.stderr, checkoutRef));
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
