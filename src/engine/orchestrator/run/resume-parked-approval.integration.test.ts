import { plainUserMessage } from '../../../core/types/user-input.js';

import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makeImplementer,
  makePlanner,
  makeWctx,
} from '#testing/helpers/orchestrator-factories.js';
import { makePassingTask } from '#testing/helpers/planning-phase.js';
import { cleanupTempDir, createTempDir, createTempProjectDir } from '#testing/helpers/temp-dir.js';
import { scriptedTypedCall } from '#testing/helpers/typed-planner.js';
import { PLAN_FILE, TASKS_FILE, sessionDir } from '../../../core/paths.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { PlanSchema } from '../../../core/schemas/plan.js';
import { writePlanJson } from '../../../core/sessions/plan-file.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { formatTasks } from '../../spec/formatter.js';
import { formatPlanMarkdown } from '../../spec/plan/markdown.js';
import { taskFromSpec } from '../../spec/plan/tasks.js';
import { createContinuationHolder } from '../continuation/holder.js';
import { resumeParkedApproval } from './resume-parked-approval.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { reactivateExistingSession } from '../../../core/sessions/active-pointer.js';
import { checkSessionLiveness } from '../../../core/sessions/lock/file.js';
import { loadState } from '../../../core/state/persistence.js';
import { registerResumeCommand } from '../../../cli/commands/resume.js';
import { defaultContinueDeps, type ContinueDeps } from '../../../cli/commands/continue/command.js';
import { registerContinueCommand } from '../../../cli/commands/continue/register.js';
import { resumeSavedSession } from '../../../cli/commands/continue/resume.js';
import { runHeadless } from '../../../cli/headless/run.js';
import type { Implementer } from '../../implementers/types.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

let projectDir = '';
afterEach(() => cleanupTempDir(projectDir));

it('leaves a run parked at the old briefs gate to the planning session', async () => {
  projectDir = createTempDir('parked-briefs-gate');
  const sessionId = 'sess-parked-briefs';
  ensureSessionDir(projectDir, sessionId);
  const tasks = [makePassingTask()];
  writeFileSync(join(sessionDir(projectDir, sessionId), TASKS_FILE), formatTasks(tasks));
  const onApprovalNeeded = vi.fn();
  const state: WorkflowState = {
    ...transition(createInitialState('feature'), { type: 'START' }),
    phase: 'reviewing-briefs',
    mode: 'standard',
    approve: 'plan',
    tasks,
  };

  const result = await resumeParkedApproval({
    wctx: makeWctx({
      projectDir,
      sessionId,
      config: makeConfig({ workflow: { approve: 'plan' } }),
      callbacks: makeCallbacks({ onApprovalNeeded }).callbacks,
    }),
    state,
    setTrackedState: () => {},
  });

  expect(result).toBeNull();
  expect(onApprovalNeeded).not.toHaveBeenCalled();
});

it('reopens a parked plan card and sends the correction typed at it to the planning session', async () => {
  projectDir = createTempDir('parked-plan-card');
  const sessionId = 'sess-parked-card';
  ensureSessionDir(projectDir, sessionId);
  const proposal = makePlanProposal();
  writePlanJson({ projectDir, sessionId }, proposal);
  writeFileSync(
    join(sessionDir(projectDir, sessionId), PLAN_FILE),
    formatPlanMarkdown(proposal, []),
  );
  const state: WorkflowState = {
    ...transition(createInitialState('feature'), { type: 'START' }),
    phase: 'reviewing-plan',
    plan: PlanSchema.parse(proposal),
    tasks: proposal.tasks.map((spec) => taskFromSpec(spec, projectDir)),
  };
  const typed = scriptedTypedCall([makePlanProposal({ summary: 'Greet people in Polish' })]);
  const { bus, events } = makeBusRecorder();
  const onApprovalNeeded = vi.fn(async () => {
    expect(events.filter((event) => event.type === 'tasks_planned').at(-1)).toMatchObject({
      total: proposal.tasks.length,
      tasks: proposal.tasks.map((task, index) =>
        expect.objectContaining({ id: task.id, title: task.title, index }),
      ),
    });
    return { approved: true } as const;
  });
  const wctx = makeWctx({
    projectDir,
    sessionId,
    bus,
    planner: makePlanner({ typedCall: typed.typedCall }),
    config: makeConfig({
      workflow: { approve: 'plan' },
    }),
    callbacks: makeCallbacks({ onApprovalNeeded }).callbacks,
  });
  wctx.continuation = createContinuationHolder({
    step: { kind: 'gate', gate: 'plan' },
    steer: plainUserMessage('Greet in Polish'),
  });

  const result = await resumeParkedApproval({
    wctx,
    state,
    setTrackedState: () => {},
  });

  expect(typed.prompts).toHaveLength(1);
  expect(typed.prompts[0]).toContain('Greet in Polish');
  expect(typed.prompts[0]).toContain('"summary": "Greet people by name"');
  expect(onApprovalNeeded).toHaveBeenCalledTimes(1);
  expect(onApprovalNeeded).toHaveBeenCalledWith('plan', expect.stringMatching(/plan\.md$/), []);
  expect(result).toMatchObject({
    disposition: 'ready-for-tasks',
    state: { phase: 'implementing', plan: { summary: 'Greet people in Polish' } },
  });
});

const MANIFEST = 'package.json';
const ORIGINAL = '{"version":"1.0.0"}';
const UPDATED = '{"version":"1.0.1"}';
const CONSENT = '--allow-protected-writes';
const PRIMARY_MODEL = 'deepseek/deepseek-flash';
const FALLBACK_MODEL = 'opencode-go/deepseek-v4.1-flash';

async function parkProtectedPlan(implement: Implementer['implement'], fallback = false) {
  projectDir = createTempProjectDir('parked-protected-write');
  const sessionId = 'parked-protected-write';
  const ref = { projectDir, sessionId };
  const feature = 'Update the package version';
  createTestGitRepo(projectDir, { [MANIFEST]: ORIGINAL });
  writeConfig(
    projectDir,
    makeConfig({
      reviewer: 'none',
      workflow: { approve: 'plan', isolation: 'none' },
      validation: { endChecks: false, testCommand: 'true' },
      ...(fallback && {
        implementer: {
          kind: 'cli',
          tool: 'opencode',
          model: PRIMARY_MODEL,
          fallback: { tool: 'opencode', model: FALLBACK_MODEL },
        },
      }),
    }),
  );
  const proposal = makePlanProposal({
    tasks: [
      makeTaskSpec({
        suggestedFiles: [MANIFEST],
        protectedOperations: [{ path: MANIFEST, operation: 'write' }],
        checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
      }),
    ],
  });
  const tasks = proposal.tasks.map((spec) => taskFromSpec(spec, projectDir));
  const state = transition(transition(createInitialState(feature), { type: 'START' }), {
    type: 'PLAN_DONE',
    tasks,
  });
  ensureSessionDir(projectDir, sessionId);
  writePlanJson(ref, proposal);
  writeFileSync(
    join(sessionDir(projectDir, sessionId), PLAN_FILE),
    formatPlanMarkdown(proposal, []),
  );
  saveState(ref, { ...state, approve: 'plan', plan: PlanSchema.parse(proposal) });
  writeActive(ref);
  if (fallback) await rememberDetectedTools(projectDir, cliDetectionsFor('ready', ['opencode']));

  const prepare: ContinueDeps['prepareExecution'] = async (input) => ({
    kind: 'prepared',
    execution: makePreparedExecution({
      ...ref,
      feature,
      config: input.effectiveConfig,
      resumeState: input.resumeState,
      active: reactivateExistingSession(ref),
    }),
  });
  const deps: ContinueDeps = {
    ...defaultContinueDeps,
    prepareExecution: prepare,
    runHeadless: (options) =>
      runHeadless({
        ...options,
        _planner: makePlanner(),
        _implementer: makeImplementer({ implement, retry: implement }),
        _prepare: prepare,
      }),
  };
  const invoke = async (command: 'resume' | 'continue', ...args: string[]) => {
    const program = new Command().exitOverride();
    registerResumeCommand(program, {
      checkSessionLiveness,
      resumeSavedSession: (input) => resumeSavedSession({ ...input, deps }),
    });
    registerContinueCommand(program, deps);
    const output: string[] = [];
    const stdout = mockStdoutWrite((chunk) => output.push(chunk));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exitCode = process.exitCode;
    try {
      await program.parseAsync([command, sessionId, '--project', projectDir, '--json', ...args], {
        from: 'user',
      });
    } finally {
      process.exitCode = exitCode;
      stdout.mockRestore();
      stderr.mockRestore();
    }
    return output.join('');
  };
  return { ref, invoke };
}

const writeVersion: Implementer['implement'] = async ({ projectDir: buildDir }) => {
  writeFileSync(join(buildDir, MANIFEST), UPDATED);
  return { success: true, output: 'Updated the package version' };
};

function manifestReceipts(ref: { projectDir: string; sessionId: string }) {
  return (readEvidenceLedger(ref)?.approvals ?? []).map(({ actionClass, actionDescription }) => [
    actionClass,
    actionDescription,
  ]);
}

it.each(['resume', 'continue'] as const)('%s can grant the parked plan', async (command) => {
  const { ref, invoke } = await parkProtectedPlan(writeVersion);

  await invoke(command, CONSENT);

  expect(manifestReceipts(ref)).toEqual([['package_change', 'write package.json']]);
  expect(loadState(ref)?.phase).toBe('complete');
  expect(readFileSync(join(projectDir, MANIFEST), 'utf8')).toBe(UPDATED);
});

it('BUILD resume uses its saved receipt', async () => {
  const implement = vi
    .fn<Implementer['implement']>()
    .mockImplementationOnce(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { success: false, output: '' };
    })
    .mockImplementationOnce(async () => ({
      success: false,
      output: '',
      error: 'provider.quota: Insufficient Balance',
      outcome: 'usage-limit',
    }))
    .mockImplementation(writeVersion);
  const { ref, invoke } = await parkProtectedPlan(implement, true);

  await invoke('resume', CONSENT);
  expect(loadState(ref)?.phase).toBe('implementing');
  const approvals = readEvidenceLedger(ref)?.approvals;
  expect(readFileSync(join(projectDir, MANIFEST), 'utf8')).toBe(ORIGINAL);

  const output = await invoke('resume', '--on-seat-down', 'switch');

  expect(output).toContain('"type":"seat_switched"');
  expect(output).not.toContain('"type":"plan_card_opened"');
  expect(implement.mock.calls.map(([input]) => input.config.implementer.model)).toEqual([
    PRIMARY_MODEL,
    PRIMARY_MODEL,
    FALLBACK_MODEL,
  ]);
  expect(readEvidenceLedger(ref)?.approvals).toEqual(approvals);
  expect(manifestReceipts(ref)).toEqual([['package_change', 'write package.json']]);
  expect(loadState(ref)?.phase).toBe('complete');
  expect(readFileSync(join(projectDir, MANIFEST), 'utf8')).toBe(UPDATED);
});

it('retry with a late flag grants nothing', async () => {
  const implement = vi.fn(writeVersion);
  const { ref, invoke } = await parkProtectedPlan(implement);

  await expect(invoke('continue')).rejects.toMatchObject({ exitCode: 1 });
  expect(loadState(ref)?.pendingRecovery?.reason).toBe('approval-denied');
  expect(manifestReceipts(ref)).toEqual([]);

  await expect(invoke('continue', '--action', 'retry', CONSENT)).rejects.toMatchObject({
    exitCode: 1,
  });

  expect(implement).toHaveBeenCalledTimes(2);
  expect(loadState(ref)?.pendingRecovery).toMatchObject({
    reason: 'approval-denied',
    files: [MANIFEST],
    facts: { denialReason: 'APPROVAL_REQUIRED' },
  });
  expect(manifestReceipts(ref)).toEqual([]);
  expect(readFileSync(join(projectDir, MANIFEST), 'utf8')).toBe(ORIGINAL);
});
