import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { TEST_WORKFLOW_SINKS } from '#testing/helpers/orchestrator-context.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { waitPastGrace } from '#testing/helpers/typeahead-grace.js';
import { cannotConsult, guidanceConsult } from '#testing/helpers/typed-planner.js';
import { CONFIRM_PHRASE } from '../../../src/core/approval/types.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { enqueueUserMessage } from '../../../src/engine/orchestrator/queue/enqueue.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../../src/engine/events/workflow-cancel.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { BuildProgressBlock } from '../../../src/features/workflow/components/build-progress.js';
import { InputFooter } from '../../../src/features/workflow/components/input-footer.js';
import { configStore } from '../../../src/stores/project/config.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import { mountRunScreen, openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

const PROTECTED_MANIFEST = '{"name":"denied","dependencies":{"left-pad":"1.3.0"}}';
const GUIDANCE = 'Keep both earlier files.';

function retryFixture(outcome: 'deny' | 'sign-out') {
  const fixture = createStopContinueFixture(
    (projectDir) => `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
process.stdin.setEncoding('utf8');
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const calls = ${JSON.stringify(join(projectDir, '..', 'build-calls'))};
const count = existsSync(calls) ? Number(readFileSync(calls, 'utf8')) + 1 : 1;
writeFileSync(calls, String(count));
writeFileSync(calls + '-prompt-' + count, prompt);
mkdirSync('src', { recursive: true });
if (count === 1) {
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
} else if (count === 2) {
  if (${outcome === 'deny'}) {
    writeFileSync('package.json', ${JSON.stringify(PROTECTED_MANIFEST)});
  } else {
    process.stderr.write('Error: not logged in\\n');
    process.exitCode = 1;
  }
} else {
  if (!existsSync(${JSON.stringify(MARKER_FILE)})) throw new Error('Earlier changes are missing.');
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(`${GREET_SOURCE}\n// corrected\n`)});
}
`,
    {
      isolation: 'none',
      consult: (tmpDir) => `(prompt) => {
        if (!/^# Consult on a failing task$/m.test(prompt)) return undefined;
        const calls = ${JSON.stringify(join(tmpDir, 'consult-calls'))};
        const count = existsSync(calls) ? Number(readFileSync(calls, 'utf8')) + 1 : 1;
        writeFileSync(calls, String(count));
        return count === 1
          ? ${JSON.stringify(JSON.stringify(guidanceConsult(GUIDANCE)))}
          : ${JSON.stringify(JSON.stringify(cannotConsult('The retry needs attention.')))};
      }`,
    },
  );
  const planner = join(fixture.projectDir, 'tools', 'planner.mjs');
  writeFileSync(
    planner,
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';\n${readFileSync(planner, 'utf8')}`,
  );
  const checks = join(fixture.projectDir, 'tools', 'checks.mjs');
  writeFileSync(
    checks,
    `import { readFileSync } from 'node:fs';
if (Number(readFileSync(${JSON.stringify(join(fixture.tmpDir, 'build-calls'))}, 'utf8')) < 3) {
  console.error('First check is red.');
  process.exitCode = 1;
}`,
  );
  const config = loadConfig(fixture.projectDir).config;
  writeConfig(fixture.projectDir, {
    ...config,
    validation: { ...config.validation, testCommand: 'node ./tools/checks.mjs' },
    approval: { feedRejectionsToPlanner: true },
  });
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));
  return fixture;
}

it('Deny on retry leaves earlier work and offers Try again', async () => {
  const fixture = retryFixture('deny');
  vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
  resetAllStores();
  onTestFinished(() => {
    resetAllStores();
    vi.unstubAllEnvs();
  });
  const projectDir = await canonicalizeProjectDir({ project: fixture.projectDir });
  const config = loadConfig(projectDir).config;
  await trustDeclaredRunners({ projectDir, config, pathEnv: process.env.PATH ?? '' });
  const prepared = await prepareExecution({
    projectDir,
    feature: 'Add a greeting and a run marker',
    effectiveConfig: config,
    configWarnings: [],
    signal: new AbortController().signal,
    policy: {
      purpose: 'new-workflow',
      interaction: 'interactive',
      allowRepoRunners: true,
      allowHooks: false,
      unverifiedAuth: 'allowed',
    },
  });
  if (prepared.kind !== 'prepared') throw new Error(`Run preparation returned ${prepared.kind}`);
  const ref = prepared.execution.session.ref;
  const { sessionId } = ref;
  configStore.load(projectDir);
  const { screen: live } = mountRunScreen(
    readRunRecord(ref, false),
    prepared.execution,
    runWorkflow,
  );
  const liveFrame = () => stripAnsiStyles(live.lastFrame());
  try {
    await expect.poll(liveFrame, { timeout: 30_000 }).toContain('x  Deny');
    expect(liveFrame()).toContain('write package.json');
    expect(readFileSync(join(fixture.tmpDir, 'build-calls'), 'utf8')).toBe('2');
    expect(readState(fixture, sessionId).pendingRecovery).toBeUndefined();
    await waitPastGrace(live, 'x  Deny');
    live.stdin.write('x');
    await expect.poll(liveFrame, { timeout: 30_000 }).toMatch(/\br {2}Try again\b/u);
  } finally {
    vi.useRealTimers();
    live.unmount();
    await settleOpenedRuns();
  }

  const state = readState(fixture, sessionId);
  expect(state.pendingRecovery).toMatchObject({
    reason: 'approval-denied',
    seat: 'build',
    recommendedAction: 'retry-same-worker',
  });
  expect(readFileSync(fixture.markerPath, 'utf8')).toBe(MARKER_SOURCE);
  expect(existsSync(join(fixture.projectDir, 'package.json'))).toBe(false);
  expect(readEvidenceLedger({ projectDir: fixture.projectDir, sessionId })?.rejections).toEqual([
    expect.objectContaining({ actionDescription: 'write package.json' }),
  ]);
  resetAllStores();
  const { screen } = await openHaltedRun(fixture, { heading: 'Try again' });
  try {
    expect(stripAnsiStyles(screen.lastFrame())).toMatch(/\br {2}Try again\b/u);
  } finally {
    screen.unmount();
    await settleOpenedRuns();
  }
  const next = await cli(fixture, ['continue', sessionId, '--action', 'retry']);
  expect(next.exitCode, next.stderr).toBe(0);
  expect(readFileSync(join(fixture.tmpDir, 'build-calls'), 'utf8')).toBe('3');
});

it.each(['plain', 'json'] as const)('BUILD sign-out on retry names BUILD in --%s', async (mode) => {
  const fixture = retryFixture('sign-out');
  const output = await cli(fixture, ['start', 'Add a greeting and a run marker'], {
    timeoutMs: 60_000,
    json: mode === 'json',
  });
  const sessionId = readActive(fixture.projectDir);
  if (sessionId === null) throw new Error(output.stderr);
  expect(readState(fixture, sessionId).pendingRecovery).toMatchObject({
    reason: 'runner-unauthenticated',
    seat: 'build',
    taskId: 'T001',
  });
  const message = 'Signed out of Agent';
  if (mode === 'json') {
    const records: unknown[] = output.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toContainEqual(
      expect.objectContaining({
        type: 'recovery_required',
        reason: 'runner-unauthenticated',
        message: expect.stringContaining(message),
      }),
    );
  } else {
    expect(output.stderr).toContain(`Seat down (runner-unauthenticated): ${message}`);
  }
  expect(readFileSync(fixture.markerPath, 'utf8')).toBe(MARKER_SOURCE);
  if (mode === 'plain') {
    const { screen } = await openHaltedRun(fixture, { heading: message, cliOutput: output });
    try {
      expect(stripAnsiStyles(screen.lastFrame())).toContain('Try again');
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
    const next = await cli(fixture, ['continue', sessionId, '--action', 'retry']);
    expect(next.exitCode, next.stderr).toBe(0);
    expect(readFileSync(join(fixture.tmpDir, 'build-calls'), 'utf8')).toBe('3');
  }
});

it('Continue after cancelled confirmation re-enters the same brief', async () => {
  const fixture = retryFixture('deny');
  const home = useTrustHome('retry-approval-cancel');
  onTestFinished(home.restore);
  const projectDir = await canonicalizeProjectDir({ project: fixture.projectDir });
  vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const config = loadConfig(projectDir).config;
  await trustDeclaredRunners({ projectDir, config, pathEnv: process.env.PATH ?? '' });
  const prepared = await prepareExecution({
    projectDir,
    feature: 'Add a greeting and a run marker',
    effectiveConfig: config,
    configWarnings: [],
    signal: new AbortController().signal,
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      allowRepoRunners: true,
      allowHooks: false,
      unverifiedAuth: 'allowed',
    },
  });
  if (prepared.kind !== 'prepared') throw new Error(`Run preparation returned ${prepared.kind}`);
  const sessionId = prepared.execution.session.ref.sessionId;
  await runWorkflow({
    prepared: prepared.execution,
    sinks: TEST_WORKFLOW_SINKS,
    callbacks: {
      onApprovalNeeded: async () => ({ approved: true }),
      onTieredApproval: async () => ({ decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER }),
      onComplete: () => undefined,
    },
  });
  const state = readState(fixture, sessionId);
  expect(state.pendingRecovery).toBeUndefined();
  expect(state.interruptedStep?.step).toMatchObject({ kind: 'brief', taskId: 'T001' });
  expect(readEvidenceLedger({ projectDir, sessionId })?.rejections ?? []).toEqual([]);
  const { screen } = await openHaltedRun(fixture, { heading: 'Stopped at T001' });
  try {
    await vi.waitFor(() => {
      const frame = stripAnsiStyles(screen.lastFrame());
      expect(frame).toContain('Run continued');
      expect(frame).not.toContain('Resuming T001');
    });
    const continued = stripAnsiStyles(screen.lastFrame());
    const lines = continued.split('\n').filter((line) => line.trim().length > 0);
    expect(continued).not.toContain('Waiting for the consult answer');
    expect(continued).not.toContain('Implementing…');
    expect(lines.slice(0, 4).join('\n')).toContain('Between calls');
    expect(lines.at(-1)).toContain('Between calls');
    expect(continued).toContain('Message BUILD on T001');
  } finally {
    screen.unmount();
    await settleOpenedRuns();
  }
  const manifest = join(projectDir, 'package.json');
  expect(readFileSync(manifest, 'utf8')).toBe(PROTECTED_MANIFEST);
  const next = await prepareExecution({
    existingSession: { projectDir, sessionId },
    feature: state.feature,
    effectiveConfig: config,
    configWarnings: [],
    signal: new AbortController().signal,
    policy: {
      purpose: 'resume',
      interaction: 'headless',
      allowRepoRunners: true,
      allowHooks: false,
      unverifiedAuth: 'allowed',
    },
    resumeState: state,
  });
  if (next.kind !== 'prepared') throw new Error(`Resume preparation returned ${next.kind}`);
  const bus = createEventBus();
  const correction = 'Keep the greeting export.';
  let queued = false;
  const continuedPrompts: string[] = [];
  await runWorkflow({
    prepared: next.execution,
    sinks: TEST_WORKFLOW_SINKS,
    eventBus: bus,
    _eventSink: (event) => {
      if (queued || event.type !== 'runner_call_started' || event.role !== 'implementer') return;
      queued = true;
      const current = readState(fixture, sessionId);
      enqueueUserMessage({
        projectDir,
        sessionId,
        state: current,
        phase: current.phase,
        message: plainUserMessage(correction),
        bus,
        reviewNone: false,
      });
    },
    callbacks: {
      onApprovalNeeded: async () => ({ approved: true }),
      onTieredApproval: async ({ actionDescription }) => {
        continuedPrompts.push(actionDescription);
        return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'reviewed on Continue' };
      },
      onComplete: () => undefined,
    },
  });
  expect(readState(fixture, sessionId).tasks[0]).toMatchObject({ id: 'T001', status: 'done' });
  const followup = readFileSync(join(fixture.tmpDir, 'build-calls-prompt-4'), 'utf8');
  expect.soft(followup).toContain(GUIDANCE);
  expect(followup).toContain(correction);
  expect(continuedPrompts).toEqual(['write package.json']);
  expect(readFileSync(manifest, 'utf8')).toBe(PROTECTED_MANIFEST);
  expect(readEvidenceLedger({ projectDir, sessionId })?.approvals).toContainEqual(
    expect.objectContaining({
      actionDescription: 'write package.json',
      reason: 'reviewed on Continue',
    }),
  );

  const { events } = await readRunEvents({ projectDir, sessionId });
  const resumedIndex = events.findIndex((event) => event.type === 'workflow_resumed');
  expect(resumedIndex).toBeGreaterThan(-1);
  const resumedCallIndex = events.findIndex(
    (event, index) =>
      index > resumedIndex && event.type === 'runner_call_started' && event.role === 'implementer',
  );
  expect(resumedCallIndex).toBeGreaterThan(resumedIndex);
  resetWorkflow();
  configStore.load(projectDir);
  const footer = renderFeature(createElement(InputFooter, { width: 100, buildBlockShown: true }));
  const build = renderFeature(createElement(BuildProgressBlock, { cols: 100 }));
  try {
    for (const event of events.slice(0, resumedIndex + 1)) addEvent(event);
    await flushEffects();
    expect.soft(stripAnsiStyles(build.lastFrame())).toContain('Between calls');
    expect.soft(stripAnsiStyles(footer.lastFrame())).toContain('Between calls');
    expect.soft(stripAnsiStyles(footer.lastFrame())).not.toContain('Implementing…');

    loadEvents(events.slice(0, resumedIndex + 1));
    await flushEffects();
    expect.soft(stripAnsiStyles(build.lastFrame())).toContain('Between calls');
    expect.soft(stripAnsiStyles(footer.lastFrame())).toContain('Between calls');
    expect.soft(stripAnsiStyles(footer.lastFrame())).not.toContain('Implementing…');

    for (const event of events.slice(resumedIndex + 1, resumedCallIndex + 1)) addEvent(event);
    await flushEffects();
    expect.soft(stripAnsiStyles(build.lastFrame())).toContain('working on T001');
    expect.soft(stripAnsiStyles(footer.lastFrame())).toContain('Implementing…');
  } finally {
    build.unmount();
    footer.unmount();
    resetWorkflow();
    configStore.reset();
  }
});

it.each(['interactive', 'headless'] as const)(
  '%s Continue preserves the confirmed checkout manifest and settles the pending lockfile',
  async (mode) => {
    const lockfile = 'pnpm-lock.yaml';
    const originalLock = 'lockfileVersion: 8\n';
    const changedLock = 'lockfileVersion: 9\n';
    const fixture = createStopContinueFixture(
      (projectDir) => `
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
const marker = ${JSON.stringify(join(projectDir, '..', 'wrote-files'))};
if (!existsSync(marker)) {
  mkdirSync('src', { recursive: true });
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  writeFileSync('package.json', ${JSON.stringify(PROTECTED_MANIFEST)});
  writeFileSync(${JSON.stringify(lockfile)}, ${JSON.stringify(changedLock)});
  writeFileSync(marker, '');
}
console.log('Implemented');
`,
      { isolation: 'none' },
    );
    const home = useTrustHome('checkout-approval-continue');
    onTestFinished(home.restore);
    vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      cleanupTempDir(fixture.tmpDir);
    });
    const projectDir = await canonicalizeProjectDir({ project: fixture.projectDir });
    writeFileSync(join(projectDir, 'package.json'), '{"name":"original"}');
    writeFileSync(join(projectDir, lockfile), originalLock);
    const config = loadConfig(projectDir).config;
    await trustDeclaredRunners({ projectDir, config, pathEnv: process.env.PATH ?? '' });
    const prepared = await prepareExecution({
      projectDir,
      feature: 'Add a greeting and a run marker',
      effectiveConfig: config,
      configWarnings: [],
      signal: new AbortController().signal,
      policy: {
        purpose: 'new-workflow',
        interaction: 'headless',
        allowRepoRunners: true,
        allowHooks: false,
        unverifiedAuth: 'allowed',
      },
    });
    if (prepared.kind !== 'prepared') throw new Error(`Run preparation returned ${prepared.kind}`);
    const ref = prepared.execution.session.ref;
    const { sessionId } = ref;
    const firstPrompts: string[] = [];
    await runWorkflow({
      prepared: prepared.execution,
      sinks: TEST_WORKFLOW_SINKS,
      callbacks: {
        onApprovalNeeded: async () => ({ approved: true }),
        onTieredApproval: async ({ actionDescription }) => {
          firstPrompts.push(actionDescription);
          return actionDescription === 'write package.json'
            ? { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'reviewed the manifest' }
            : { decision: 'deny', reason: WORKFLOW_CANCEL_REASON_USER };
        },
        onComplete: () => undefined,
      },
    });
    expect(firstPrompts).toEqual(['write package.json', `write ${lockfile}`]);
    expect(readState(fixture, sessionId).interruptedStep?.step).toMatchObject({
      kind: 'brief',
      taskId: 'T001',
    });
    const read = (file: string) => readFileSync(join(projectDir, file), 'utf8');
    expect(read('package.json')).toBe(PROTECTED_MANIFEST);
    expect(read(lockfile)).toBe(changedLock);

    if (mode === 'interactive') {
      const resumedPrompts: string[] = [];
      const { screen, runWorkflow: engine } = await openHaltedRun(fixture, {
        heading: 'Stopped at T001',
        prepare: async ({ ref, state }) => {
          const next = await prepareExecution({
            existingSession: ref,
            feature: state.feature,
            effectiveConfig: config,
            configWarnings: [],
            signal: new AbortController().signal,
            policy: {
              purpose: 'resume',
              interaction: 'headless',
              allowRepoRunners: true,
              allowHooks: false,
              unverifiedAuth: 'allowed',
            },
            resumeState: state,
          });
          if (next.kind !== 'prepared') throw new Error(`Resume preparation returned ${next.kind}`);
          return next.execution;
        },
        runWorkflow: (opts) =>
          runWorkflow({
            ...opts,
            callbacks: {
              ...opts.callbacks,
              onTieredApproval: async (request) => {
                resumedPrompts.push(request.actionDescription);
                const answer = opts.callbacks.onTieredApproval;
                if (answer === undefined) throw new Error('Missing confirm prompt callback');
                return answer(request);
              },
            },
          }),
      });
      try {
        screen.stdin.write('\r');
        await vi.waitFor(() => expect(resumedPrompts).toHaveLength(1), { timeout: 15_000 });
        expect(resumedPrompts).toEqual([`write ${lockfile}`]);
        await vi.waitFor(
          () => expect(stripAnsiStyles(screen.lastFrame())).toContain(`write ${lockfile}`),
          { timeout: 15_000 },
        );
        await vi.waitFor(
          () => {
            if (readState(fixture, sessionId).tasks[0]?.status === 'done') return;
            if (stripAnsiStyles(screen.lastFrame()).includes(`write ${lockfile}`)) {
              screen.stdin.write('y');
            }
            expect(readState(fixture, sessionId).tasks[0]?.status).toBe('done');
          },
          { timeout: 15_000 },
        );
        await engine.mock.results[0]?.value;
        expect(resumedPrompts).toEqual([`write ${lockfile}`]);
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }
    } else {
      const output = await cli(fixture, ['continue', sessionId]);
      expect.soft(output.exitCode, output.stderr).toBe(0);
    }

    expect.soft(read('package.json')).toBe(PROTECTED_MANIFEST);
    expect.soft(read(lockfile)).toBe(mode === 'interactive' ? changedLock : originalLock);
    expect(readEvidenceLedger(ref)?.approvals?.map((row) => row.actionDescription) ?? []).toEqual(
      mode === 'interactive' ? ['write package.json', `write ${lockfile}`] : ['write package.json'],
    );
    expect(readEvidenceLedger(ref)?.rejections?.map((row) => row.actionDescription) ?? []).toEqual(
      mode === 'interactive' ? [] : [`write ${lockfile}`],
    );
  },
);
