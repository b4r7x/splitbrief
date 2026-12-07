import { ReviewRecordSchema } from '../../../../core/schemas/workflow/review-record.js';
import { plainUserMessage } from '../../../../core/types/user-input.js';
import { readActiveRunner } from '../../../../core/config/accessors/active-runner.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSnapshot } from '../../../snapshots/create.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir, readSpecFile } from '../../../../core/sessions/spec-files.js';
import { createJsonlSink } from '../../../events/sinks/jsonl.js';
import {
  attachedMessage,
  expectCompactMessage,
  expectResumedMessage,
} from '#testing/helpers/user-message.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { taskId } from '../../../../core/schemas/task.js';
import {
  disposeWctxIsolations,
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  makeWctx,
  seatChangeScreen,
} from '#testing/helpers/orchestrator-factories.js';
import {
  failedReviewVerdict,
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { loadState } from '../../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { transition } from '../../../../core/state/machine.js';
import { briefCorrections } from '../../../../core/state/lineage.js';
import { blockingKeys, reviewOutcomeOf } from '../../../../core/review/verdict.js';
import { loadConfig } from '../../../../core/config/load/io.js';
import { deriveRunStatus } from '../../../../core/sessions/run/status.js';
import { recoveryActionLabel } from '../../../../core/recovery/action-label.js';
import { createEvidenceLedger } from '../../../../core/evidence/ledger-state.js';
import { writeEvidenceLedger } from '../../../../core/evidence/ledger-storage.js';
import { createSteeringPort } from '../../../calls/steering.js';
import type { FinalReviewResult } from '../types.js';
import type { Planner, TypedCallContext } from '../../../planners/types.js';
import type { ConsultAnswer } from '../../../../core/schemas/consult.js';
import { applyConsultAnswer } from '../../consult/apply.js';
import { DECIDE_YOURSELF_ANSWER } from '../../../../core/recovery/decide.js';
import type { PlannerReplyAnswer } from '../../../../core/schemas/question.js';
import type { WorkflowContext } from '../../types.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { fixCyclesOf } from '../../../../core/state/selectors.js';
import type {
  ReviewVerdict,
  TriageInput,
  TriageResult,
} from '../../../../core/schemas/review/verdict.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { applyRecoveryAction } from '../../recovery/actions/apply.js';
import { diagnosePlannerCallFailure } from '../../recovery/planner-call-failure.js';
import { switchSeatAndPrepareResume } from '../../recovery/seat/switch/resume.js';
import { error } from '../../../../utils/error.js';
import { REVIEW_FILE } from '../../../../core/paths.js';
import { makeCommandRunner } from '#testing/helpers/validation-fixtures.js';
import { stuckTarget } from '../../../../core/review/stuck.js';
import { verifyClaimChecks } from '../verify-claims.js';
import { claimVerification } from '../verify-claims.js';
import { processError } from '../../../../lib/process/errors.js';
import { questionPromptStore } from '../../../../stores/prompts/question.js';
import { requestConsult } from '../../consult/request.js';
import { followReviewQuestion } from './ask.js';

const evidence = vi.hoisted(() => ({ detectRunnerEvidence: vi.fn() }));
vi.mock('../../../detection/runner-evidence/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/runner-evidence/detect.js')>()),
  ...evidence,
}));
import { followReviewAnswer, reviewPassed } from './follow.js';
import { haltVerdictlessReview } from './halts.js';
import { followPendingReview, runScheduledReview } from './scheduled.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

const CODEX_INPUT_TOO_LARGE =
  'Error: turn/start: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1106026}';

const dirs: string[] = [];
afterEach(async () => {
  await disposeWctxIsolations();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

function setupProject(): { projectDir: string; sessionId: string } {
  const ref = setupGitSessionProject({ prefix: 'run-review-test', sessionId: 'sess-run-review' });
  dirs.push(ref.projectDir);
  return ref;
}

const RUN_BASELINE = { head: null, runStartChangedFiles: [], fingerprints: {} };

/** A planner that answers each consult with the next answer of the script. */
function consultPlanner(
  script: readonly ConsultAnswer[],
  canResume = false,
): {
  planner: Planner;
  prompts: string[];
} {
  const answers = [...script];
  const prompts: string[] = [];
  const base = makePlanner();
  const planner = makePlanner({
    capabilities: { ...base.capabilities, supportsSessionResume: canResume },
    typedCall: (ctx: TypedCallContext) => ({
      seat: ctx.seat,
      typedOutput: 'fallback',
      canResume,
      invoke: async ({ prompt }) => {
        prompts.push(prompt);
        const next = answers.shift();
        if (next === undefined) throw new Error('the planner was asked once too often');
        return makeRunnerCallResult({ status: 'completed', text: JSON.stringify(next) });
      },
    }),
  });
  return { planner, prompts };
}

const cannotFix: ConsultAnswer = {
  answer: {
    diagnosis: 'The finding asks for a change the plan rules out',
    action: 'cannot',
    reason: 'The plan keeps the old error type',
    next: null,
  },
};

describe('review answer follower', () => {
  it('delivers an attached file into reviewer triage and publishes compact text once', async () => {
    const projectDir = createTempDir('review-attached-file');
    dirs.push(projectDir);
    const ref = { projectDir, sessionId: 'review-attached-file' };
    ensureSessionDir(projectDir, ref.sessionId);
    const message = attachedMessage(projectDir);
    const qa = [{ question: 'Change the API?', answer: message.displayText }];
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    bus.subscribe(createJsonlSink(ref));
    const callbacks = makeCallbacks({ onPlannerReply: async () => ({ message, qa }) }).callbacks;
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks }),
      state,
      callbacks,
      setTrackedState: () => {},
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: { question: 'Change the API?', whyOnlyUserCanAnswer: 'The plan defines the API' },
      },
    });
    expect(result.state.pendingTriage?.inputs.at(-1)?.text).toContain('PELICAN-42');
    expect(events.find((event) => event.type === 'user_message')).toMatchObject({ qa });
    await expectCompactMessage(ref, events, message);
    await expectResumedMessage(ref, message);
  });

  const fixWork = { fixTasks: [], rejected: [], ask: null };
  const input = {
    id: 'P1',
    kind: 'defect' as const,
    source: 'check' as const,
    file: 'src/a.ts',
    text: 'Typecheck failed',
  };

  const passing = {
    kind: 'pass' as const,
    blocking: [],
    minor: [],
    outOfScope: [],
    unverifiedCriteria: [],
    coverageErrors: [],
    criteria: [],
    redInputs: [],
  };
  const notVerifiedInput = {
    id: 'V1.1',
    kind: 'defect' as const,
    source: 'check' as const,
    file: null,
    text: 'Reviewer check V1 (node tools/run.mjs) failed and failed at the run base too',
  };
  const newFailureInput = {
    id: 'V1.1',
    kind: 'defect' as const,
    source: 'check' as const,
    file: 'src/a.test.ts',
    text: 'Reviewer check V1 (npm test) failed with new failures.',
  };
  const applyRecheckInput = {
    id: 'A1',
    kind: 'defect' as const,
    source: 'check' as const,
    file: null,
    text: 'Check K1 failed after Apply',
  };
  const rejecting = (id: string) => ({
    ...fixWork,
    rejected: [{ findingId: id, reason: 'No change needed' }],
  });

  it.each([
    ['a red the run base could not verify', notVerifiedInput],
    ['a red plan check', input],
    ['a reviewer check with new failures', newFailureInput],
    ['a red Apply re-check', applyRecheckInput],
  ])('passes a passing verdict whose answer rejects %s', (_name, red) => {
    expect(reviewPassed(passing, rejecting(red.id), [red])).toBe(true);
  });

  it('does not pass a passing verdict that rejects one red and leaves another', () => {
    expect(reviewPassed(passing, rejecting(input.id), [input, newFailureInput])).toBe(false);
  });

  it('does not pass a passing verdict while a check input remains pending', () => {
    expect(reviewPassed(passing, fixWork, [input])).toBe(false);
  });

  it('queues the answer to a reviewer question for another review without a planner call', async () => {
    const ref = setupProject();
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const callbacks = makeCallbacks({
      onPlannerReply: vi.fn(async () => plainUserMessage('Keep the planned API')),
    }).callbacks;
    const planner = makePlanner({ typedCall: vi.fn() });
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: {
          question: 'Change the API?',
          whyOnlyUserCanAnswer: 'The plan defines the public API.',
        },
      },
    });
    expect(result).toMatchObject({ next: 'review' });
    expect(result.state.phase).toBe('final-review');
    expect(result.state.pendingTriage?.inputs).toEqual([
      input,
      { id: 'A2', kind: 'answer', source: 'user', text: 'Keep the planned API', file: null },
    ]);
    expect(result.state.pendingTriage?.question).toBeUndefined();
    expect(result.state.fixCycles?.used).toBe(2);
    expect(planner.typedCall).not.toHaveBeenCalled();
  });

  it('after Decide for me, queues a reviewer question for the next review to decide without asking', async () => {
    const ref = setupProject();
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: { inputs: [input] },
      decideForMe: true as const,
    };
    saveState(ref, state);
    const onPlannerReply = vi.fn(async () => plainUserMessage('Keep the planned API'));
    const callbacks = makeCallbacks({ onPlannerReply }).callbacks;
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, callbacks }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: {
          question: 'Change the API?',
          whyOnlyUserCanAnswer: 'The plan defines the public API.',
        },
      },
    });
    expect(onPlannerReply).not.toHaveBeenCalled();
    expect(result).toMatchObject({ next: 'review' });
    expect(result.state.pendingTriage?.inputs).toEqual([
      input,
      { id: 'A2', kind: 'answer', source: 'user', text: 'Decide this yourself.', file: null },
    ]);
  });

  it('halts when no callback can answer the reviewer question', async () => {
    const ref = setupProject();
    const state = { ...pendingReview(), phase: 'final-review' as const };
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, callbacks }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: {
          question: 'Change the API?',
          whyOnlyUserCanAnswer: 'The plan defines the public API.',
        },
      },
    });
    expect(result).toMatchObject({ next: 'stop' });
    expect(result.state.pendingRecovery?.details?.join('\n')).toContain(
      'The review asked a question this run has no way to answer.',
    );
    expect(result.state.pendingTriage?.question?.question).toBe('Change the API?');
  });

  it('on Decide for me at an unanswered reviewer question, sends the question to the next review to decide', async () => {
    const ref = setupProject();
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const halted = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: {
          question: 'Change the API?',
          whyOnlyUserCanAnswer: 'The plan defines the public API.',
        },
      },
    });
    expect(halted.state.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      availableActions: ['revise', 'accept-as-is', 'decide-for-me', 'end-run'],
      facts: { question: 'Change the API?' },
    });

    const decided = await applyRecoveryAction({
      ...ref,
      state: halted.state,
      action: 'decide-for-me',
      bus,
    });
    if (!decided.ok) throw new Error(decided.message);
    expect(decided.state.decideForMe).toBe(true);
    expect(decided.state.pendingRecovery).toBeUndefined();
    expect(decided.state.phase).toBe('final-review');

    const followed = await followPendingReview({
      wctx: makeWctx({ ...ref, bus, callbacks }),
      state: decided.state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
    });
    expect(followed).toMatchObject({ next: 'review' });
    expect(followed?.state.pendingTriage?.question).toBeUndefined();
    expect(followed?.state.pendingTriage?.inputs).toEqual([
      input,
      { id: 'A2', kind: 'answer', source: 'user', text: 'Decide this yourself.', file: null },
    ]);
  });

  it('asks the planner on an answer that fixes nothing, and halts with its reason when it cannot', async () => {
    const ref = setupProject();
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const { planner, prompts } = consultPlanner([cannotFix]);
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Preserve the error');
    expect(result.next).toBe('stop');
    expect(result.state.phase).toBe('complete');
    expect(result.state.completedAt).toEqual(expect.any(String));
    expect(result.state.reviewStatus).toBe('failed');
    expect(result.state.pendingRecovery?.message).toBe('Final review found no fix for F1');
    expect(result.state.pendingRecovery?.facts).toMatchObject({
      noProgress: 'F1',
      cannot: 'The plan keeps the old error type',
      cannotBy: 'planner',
    });
    expect(result.state.pendingRecovery?.details?.[0]).toBe(
      'Planner said: The plan keeps the old error type',
    );
    expect(result.state.pendingRecovery?.facts).not.toHaveProperty('fixCycle');
    expect(result.state.pendingRecovery?.availableActions).toEqual([
      'revise',
      'accept-as-is',
      'end-run',
    ]);
    expect(result.state.pendingRecovery?.details?.join('\n')).toContain('P1');
    expect(events.filter((event) => event.type === 'workflow_complete')).toMatchObject([
      { review: 'failed', blocking: 1 },
    ]);
    const corrected = await applyRecoveryAction({
      ...ref,
      state: result.state,
      action: 'revise',
      comment: plainUserMessage('Fix the typecheck failure'),
      bus,
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) throw new Error(corrected.message);
    expect(corrected.state.phase).toBe('final-review');
    expect(corrected.state.fixCycles).toEqual({
      used: 2,
      notes: ['Fix the typecheck failure'],
      briefed: 2,
    });
    expect(corrected.state.pendingTriage?.inputs).toEqual([
      input,
      expect.objectContaining({ text: 'Fix the typecheck failure' }),
    ]);
  });

  const fixF1 = {
    ...fixWork,
    fixTasks: [{ ...makeTaskSpec({ id: 'T900', criteria: [] }), findingIds: ['F1'] }],
  };

  /** The final review after fix cycle 2, whose final review answer started that cycle against `blocking`. */
  function afterCycle(blocking: string[] | undefined, inputs: TriageInput[] = []): WorkflowState {
    const state = pendingReview();
    return {
      ...state,
      phase: 'final-review',
      ...(state.review !== undefined && {
        review: { ...state.review, scope: 'final' as const, judges: 2 },
      }),
      triage: [
        {
          cycle: 2,
          at: '2026-10-03T00:00:00Z',
          inputIds: ['F1'],
          result: fixF1,
          ...(blocking !== undefined && { blocking, scope: 'final' as const }),
        },
      ],
      pendingTriage: { inputs },
    };
  }

  async function follow(
    state: WorkflowState,
    answer: TriageResult = fixF1,
    planner: Planner = consultPlanner([cannotFix]).planner,
  ) {
    const ref = setupProject();
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    return followReviewAnswer({
      wctx: makeWctx({ ...ref, bus: makeBusRecorder().bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: answer,
    });
  }

  it('asks the planner when a fix cycle leaves the same blockers', async () => {
    const { planner, prompts } = consultPlanner([cannotFix]);
    const result = await follow(afterCycle(['finding:F1']), fixF1, planner);
    expect(prompts).toHaveLength(1);
    expect(result).toMatchObject({ next: 'stop' });
    expect(result.state.pendingRecovery?.message).toBe(
      'Final review made no progress on F1 after fix cycle 2',
    );
    expect(result.state.pendingRecovery?.facts).toMatchObject({ noProgress: 'F1', fixCycle: 2 });
    expect(result.state.fixCycles?.used).toBe(2);
    expect(result.state.tasks.map((task) => task.id)).toEqual(['T001', 'T002']);
  });

  /** A planner whose consult call throws, or answers with a broken typed object each time. */
  function failingPlanner(answer: 'throw' | 'broken'): { planner: Planner; prompts: string[] } {
    const prompts: string[] = [];
    const planner = makePlanner({
      typedCall: (ctx: TypedCallContext) => ({
        seat: ctx.seat,
        typedOutput: 'fallback',
        canResume: false,
        invoke: async ({ prompt }) => {
          prompts.push(prompt);
          if (answer === 'throw') throw new Error('The planner process stopped unexpectedly.');
          return makeRunnerCallResult({ status: 'completed', text: '{}' });
        },
      }),
    });
    return { planner, prompts };
  }

  async function followStuck(planner: Planner) {
    const ref = setupProject();
    const state = afterCycle(['finding:F1']);
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    const { bus, events } = makeBusRecorder();
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: fixF1,
    }).then(
      (followed) => followed,
      (err: unknown) => ({ threw: err instanceof Error ? err.message : String(err) }),
    );
    return { ref, result, events };
  }

  it('halts as a PLAN call failure when the planner call on a stuck review fails', async () => {
    const { planner, prompts } = failingPlanner('throw');
    const { ref, result, events } = await followStuck(planner);
    expect(result).toMatchObject({
      state: { pendingRecovery: { reason: 'planner-call-failed', seat: 'plan' } },
    });
    expect(result).toMatchObject({ next: 'stop' });
    if (!('state' in result)) throw new Error('the follower threw');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('F1: Preserve the error');
    expect(loadState(ref)?.pendingRecovery).toMatchObject({
      reason: 'planner-call-failed',
      seat: 'plan',
    });
    expect(result.state.tasks.map((task) => task.id)).toEqual(['T001', 'T002']);
    expect(result.state.fixCycles?.used).toBe(2);
    expect(events.flatMap((event) => (event.type === 'error' ? [event.message] : []))).toEqual([
      expect.stringContaining('Planner call on the stuck review failed'),
    ]);
  });

  it('halts as a PLAN protocol error when the planner answers a stuck review with a broken object', async () => {
    const { planner, prompts } = failingPlanner('broken');
    const { ref, result } = await followStuck(planner);
    expect(result).toMatchObject({
      state: { pendingRecovery: { reason: 'seat-protocol-error', seat: 'plan' } },
    });
    expect(result).toMatchObject({ next: 'stop' });
    if (!('state' in result)) throw new Error('the follower threw');
    expect(prompts).toHaveLength(2);
    expect(loadState(ref)?.pendingRecovery).toMatchObject({
      reason: 'seat-protocol-error',
      seat: 'plan',
    });
    expect(result.state.tasks.map((task) => task.id)).toEqual(['T001', 'T002']);
    expect(result.state.fixCycles?.used).toBe(2);
  });

  it.each([
    ['the last cycle moved a blocker', afterCycle(['finding:F1', 'finding:F2'])],
    ['the last cycle met a new blocker', afterCycle(['finding:F2'])],
    ['an older run recorded no blockers', afterCycle(undefined)],
  ])('starts fix cycle 3 without the planner when %s', async (_name, state) => {
    const result = await follow(state, fixF1, consultPlanner([]).planner);
    expect(result).toMatchObject({ next: 'fix' });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.fixCycles?.used).toBe(3);
    expect(result.state.phase).toBe('implementing');
  });

  it('starts another fix cycle on a round the user steered, with the same blockers', async () => {
    const note = {
      id: 'U1',
      kind: 'defect' as const,
      source: 'user' as const,
      text: 'Keep the error',
      file: null,
    };
    const answer = {
      ...fixF1,
      fixTasks: [{ ...makeTaskSpec({ id: 'T900', criteria: [] }), findingIds: ['F1', 'U1'] }],
    };
    const result = await follow(
      afterCycle(['finding:F1'], [note]),
      answer,
      consultPlanner([]).planner,
    );
    expect(result).toMatchObject({ next: 'fix' });
    expect(result.state.fixCycles?.used).toBe(3);
  });

  it('keys a red input by its command and failures, so a renumbered input that still fails asks the planner', async () => {
    const red = { ...input, id: 'P2', command: 'npm run typecheck', failureKeys: ['src/a.ts'] };
    const answer = {
      ...fixWork,
      fixTasks: [{ ...makeTaskSpec({ id: 'T900', criteria: [] }), findingIds: ['F1', 'P2'] }],
    };
    const state = afterCycle(['finding:F1', 'check:npm run typecheck:src/a.ts'], [red]);
    const review = state.review;
    if (review === undefined) throw new Error('pendingReview holds a review');
    const result = await follow(
      { ...state, review: { ...review, redInputs: [{ id: red.id, text: red.text }] } },
      answer,
    );
    expect(result.next).toBe('stop');
    expect(result.state.pendingRecovery?.facts).toMatchObject({
      noProgress: 'F1,P2',
      fixCycle: 2,
    });
  });

  it('keeps a pending red input blocking when the reviewer asks a question', async () => {
    const ref = setupProject();
    const review = pendingReview().review;
    const state: WorkflowState = {
      ...pendingReview(),
      ...(review !== undefined && {
        review: { ...review, redInputs: [{ id: input.id, text: input.text }] },
      }),
      phase: 'final-review',
      fixCycles: { used: 0, notes: [] },
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: {
        ...fixWork,
        ask: { question: 'Change the API?', whyOnlyUserCanAnswer: 'The API is public.' },
      },
    });
    expect(result.next).toBe('stop');
    expect(result.state.phase).toBe('complete');
    expect(result.state.reviewStatus).toBe('failed');
    expect(result.state.completedAt).toEqual(expect.any(String));
    expect(result.state.pendingRecovery?.availableActions).toEqual([
      'revise',
      'accept-as-is',
      'decide-for-me',
      'end-run',
    ]);
    expect(result.state.pendingRecovery?.details).toEqual([
      'The review asked a question this run has no way to answer.',
      'Question: Change the API?',
      'P1 failed',
    ]);
    expect(result.state.pendingRecovery?.facts?.blocking).toBe(2);
    expect(events.filter((event) => event.type === 'workflow_complete')).toMatchObject([
      { review: 'failed', blocking: 2 },
    ]);
  });

  it("keeps the reviewer's rejection when the question is asked again", async () => {
    const ref = setupProject();
    const review = pendingReview().review;
    if (review === undefined) throw new Error('pendingReview holds a review');
    const asking = {
      ...rejecting(input.id),
      ask: { question: 'Change the API?', whyOnlyUserCanAnswer: 'The API is public.' },
    };
    const state: WorkflowState = {
      ...pendingReview(),
      phase: 'final-review',
      triage: [
        {
          cycle: 3,
          at: '2026-10-04T00:00:01Z',
          reviewAt: review.at,
          inputIds: ['F1', input.id],
          result: asking,
          blocking: ['finding:F1'],
          scope: 'final',
        },
      ],
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const args = {
      wctx: makeWctx({ ...ref, bus, callbacks }),
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
    };
    const halted = await followReviewAnswer({ ...args, state, fixWork: asking });
    const revised = await applyRecoveryAction({
      ...ref,
      state: halted.state,
      action: 'revise',
      bus,
    });
    if (!revised.ok) throw new Error(revised.message);

    const again = await followPendingReview({ ...args, state: revised.state });
    expect(again).toMatchObject({ next: 'stop' });
    expect(again?.state.pendingRecovery?.details).toEqual([
      'The review asked a question this run has no way to answer.',
      'Question: Change the API?',
    ]);
  });

  it('counts a blocking finding that restates a red input once on the halt', async () => {
    const ref = setupProject();
    const review = pendingReview().review;
    if (review === undefined) throw new Error('pendingReview holds a review');
    const restated = review.verdict.findings.map((finding) => ({ ...finding, id: input.id }));
    const state: WorkflowState = {
      ...pendingReview(),
      review: {
        ...review,
        verdict: { ...review.verdict, findings: restated },
        redInputs: [{ id: input.id, text: input.text }],
      },
      phase: 'final-review',
      fixCycles: { used: 2, notes: [] },
      pendingTriage: { inputs: [input] },
    };
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    const { planner } = consultPlanner([cannotFix]);
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus: makeBusRecorder().bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork,
    });
    expect(result.next).toBe('stop');
    expect(result.state.pendingRecovery?.facts?.blocking).toBe(1);
  });

  it('names each red check on one line of the halt, once per check, without the text the reviewer reads', async () => {
    const ref = setupProject();
    const output = [
      '> app@1.4.0 test',
      '> node tools/run-specs.mjs',
      '',
      'signup form: expected 1 message, got 0',
      'Error: 2 specs failed',
      '',
    ].join('\n');
    const reviewerCheck = (id: string, file: string): TriageInput => ({
      id,
      kind: 'defect',
      source: 'check',
      file,
      text: `Reviewer check V1 (npm test) failed with new failures.\ncheck V1 did not pass (fail): exited with code 1: Error: 2 specs failed\nOutput tail:\n${output}`,
      checkIds: ['V1'],
      command: 'npm test',
      output,
    });
    const planCheck: TriageInput = {
      ...input,
      text: 'Check K004 did not pass (fail): src/a.ts(3,1): TS2322',
      checkIds: ['K004'],
      output: 'src/a.ts(3,1): TS2322\n',
    };
    const state = {
      ...pendingReview(),
      phase: 'final-review' as const,
      pendingTriage: {
        inputs: [
          reviewerCheck('V1.1', 'src/a.test.ts'),
          reviewerCheck('V1.2', 'src/b.test.ts'),
          planCheck,
        ],
      },
    };
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    const { planner } = consultPlanner([cannotFix]);
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus: makeBusRecorder().bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork,
    });
    expect(result.next).toBe('stop');
    expect(result.state.pendingRecovery?.availableActions).toContain('accept-as-is');
    expect(result.state.pendingRecovery?.details).toEqual([
      'Planner said: The plan keeps the old error type',
      'V1 failed · npm test · Error: 2 specs failed',
      'K004 failed · src/a.ts(3,1): TS2322',
    ]);
    expect(result.state.pendingRecovery?.details?.join('\n')).not.toContain('Output tail:');
  });

  it.each([
    ['a red the run base could not verify', notVerifiedInput],
    ['a red plan check', input],
    ['a reviewer check with new failures', newFailureInput],
    ['a red Apply re-check', applyRecheckInput],
  ])('stops counting %s once the reviewer rejects it', async (_name, red) => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...pendingReview(),
      phase: 'final-review',
      fixCycles: { used: 0, notes: [] },
      pendingTriage: { inputs: [red] },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const { planner } = consultPlanner([cannotFix]);
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: rejecting(red.id),
    });
    expect(result.next).toBe('stop');
    expect(result.state.phase).toBe('complete');
    expect(result.state.reviewStatus).toBe('failed');
    expect(result.state.pendingRecovery?.availableActions).toContain('accept-as-is');
    expect(result.state.pendingRecovery?.details).toEqual([
      'Planner said: The plan keeps the old error type',
    ]);
    expect(result.state.pendingRecovery?.facts?.blocking).toBe(1);
    expect(events.filter((event) => event.type === 'workflow_complete')).toMatchObject([
      { review: 'failed', blocking: 1 },
    ]);
  });
});

describe('the cannot title names each blocker as its detail line does', () => {
  const reviewerCheck: TriageInput = {
    id: 'V1.1',
    kind: 'defect',
    source: 'check',
    file: 'src/a.test.ts',
    text: 'Reviewer check V1 (npm test) failed with new failures.',
    checkIds: ['V1'],
    command: 'npm test',
    output: 'Error: 2 specs failed\n',
  };
  const planCheck: TriageInput = {
    id: 'P1',
    kind: 'defect',
    source: 'check',
    file: 'src/total.test.mjs',
    text: 'Check T001-K1 did not pass (fail): exited with code 1',
    checkIds: ['T001-K1'],
    command: 'node --test',
    output: 'not ok 1 - total adds two numbers\n',
  };
  const applyConflict: TriageInput = {
    id: 'A1',
    kind: 'defect',
    source: 'apply',
    file: 'src/form.ts',
    text: 'Apply merge conflict in src/form.ts',
  };
  const finding = (id: string, text: string) => ({
    id,
    kind: 'defect' as const,
    severity: 'blocking' as const,
    taskId: 'T001',
    file: null,
    line: null,
    text,
    acceptance: null,
    checkIds: null,
    criterionId: null,
  });

  it.each([
    [
      'two inputs of one reviewer check',
      [],
      [reviewerCheck, { ...reviewerCheck, id: 'V1.2', file: 'src/b.test.ts' }],
      'V1',
    ],
    [
      'a finding and a red reviewer check',
      [finding('F1', 'Preserve the error')],
      [reviewerCheck],
      'F1,V1',
    ],
    [
      "a finding under a red input's id",
      [finding('V1.1', `${reviewerCheck.text} The fix must keep the old error type.`)],
      [reviewerCheck],
      'V1',
    ],
    ['a red plan check', [], [planCheck], 'T001-K1'],
    ['an Apply input', [], [applyConflict], 'A1'],
  ])('names %s', async (_kind, findings, inputs, names) => {
    const ref = setupProject();
    const base = pendingReview();
    const review = base.review;
    if (review === undefined) throw new Error('pendingReview holds a review');
    const state: WorkflowState = {
      ...base,
      review: {
        ...review,
        verdict: { ...review.verdict, findings },
        redInputs: inputs.map(({ id, text }) => ({ id, text })),
      },
      phase: 'final-review',
      pendingTriage: { inputs },
    };
    saveState(ref, state);
    const callbacks = makeCallbacks().callbacks;
    const { planner } = consultPlanner([cannotFix]);
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork: { fixTasks: [], rejected: [], ask: null },
    });
    const issue = result.state.pendingRecovery;
    expect(issue?.message).toBe(`Final review found no fix for ${names.split(',').join(', ')}`);
    expect(issue?.facts).toMatchObject({ noProgress: names });
  });
});

describe('the review that judges a fix cycle', () => {
  const F1 = {
    id: 'F1',
    kind: 'defect' as const,
    severity: 'blocking' as const,
    taskId: 'T001',
    file: null,
    line: null,
    text: 'Preserve the error',
    acceptance: null,
    checkIds: null,
    criterionId: null,
  };
  const conflict: TriageInput = {
    id: 'A1',
    kind: 'defect',
    source: 'apply',
    text: 'Apply merge conflict in src/a.ts: resolve the conflict markers',
    file: 'src/a.ts',
  };
  const fixTask = (id: string, findingId: string): TriageResult => ({
    fixTasks: [{ ...makeTaskSpec({ id, criteria: [] }), findingIds: [findingId] }],
    rejected: [],
    ask: null,
  });

  function reviewed(
    state: WorkflowState,
    outcome: 'pass' | 'fail',
    red?: TriageInput,
    finding = F1,
  ): WorkflowState {
    return transition(state, {
      type: 'RECORD_REVIEW',
      review: {
        scope: 'final',
        cycle: fixCyclesOf(state).used,
        at: new Date().toISOString(),
        outcome,
        verification: [],
        verdict: {
          tasks: [],
          criteria: [],
          findings: outcome === 'fail' && red === undefined ? [finding] : [],
        },
        ...(red !== undefined && { redInputs: [{ id: red.id, text: red.text }] }),
      },
    });
  }

  /** What the final review writes before its answer is followed. */
  function triaged(state: WorkflowState, fixWork: TriageResult): WorkflowState {
    const review = state.review;
    if (review === undefined) throw new Error('expected a review');
    return transition(state, {
      type: 'RECORD_TRIAGE',
      record: {
        cycle: fixCyclesOf(state).used + 1,
        at: new Date().toISOString(),
        reviewAt: review.at,
        inputIds: [],
        result: fixWork,
        blocking: blockingKeys(reviewOutcomeOf(review), state.pendingTriage?.inputs ?? []),
        scope: review.scope === 'task' ? 'task' : 'final',
      },
    });
  }

  function taskReviewed(state: WorkflowState, afterTaskId: string): WorkflowState {
    const scheduled = transition(state, {
      type: 'START_SCHEDULED_REVIEW',
      afterTaskId: taskId(afterTaskId),
    });
    return transition(scheduled, {
      type: 'RECORD_REVIEW',
      review: {
        scope: 'task',
        cycle: fixCyclesOf(scheduled).used,
        at: new Date().toISOString(),
        outcome: 'fail',
        verification: [],
        verdict: {
          tasks: [{ id: taskId(afterTaskId), plan: 'partial', note: '' }],
          criteria: [],
          findings: [{ ...F1, taskId: afterTaskId }],
        },
      },
    });
  }

  function finishCycle(state: WorkflowState): WorkflowState {
    const done = {
      ...state,
      tasks: state.tasks.map((task) => ({ ...task, status: 'done' as const })),
    };
    return transition(done, { type: 'ALL_DONE' });
  }

  async function follow(
    state: WorkflowState,
    fixWork: TriageResult,
    overrides: Partial<WorkflowContext> = {},
    ref = setupProject(),
  ) {
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = overrides.callbacks ?? makeCallbacks().callbacks;
    const result = await followReviewAnswer({
      wctx: makeWctx({ ...ref, bus, ...overrides, callbacks }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      candidate: undefined,
      fixWork,
    });
    return { ...result, events, ref };
  }

  it.each(['fix-once', 'keep-fixing', 'accept-as-is', 'end-run'] as const)(
    'parks exactly before the fourth fix round and applies %s on the saved state',
    async (action) => {
      const proposal = fixTask('T900', 'F1');
      const state = triaged(
        reviewed(
          {
            ...runState('final-review'),
            workspace: undefined,
            fixCycles: { used: 5, briefed: 3, notes: [] },
          },
          'fail',
        ),
        proposal,
      );
      const halted = await follow(state, proposal);
      expect(halted.next).toBe('stop');
      expect(halted.state.tasks).toHaveLength(1);
      expect(halted.state.pendingRecovery?.availableActions).toEqual([
        'fix-once',
        'keep-fixing',
        'accept-as-is',
        'end-run',
      ]);
      const saved = loadState(halted.ref);
      if (!saved) throw new Error('Missing halted run');
      const { bus } = makeBusRecorder();
      const answered = await applyRecoveryAction({ ...halted.ref, bus, state: saved, action });
      expect(answered.ok).toBe(true);
      if (action === 'end-run') {
        expect(answered.state.closed?.as).toBe('ended');
      } else if (action === 'accept-as-is') {
        expect(answered.state.reviewStatus).toBe('accepted');
        expect(answered.state.acceptedAsIs?.findings).toEqual([F1.text]);
        expect(answered.state.review?.verdict.findings).toContainEqual(F1);
      } else {
        const resumed = loadState(halted.ref);
        if (!resumed) throw new Error('Missing saved decision');
        const callbacks = makeCallbacks().callbacks;
        const next = await followPendingReview({
          state: resumed,
          callbacks,
          wctx: makeWctx({ ...halted.ref, bus, callbacks }),
          candidate: undefined,
          setTrackedState: vi.fn(),
        });
        expect(next?.next).toBe('fix');
        if (!next) throw new Error('Missing fix round');
        expect(next.state.fixCycles?.briefed).toBe(4);
        const again = await follow(
          reviewed(finishCycle(next.state), 'fail', undefined, { ...F1, id: 'F2' }),
          fixTask('T901', 'F2'),
        );
        expect(again.next).toBe(action === 'fix-once' ? 'stop' : 'fix');
      }
    },
  );

  it('counts only rounds with briefs and keeps a task review ineligible for acceptance', async () => {
    const proposal = fixTask('T900', 'F1');
    async function followTaskReview(briefed: number) {
      const state = taskReviewed(
        {
          ...runState('implementing'),
          fixCycles: { used: 5, briefed, notes: [] },
        },
        'T001',
      );
      return follow(triaged(state, proposal), proposal);
    }
    const third = await followTaskReview(2);
    expect(third.next).toBe('fix');
    expect(third.state.fixCycles?.briefed).toBe(3);
    const fourth = await followTaskReview(3);
    expect(fourth.next).toBe('stop');
    expect(fourth.state.pendingRecovery?.availableActions).toEqual([
      'fix-once',
      'keep-fixing',
      'end-run',
    ]);
  });

  it('resumes one approved round after its briefs reached disk before its counter', async () => {
    const ref = setupProject();
    const proposal = fixTask('T900', 'F1');
    const original = reviewed(runState('final-review'), 'fail');
    const inserted = makeTask({ id: 'T002', fix: { cycle: 4, findings: [] } });
    const state = {
      ...original,
      tasks: [...original.tasks, inserted],
      pendingTriage: { inputs: [], approvedFix: proposal },
      fixCycles: { used: 3, briefed: 3, notes: [] },
    };
    saveState(ref, state);
    const saved = loadState(ref);
    if (!saved) throw new Error('Missing saved fix');
    const callbacks = makeCallbacks().callbacks;
    const result = await followPendingReview({
      state: saved,
      callbacks,
      wctx: makeWctx({ ...ref, callbacks }),
      candidate: undefined,
      setTrackedState: vi.fn(),
    });
    expect(result?.state.tasks.map((task) => task.id)).toEqual(['T001', 'T002']);
    expect(result?.state.fixCycles?.briefed).toBe(4);
  });

  it('opens a saved byte-only review with the unavailable-size note', async () => {
    const base = reviewed(runState('final-review'), 'fail');
    const review = ReviewRecordSchema.parse({
      ...base.review,
      patchSize: { files: 1, bytes: 190 },
    });
    const result = await follow(
      { ...base, review, fixCycles: { used: 3, briefed: 3, notes: [] } },
      fixTask('T900', 'F1'),
    );
    expect(result.state.pendingRecovery?.details).toContain(
      'Patch size unavailable for this saved review.',
    );
  });

  it('shows the criterion result after verification in the fix round question', async () => {
    const proposal = fixTask('T900', 'F1');
    const base = reviewed(runState('final-review'), 'fail');
    const review = base.review;
    if (!review) throw new Error('Missing review');
    const result = await follow(
      {
        ...base,
        fixCycles: { used: 3, briefed: 3, notes: [] },
        review: {
          ...review,
          verdict: {
            ...review.verdict,
            criteria: [{ id: 'C1', status: 'unverified', evidence: 'Handle empty input' }],
          },
          verification: [{ id: 'criterion:C1', status: 'pass', output: 'verified' }],
        },
      },
      proposal,
    );
    expect(result.state.pendingRecovery?.details).toContain('C1 (pass): Handle empty input');
  });

  const diagnosis = 'The fix brief edits the wrong file';
  const guidance: ConsultAnswer = {
    answer: {
      diagnosis,
      action: 'guidance',
      instructions: 'Keep the original error object',
      context: null,
    },
  };

  /** A final-review run whose first fix cycle, T002 for F1, ran and finished. */
  async function firstCycleRan(): Promise<WorkflowState> {
    const result = await follow(
      triaged(reviewed(runState('final-review'), 'fail'), fixTask('T900', 'F1')),
      fixTask('T900', 'F1'),
    );
    return finishCycle(result.state);
  }

  function runState(phase: 'final-review' | 'complete' | 'implementing'): WorkflowState {
    return {
      ...makeImplState([makeTask({ id: 'T001', status: 'done' })], {
        changedFilesBaseline: { ...RUN_BASELINE },
      }),
      phase,
      ...(phase === 'complete' && { reviewStatus: 'passed' as const }),
      workspace: { kind: 'worktree', path: '/tmp/x', base: { snapshotId: 'b', head: null } },
    };
  }

  it('fixes a second Apply conflict in the same file after the cycle that fixed the first passed', async () => {
    let state = transition(runState('complete'), {
      type: 'APPLY_REVIEW_START',
      merged: [],
      triage: [conflict],
    });
    let result = await follow(
      triaged(reviewed(state, 'fail', conflict), fixTask('T900', 'A1')),
      fixTask('T900', 'A1'),
    );
    state = reviewed(finishCycle(result.state), 'pass');
    expect(state.review?.judges).toBe(1);
    state = transition(state, { type: 'REVIEW_DONE', reviewStatus: 'passed' });

    state = transition(state, { type: 'APPLY_REVIEW_START', merged: [], triage: [conflict] });
    result = await follow(
      triaged(reviewed(state, 'fail', conflict), fixTask('T901', 'A1')),
      fixTask('T901', 'A1'),
    );
    expect(result).toMatchObject({ next: 'fix' });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.tasks.filter((task) => task.fix?.cycle === 2)).toHaveLength(1);
  });

  it('fixes after an Apply merge re-review that follows Accept as is, since no cycle ran after the halt', async () => {
    const { planner } = consultPlanner([guidance, cannotFix]);
    let state = await firstCycleRan();
    let result = await follow(
      triaged(reviewed(state, 'fail'), fixTask('T901', 'F1')),
      fixTask('T901', 'F1'),
      { planner },
    );
    expect(result.state.tasks.filter((task) => task.fix?.cycle === 2)).toHaveLength(1);
    state = finishCycle(result.state);
    result = await follow(
      triaged(reviewed(state, 'fail'), fixTask('T902', 'F1')),
      fixTask('T902', 'F1'),
      { planner },
    );
    expect(result.state.pendingRecovery?.message).toBe(
      'Final review made no progress on F1 after fix cycle 2',
    );
    state = transition(
      { ...result.state, pendingRecovery: undefined },
      { type: 'ACCEPT_AS_IS', findings: ['F1'] },
    );

    state = transition(state, { type: 'APPLY_REVIEW_START', merged: [] });
    result = await follow(
      triaged(reviewed(state, 'fail'), fixTask('T903', 'F1')),
      fixTask('T903', 'F1'),
      { planner },
    );
    expect(result).toMatchObject({ next: 'fix' });
    expect(result.state.tasks.filter((task) => task.fix?.cycle === 4)).toHaveLength(1);
  });

  it('asks the planner again on the task review after the inserted fix task, whatever id the reviewer gave it', async () => {
    const state = makeImplState(
      [makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002' })],
      {
        changedFilesBaseline: { ...RUN_BASELINE },
      },
    );
    const first = await follow(
      triaged(taskReviewed(state, 'T001'), fixTask('T900', 'F1')),
      fixTask('T900', 'F1'),
    );
    const inserted = first.state.tasks.find((task) => task.fix?.cycle === 1);
    expect(inserted?.id).toBe('T003');
    const done = {
      ...first.state,
      tasks: first.state.tasks.map((task) =>
        task.id === inserted?.id ? { ...task, status: 'done' as const } : task,
      ),
    };

    const judged = taskReviewed(done, 'T003');
    expect(judged.review?.judges).toBe(1);
    const { planner, prompts } = consultPlanner([guidance, cannotFix]);
    const second = await follow(triaged(judged, fixTask('T901', 'F1')), fixTask('T901', 'F1'), {
      planner,
    });
    const guided = second.state.tasks.find((task) => task.fix?.cycle === 2);
    expect(guided?.id).toBe('T004');
    expect(guided?.description).toContain('Planner guidance: Keep the original error object');
    const doneAgain = {
      ...second.state,
      tasks: second.state.tasks.map((task) =>
        task.id === guided?.id ? { ...task, status: 'done' as const } : task,
      ),
    };

    const again = await follow(
      triaged(taskReviewed(doneAgain, 'T004'), fixTask('T902', 'F1')),
      fixTask('T902', 'F1'),
      { planner },
    );
    expect(prompts).toHaveLength(2);
    expect(again).toMatchObject({ next: 'stop' });
    expect(again.state.pendingRecovery?.message).toBe(
      'Review T004 made no progress on F1 after fix cycle 2',
    );
  });

  describe('a stuck review asks the planner', () => {
    const rewrite: ConsultAnswer = {
      answer: {
        diagnosis,
        action: 'rewrite-task',
        task: makeTaskSpec({
          id: 'T002',
          title: 'Preserve the error in src/b.ts',
          checks: [],
          criteria: [],
        }),
      },
    };
    const askUser: ConsultAnswer = {
      answer: {
        diagnosis,
        action: 'ask-user',
        question: 'Which error should the handler keep?',
        whyOnlyUserCanAnswer: 'The plan names two errors',
        choices: null,
        default: null,
      },
    };
    const accept: ConsultAnswer = {
      answer: {
        diagnosis,
        action: 'accept',
        note: 'The old error type is part of the public API',
      },
    };
    const verifyK9: ConsultAnswer = {
      answer: { diagnosis: 'K9 is flaky', action: 'verify', checkIds: ['K9'], reason: 'flaky' },
    };
    const fixWorkNone: TriageResult = { fixTasks: [], rejected: [], ask: null };
    const refusingReviewer = (): Planner =>
      makePlanner({
        typedCall: () => {
          throw new Error('the reviewer was asked');
        },
      });

    it('asks the planner once and runs its rewritten fix brief as the next cycle', async () => {
      const { planner, prompts } = consultPlanner([rewrite]);
      const plannerContext = '--- @scope.md ---\nPreserve the old error type.';
      const finished = { ...(await firstCycleRan()), plannerContext };
      const result = await follow(
        triaged(reviewed(finished, 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        {
          config: makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'claude-code' } }),
          planner,
          reviewer: refusingReviewer(),
        },
      );
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('F1: Preserve the error');
      expect(prompts[0]).toContain(
        `## Original User Request\nThe user wrote this request when starting the run.\n\n\`\`\`\n${result.state.feature}\n\n<user-context>\n${plannerContext}\n</user-context>\n\`\`\``,
      );
      expect(result).toMatchObject({ next: 'fix' });
      expect(result.state.pendingRecovery).toBeUndefined();
      expect(result.state.pendingTriage).toBeUndefined();
      const next = result.state.tasks.filter((task) => task.fix?.cycle === 2);
      expect(next.map((task) => task.title)).toEqual(['Preserve the error in src/b.ts']);
      expect(next[0]?.fix?.findings.map((finding) => finding.id)).toEqual(['F1']);
      expect(result.events.filter((event) => event.type === 'consult_answered')).toMatchObject([
        {
          taskId: 'T002',
          reason: 'no-progress',
          action: 'rewrite-task',
          newTaskIds: ['T003'],
        },
      ]);
    });

    it("repairs a rewrite that targets the user's own file the run left alone", async () => {
      const ref = setupProject();
      mkdirSync(join(ref.projectDir, 'src'), { recursive: true });
      writeFileSync(join(ref.projectDir, 'src/user.ts'), 'export const user = true;\n');
      const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
      const ran = await firstCycleRan();
      const state: WorkflowState = {
        ...ran,
        changedFilesBaseline: { ...RUN_BASELINE, runStartChangedFiles: ['src/user.ts'] },
        workspace: {
          kind: 'worktree',
          path: '/tmp/x',
          base: { snapshotId: base.manifest.id, head: null },
        },
      };
      const userRewrite: ConsultAnswer = {
        answer: {
          diagnosis,
          action: 'rewrite-task',
          task: makeTaskSpec({
            id: 'T002',
            suggestedFiles: ['src/user.ts'],
            checks: [],
            criteria: [],
          }),
        },
      };
      const { planner, prompts } = consultPlanner([userRewrite, rewrite]);
      const result = await follow(
        triaged(reviewed(state, 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { planner },
        ref,
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(
        'Fix task T002 targets src/user.ts: it was already changed when this run started, and this run did not change it.',
      );
      expect(result).toMatchObject({ next: 'fix' });
      const next = result.state.tasks.filter((task) => task.fix?.cycle === 2);
      expect(next.map((task) => task.title)).toEqual(['Preserve the error in src/b.ts']);
    });

    it('asks the planner again, with its earlier answer, when its round left the same blockers', async () => {
      const { planner, prompts } = consultPlanner([rewrite, guidance]);
      const second = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { planner },
      );
      const again = await follow(
        triaged(reviewed(finishCycle(second.state), 'fail'), fixTask('T902', 'F1')),
        fixTask('T902', 'F1'),
        { planner },
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain('Your earlier answers');
      expect(prompts[1]).toContain(
        `Your earlier answers on reviews without progress, oldest first:\nT002: ${diagnosis}; replaced with "Preserve the error in src/b.ts"`,
      );
      expect(again).toMatchObject({ next: 'fix' });
      expect(again.state.pendingRecovery).toBeUndefined();
      const third = again.state.tasks.filter((task) => task.fix?.cycle === 3);
      expect(third.map((task) => task.description)).toEqual([
        expect.stringContaining('Planner guidance: Keep the original error object'),
      ]);
    });

    it('refuses guidance on a round whose reviewer wrote no fix brief, and runs the repaired rewrite', async () => {
      const { planner, prompts } = consultPlanner([guidance, rewrite]);
      const result = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail'), fixWorkNone),
        fixWorkNone,
        { planner },
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(
        'guidance needs a reviewer fix brief to carry it; this review wrote none',
      );
      expect(result).toMatchObject({ next: 'fix' });
      const next = result.state.tasks.filter((task) => task.fix?.cycle === 2);
      expect(next.map((task) => task.title)).toEqual(['Preserve the error in src/b.ts']);
      expect(next[0]?.fix?.findings.map((finding) => finding.id)).toEqual(['F1']);
    });

    it('accepts the blockers with the planner note and closes the final review as accepted', async () => {
      const ref = setupProject();
      const { planner } = consultPlanner([accept]);
      const failed = reviewed(await firstCycleRan(), 'fail');
      const review = failed.review;
      if (review === undefined) throw new Error('expected a review');
      const marked = {
        ...failed,
        review: {
          ...review,
          verdict: {
            ...review.verdict,
            tasks: [{ id: taskId('T001'), plan: 'met' as const, note: 'The handler is in place' }],
          },
        },
      };
      const result = await follow(
        triaged(marked, fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { planner },
        ref,
      );
      expect(result).toMatchObject({ next: 'accepted' });
      expect(result.state.pendingRecovery).toBeUndefined();
      expect(result.state.reviewStatus).toBe('failed');
      expect(result.state.acceptedAsIs).toMatchObject({
        findings: ['Preserve the error'],
        note: 'The old error type is part of the public API',
        by: 'planner',
      });
      expect(
        deriveRunStatus({ reviewNone: false, state: result.state, liveness: 'not-alive' }).kind,
      ).toBe('ready-to-apply');
      expect(readSpecFile(ref, REVIEW_FILE)).toContain(
        '**Accepted by the planner**\n\nThe old error type is part of the public API',
      );
      expect(readSpecFile(ref, REVIEW_FILE)).toContain(
        '- [met] T001 Create hello module — The handler is in place\n',
      );
      expect(result.events.filter((event) => event.type === 'consult_answered')).toMatchObject([
        { action: 'accept', note: 'The old error type is part of the public API' },
      ]);
      expect(result.events.filter((event) => event.type === 'workflow_complete')).toMatchObject([
        { review: 'failed', blocking: 1 },
      ]);
    });

    it('refuses an accept while an Apply conflict blocks', async () => {
      let state = transition(runState('complete'), {
        type: 'APPLY_REVIEW_START',
        merged: [],
        triage: [conflict],
      });
      const first = await follow(
        triaged(reviewed(state, 'fail', conflict), fixTask('T900', 'A1')),
        fixTask('T900', 'A1'),
      );
      state = transition(finishCycle(first.state), { type: 'QUEUE_TRIAGE', inputs: [conflict] });
      const { planner, prompts } = consultPlanner([accept, cannotFix]);
      const result = await follow(
        triaged(reviewed(state, 'fail', conflict), fixTask('T901', 'A1')),
        fixTask('T901', 'A1'),
        { planner },
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain('accept cannot take A1 while it blocks');
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.acceptedAsIs).toBeUndefined();
    });

    const redCheck: TriageInput = {
      id: 'K1.1',
      kind: 'defect',
      source: 'check',
      text: 'Check K1 failed',
      file: null,
    };

    it.each([
      ['the conflict alone', [conflict]],
      ['a red check and the conflict', [redCheck, conflict]],
    ])('offers no Accept as is while an Apply input blocks: %s', async (_name, inputs) => {
      const state = transition(runState('complete'), {
        type: 'APPLY_REVIEW_START',
        merged: [],
        triage: inputs,
      });
      const { planner } = consultPlanner([cannotFix]);
      const result = await follow(reviewed(state, 'fail'), fixWorkNone, { planner });
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.phase).toBe('complete');
      expect(result.state.reviewStatus).toBe('failed');
      expect(result.state.pendingRecovery?.availableActions).toEqual(['revise', 'end-run']);
    });

    it('names a red check on its one line and an Apply conflict in its own words on the halt', async () => {
      const state = transition(runState('complete'), {
        type: 'APPLY_REVIEW_START',
        merged: [],
        triage: [
          conflict,
          { ...redCheck, checkIds: ['K1'], output: 'src/a.ts(3,1): TS2322\n' },
          { ...conflict, id: 'A2', text: 'Apply merge conflict in src/b.ts', file: 'src/b.ts' },
        ],
      });
      const { planner } = consultPlanner([cannotFix]);
      const result = await follow(reviewed(state, 'fail'), fixWorkNone, { planner });
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.pendingRecovery?.details).toEqual([
        'Planner said: The plan keeps the old error type',
        'K1 failed · src/a.ts(3,1): TS2322',
        'A1: Apply merge conflict in src/a.ts: resolve the conflict markers',
        'A2: Apply merge conflict in src/b.ts',
      ]);
    });

    it("refuses the planner's accept while a red check blocks, and offers you Accept as is on the halt", async () => {
      let state = transition(runState('final-review'), {
        type: 'QUEUE_TRIAGE',
        inputs: [redCheck],
      });
      const first = await follow(
        triaged(reviewed(state, 'fail', redCheck), fixTask('T900', 'K1.1')),
        fixTask('T900', 'K1.1'),
      );
      state = transition(finishCycle(first.state), { type: 'QUEUE_TRIAGE', inputs: [redCheck] });
      const { planner, prompts } = consultPlanner([accept, cannotFix]);
      const result = await follow(
        triaged(reviewed(state, 'fail', redCheck), fixTask('T901', 'K1.1')),
        fixTask('T901', 'K1.1'),
        { planner },
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain(
        'A red check or an Apply conflict that blocks cannot be accepted',
      );
      expect(prompts[1]).toContain('accept cannot take K1.1 while it blocks');
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.acceptedAsIs).toBeUndefined();
      expect(result.state.pendingRecovery?.availableActions).toContain('accept-as-is');
    });

    it('re-runs the check the planner names past its stored red, then starts a cycle with no brief that the next review judges against the reviewer blockers', async () => {
      const ref = setupProject();
      writeFileSync(join(ref.projectDir, 'kept.txt'), 'kept\n');
      const ran = await firstCycleRan();
      const state = reviewed(
        {
          ...ran,
          plan: {
            summary: 'Keep the error',
            decisions: [],
            criteria: [],
            checks: [{ id: 'K9', kind: 'cmd', value: 'test -e kept.txt' }],
            validation: null,
          },
        },
        'fail',
      );
      const ctx = { ...ref, workspaceDir: ref.projectDir, config: makeNoValidationConfig() };
      saveState(ref, state);
      const stored = await verifyClaimChecks(
        {
          ...ctx,
          bus: makeBusRecorder().bus,
          runCommand: makeCommandRunner(
            processError.exitCode({ command: 'test', code: 1, stderr: 'flaky', output: 'flaky' }),
          ),
        },
        state,
        ['K9'],
        [],
        new Date().toISOString(),
      );
      expect(claimVerification(stored, ['K9']).status).toBe('fail');
      const reviewer = triaged(state, fixTask('T901', 'F1'));
      const { planner } = consultPlanner([verifyK9]);
      const result = await follow(reviewer, fixTask('T901', 'F1'), { planner }, ref);
      const rows = result.events.flatMap((event) =>
        event.type === 'full_suite' && event.id === 'K9' ? [event.status] : [],
      );
      expect(rows).toEqual(['running', 'done']);
      expect(result).toMatchObject({ next: 'fix' });
      expect(result.state.tasks.filter((task) => task.fix?.cycle === 2)).toEqual([]);
      expect(result.events.filter((event) => event.type === 'review_fix_started')).toMatchObject([
        { cycle: 1, taskIds: [] },
      ]);
      expect(result.state.fixCycles?.used).toBe(2);
      expect(fixCyclesOf(result.state).briefed).toBe(1);
      expect(result.events.filter((event) => event.type === 'consult_answered')).toMatchObject([
        { action: 'verify', checkIds: ['K9'] },
      ]);

      const again = consultPlanner([cannotFix]);
      const next = await follow(
        reviewed(finishCycle(result.state), 'fail'),
        fixTask('T902', 'F1'),
        { planner: again.planner },
        ref,
      );
      expect(again.prompts).toHaveLength(1);
      expect(next).toMatchObject({ next: 'stop' });
      expect(next.state.pendingRecovery?.message).toBe(
        'Final review made no progress on F1 after fix cycle 1',
      );
    });

    it('reuses a red the recorded verify stored before a stop, on continue', async () => {
      const ref = setupProject();
      const ran = await firstCycleRan();
      const state = triaged(
        reviewed(
          {
            ...ran,
            plan: {
              summary: 'Keep the error',
              decisions: [],
              criteria: [],
              checks: [{ id: 'K9', kind: 'cmd', value: 'test -e kept.txt' }],
              validation: null,
            },
          },
          'fail',
        ),
        fixTask('T901', 'F1'),
      );
      const target = stuckTarget(state, 1);
      if (target === undefined) throw new Error('expected a stuck target');
      const recorded = transition(state, {
        type: 'RECORD_CONSULT',
        taskId: target.id,
        revision: target.revision ?? 1,
        reason: 'no-progress',
        answer: verifyK9,
      });
      saveState(ref, recorded);
      const ctx = { ...ref, workspaceDir: ref.projectDir, config: makeNoValidationConfig() };
      await verifyClaimChecks(
        {
          ...ctx,
          bus: makeBusRecorder().bus,
          runCommand: makeCommandRunner(
            processError.exitCode({ command: 'test', code: 1, stderr: 'red', output: 'red' }),
          ),
        },
        recorded,
        ['K9'],
        [],
        new Date().toISOString(),
      );
      const { planner, prompts } = consultPlanner([]);
      const result = await follow(recorded, fixTask('T901', 'F1'), { planner }, ref);
      expect(prompts).toHaveLength(0);
      expect(
        result.events.filter(
          (event) => event.type === 'full_suite' && event.id === 'K9' && event.status === 'done',
        ),
      ).toMatchObject([{ passed: false, reusedAt: expect.any(String) }]);
      expect(result).toMatchObject({ next: 'fix' });
    });

    it('follows the accept the run recorded before a stop, without asking again', async () => {
      const ran = await firstCycleRan();
      const state = triaged(reviewed(ran, 'fail'), fixTask('T901', 'F1'));
      const target = stuckTarget(state, 1);
      if (target === undefined) throw new Error('expected a stuck target');
      const recorded = transition(state, {
        type: 'RECORD_CONSULT',
        taskId: target.id,
        revision: target.revision ?? 1,
        reason: 'no-progress',
        answer: accept,
      });
      const { planner, prompts } = consultPlanner([]);
      const result = await follow(recorded, fixTask('T901', 'F1'), { planner });
      expect(prompts).toHaveLength(0);
      expect(result).toMatchObject({ next: 'accepted' });
      expect(result.state.acceptedAsIs).toMatchObject({
        note: 'The old error type is part of the public API',
        by: 'planner',
      });
    });

    it('asks the user the planner question on the review question path', async () => {
      const { planner } = consultPlanner([askUser]);
      const result = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { planner },
      );
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.pendingTriage?.question).toEqual({
        question: 'Which error should the handler keep?',
        whyOnlyUserCanAnswer: 'The plan names two errors',
      });
      expect(result.state.pendingRecovery?.details?.join('\n')).toContain(
        'The review asked a question this run has no way to answer.',
      );
    });

    it('stuck consult keeps its choices and scoped default on cold continue', async () => {
      const ref = setupProject();
      const question = 'You said "Keep src/b.ts unchanged." May BUILD edit only src/b.ts?';
      const permission = 'Yes, edit only src/b.ts.';
      const refusal = 'Keep src/b.ts unchanged.';
      const { planner, prompts } = consultPlanner([
        {
          answer: {
            diagnosis,
            action: 'ask-user',
            question,
            whyOnlyUserCanAnswer: 'The user restricted the allowed files.',
            choices: [permission, refusal],
            default: permission,
          },
        },
      ]);
      const interrupted = new Error('Simulate interruption after saving the question');
      const asked = vi.fn(async () => {
        throw interrupted;
      });
      const fixWork = fixTask('T901', 'F1');

      await expect(
        follow(
          triaged(reviewed(await firstCycleRan(), 'fail'), fixWork),
          fixWork,
          { planner, callbacks: makeCallbacks({ onPlannerReply: asked }).callbacks },
          ref,
        ),
      ).rejects.toBe(interrupted);

      expect(asked).toHaveBeenCalledOnce();
      expect(asked).toHaveBeenCalledWith(
        expect.objectContaining({
          questions: [
            expect.objectContaining({
              text: question,
              type: 'choice',
              options: [permission, refusal],
              default: permission,
            }),
          ],
        }),
      );
      const saved = loadState(ref);
      if (saved === null) throw new Error('The review saved no state');
      expect(saved.pendingTriage?.question).toMatchObject({
        question,
        choices: [permission, refusal],
        default: permission,
      });

      const callbacks = makeCallbacks().callbacks;
      const result = await followPendingReview({
        wctx: makeWctx({ ...ref, callbacks, planner }),
        state: saved,
        callbacks,
        setTrackedState: vi.fn(),
        candidate: undefined,
      });

      expect(prompts).toHaveLength(1);
      expect(result).toMatchObject({ next: 'review' });
      expect(result?.state.pendingTriage?.question).toBeUndefined();
      expect(result?.state.pendingTriage?.inputs).toContainEqual(
        expect.objectContaining({
          kind: 'answer',
          text: permission,
        }),
      );
      if (result === undefined) throw new Error('The review did not continue');
      expect(briefCorrections(result.state, taskId('T002'))).toContain(
        `Question: ${question}
Answer: ${permission}`,
      );
    });

    const resumeQuestion = 'May BUILD edit only src/b.ts?';
    const resumeWhy = 'The user restricted the allowed files.';
    const permission = 'Yes, edit only src/b.ts.';
    const refusal = 'Keep src/b.ts unchanged.';
    const choices = [permission, refusal];
    const pendingQuestion = { question: resumeQuestion, whyOnlyUserCanAnswer: resumeWhy };
    const reviewAt = '2026-11-20T14:00:00.000Z';
    const consultAt = new Date('2026-11-20T14:00:01.000Z');

    function savedQuestion(options: {
      scope: 'scheduled' | 'final';
      choices: string[] | null;
      default: string | null;
      format: 'HEAD' | 'current';
      mismatch?: 'task' | 'round' | 'question' | 'action';
    }): WorkflowState {
      const base = runState('final-review');
      const scheduled = options.scope === 'scheduled';
      const reviewedState = scheduled
        ? taskReviewed({ ...base, phase: 'implementing' }, 'T001')
        : reviewed(base, 'fail');
      const review = reviewedState.review;
      if (review === undefined) throw new Error('The fixture needs a review');
      const recorded = transition(
        { ...reviewedState, review: { ...review, at: reviewAt } },
        {
          type: 'RECORD_CONSULT',
          taskId: taskId('T001'),
          revision: 1,
          reason: 'no-progress',
          answer:
            options.mismatch === 'action'
              ? cannotFix
              : {
                  answer: {
                    diagnosis,
                    action: 'ask-user',
                    ...pendingQuestion,
                    ...(options.mismatch === 'question' && {
                      question: 'May BUILD edit src/c.ts?',
                    }),
                    choices: options.choices,
                    default: options.default,
                  },
                },
        },
        { now: options.mismatch === 'round' ? new Date('2026-11-20T13:59:59.000Z') : consultAt },
      );
      const target = recorded.tasks[0];
      if (target === undefined) throw new Error('The fixture needs a task');
      return transition(
        options.mismatch === 'task'
          ? { ...recorded, tasks: [{ ...target, id: taskId('T002'), parentId: target.id }] }
          : recorded,
        {
          type: 'QUEUE_TRIAGE',
          inputs: [],
          question: {
            ...pendingQuestion,
            ...(options.format === 'current' &&
              options.choices !== null && { choices: options.choices }),
            ...(options.format === 'current' &&
              options.default !== null && { default: options.default }),
          },
        },
      );
    }

    const resumeCases: {
      name: string;
      scope: 'scheduled' | 'final';
      format: 'HEAD' | 'current';
      choices: string[] | null;
      default: string | null;
      reply: 'batch' | 'decide' | 'plain' | 'headless' | 'auto';
      answer?: string;
    }[] = [
      {
        name: 'Enter on the choice default',
        scope: 'scheduled',
        format: 'HEAD',
        choices,
        default: permission,
        reply: 'batch',
        answer: permission,
      },
      {
        name: 'headless choice default',
        scope: 'final',
        format: 'HEAD',
        choices,
        default: permission,
        reply: 'headless',
        answer: permission,
      },
      {
        name: 'explicit permission',
        scope: 'final',
        format: 'current',
        choices,
        default: null,
        reply: 'batch',
        answer: permission,
      },
      {
        name: 'explicit refusal',
        scope: 'scheduled',
        format: 'current',
        choices,
        default: permission,
        reply: 'batch',
        answer: refusal,
      },
      {
        name: 'typed text',
        scope: 'final',
        format: 'current',
        choices: null,
        default: null,
        reply: 'batch',
        answer: 'Edit src/b.ts after checking its callers.',
      },
      {
        name: 'Decide for me',
        scope: 'final',
        format: 'HEAD',
        choices,
        default: null,
        reply: 'decide',
        answer: DECIDE_YOURSELF_ANSWER,
      },
      {
        name: 'plain reply',
        scope: 'scheduled',
        format: 'HEAD',
        choices: null,
        default: permission,
        reply: 'plain',
        answer: refusal,
      },
      {
        name: 'automatic free-text default',
        scope: 'final',
        format: 'HEAD',
        choices: null,
        default: permission,
        reply: 'auto',
        answer: permission,
      },
      {
        name: 'unanswered choice without a default',
        scope: 'scheduled',
        format: 'HEAD',
        choices,
        default: null,
        reply: 'headless',
      },
    ];

    it.each(resumeCases)('continues a $scope review saved by $format with $name', async (test) => {
      const ref = setupProject();
      const queued = savedQuestion(test);
      saveState(ref, test.reply === 'auto' ? { ...queued, decideForMe: true } : queued);
      const state = loadState(ref);
      if (state === null) throw new Error('The review saved no state');
      const { bus, events } = makeBusRecorder();
      const answer: PlannerReplyAnswer | ReturnType<typeof plainUserMessage> | undefined =
        test.answer === undefined || test.reply === 'headless' || test.reply === 'auto'
          ? undefined
          : test.reply === 'plain'
            ? plainUserMessage(test.answer)
            : {
                message: plainUserMessage(`1. ${resumeQuestion}\n${test.answer}`),
                qa: [{ question: resumeQuestion, answer: test.answer }],
                ...(test.reply === 'decide' && { decideForMe: true }),
              };
      const callbacks = makeCallbacks().callbacks;
      if (answer !== undefined) {
        callbacks.onPlannerReply = async () => {
          expect(loadState(ref)?.pendingTriage?.question).toEqual({
            ...pendingQuestion,
            ...(test.choices !== null && { choices: test.choices }),
            ...(test.default !== null && { default: test.default }),
          });
          return answer;
        };
      }
      const result = await followPendingReview({
        wctx: makeWctx({ ...ref, bus, callbacks, planner: consultPlanner([]).planner }),
        state,
        callbacks,
        setTrackedState: () => {},
        candidate: undefined,
      });
      if (result === undefined) throw new Error('The review did not continue');

      if (test.reply !== 'auto') {
        const question = {
          id: 'review-ask',
          text: resumeQuestion,
          ...(test.choices === null
            ? { type: 'input' }
            : { type: 'choice', options: test.choices }),
          ...(test.default !== null && { default: test.default }),
        };
        expect(events.find((event) => event.type === 'planner_questions_asked')).toMatchObject({
          questions: [question],
        });
      }
      const corrections = briefCorrections(result.state, taskId('T001'));
      if (test.answer === undefined) {
        expect(result.next).toBe('stop');
        expect(result.state.pendingTriage?.question?.question).toBe(resumeQuestion);
        expect(corrections).toEqual([]);
        expect(events.find((event) => event.type === 'user_message')).toBeUndefined();
      } else {
        expect(result.next).toBe('review');
        expect(corrections).toEqual([`Question: ${resumeQuestion}\nAnswer: ${test.answer}`]);
        expect(result.state.pendingTriage?.inputs).toContainEqual(
          expect.objectContaining({
            kind: 'answer',
            text:
              answer === undefined
                ? test.answer
                : 'message' in answer
                  ? answer.message.text
                  : answer.text,
          }),
        );
        expect(events.find((event) => event.type === 'user_message')).toMatchObject({
          qa: [{ question: resumeQuestion, answer: test.answer }],
        });
      }
      expect(result.state.decideForMe).toBe(
        test.reply === 'decide' || test.reply === 'auto' ? true : undefined,
      );
    });

    it.each([
      { scope: 'scheduled', entry: 'live', kind: 'structured', resumed: false },
      { scope: 'final', entry: 'live', kind: 'plain', resumed: true },
      { scope: 'scheduled', entry: 'current', kind: 'plain', resumed: false },
      { scope: 'final', entry: 'HEAD', kind: 'structured', resumed: true },
    ] as const)(
      'saves a $kind attachment refusal for a $scope review from $entry',
      async ({ scope, entry, kind, resumed }) => {
        const ref = setupProject();
        const queued = savedQuestion({
          scope,
          choices,
          default: permission,
          format: entry === 'HEAD' ? 'HEAD' : 'current',
        });
        const state = { ...queued, ...(resumed && { plannerSessionId: 'thread-for-review' }) };
        saveState(ref, state);
        const file = join(ref.projectDir, 'scope.md');
        writeFileSync(file, refusal);
        const displayText = 'See @scope.md';
        const text = `${displayText}\n\n--- @scope.md ---\n${refusal}`;
        const message = {
          ...plainUserMessage(displayText),
          text,
          attachedInputs: [{ path: file, kind: 'text' as const }],
        };
        const callbacks = makeCallbacks({
          onPlannerReply: async ({ questions }) => {
            if (kind === 'plain') return message;
            questionPromptStore.setQuestions(questions);
            return questionPromptStore.answer(message);
          },
        }).callbacks;
        const { bus, events } = makeBusRecorder();
        const { planner, prompts } = consultPlanner([cannotFix], resumed);
        const wctx = makeWctx({ ...ref, bus, callbacks, planner });
        const args = { wctx, state, callbacks, setTrackedState: () => {}, candidate: undefined };
        const result =
          entry === 'live'
            ? await followReviewQuestion({
                ...args,
                ask: pendingQuestion,
                inputs: [],
                blocking: 1,
                redInputs: [],
              })
            : await followPendingReview(args);
        expect(result?.next).toBe('review');
        const saved = loadState(ref);
        const task = saved?.tasks[0];
        if (saved === null || task === undefined) throw new Error('The review saved no task');
        const correction = `Question: ${resumeQuestion}\nAnswer: ${text}`;
        expect(briefCorrections(saved, task.id)).toEqual([correction]);
        expect(saved.pendingTriage?.inputs).toContainEqual(
          expect.objectContaining({
            kind: 'answer',
            text: kind === 'plain' ? text : `1. ${resumeQuestion}\n${text}`,
          }),
        );
        const published = events.filter((event) => event.type === 'user_message');
        expect(published).toHaveLength(1);
        expect(published[0]).toMatchObject({
          qa: [{ question: resumeQuestion, answer: displayText }],
        });
        expect(JSON.stringify(published)).not.toContain(refusal);

        const consulted = await requestConsult(
          { ...wctx, state: saved },
          { task, reason: 'failed', failingOutput: 'The check is still red.' },
        );
        expect(consulted).toEqual({ answer: cannotFix });
        expect(prompts[0]).toContain(
          resumed ? '# Consult continued' : '# Consult on a failing task',
        );
        expect(prompts[0]).toContain(`## Operator Instructions\n`);
        expect(prompts[0]).toContain(correction);

        const nextQuestion = 'Which change should BUILD try now?';
        const onPlannerReply = vi.fn(async () => undefined);
        await applyConsultAnswer(
          {
            ...wctx,
            workspaceDir: ref.projectDir,
            state: saved,
            taskStartSnapshot: { head: '', files: [], dirtyFileContents: {} },
            callbacks: { ...callbacks, onPlannerReply },
          },
          task,
          {
            answer: {
              action: 'ask-user',
              diagnosis: 'The check is still red.',
              question: nextQuestion,
              whyOnlyUserCanAnswer: 'The user set the scope.',
              choices: null,
              default: null,
            },
          },
          { head: '', files: [], dirtyFileContents: {} },
        );
        expect(onPlannerReply).toHaveBeenCalledWith(
          expect.objectContaining({
            questions: [
              expect.objectContaining({
                text: `Your instructions for ${task.id}:\n- Question: ${resumeQuestion}\n  Answer: ${displayText}\n\n${nextQuestion}`,
              }),
            ],
          }),
        );
      },
    );

    it.each(['task', 'round', 'question', 'action'] as const)(
      'keeps an ordinary reviewer question when the consult does not match its %s',
      async (mismatch) => {
        const ref = setupProject();
        const state = savedQuestion({
          scope: 'final',
          choices,
          default: permission,
          format: 'HEAD',
          mismatch,
        });
        saveState(ref, state);
        const { bus, events } = makeBusRecorder();
        const callbacks = makeCallbacks({
          onPlannerReply: async () => plainUserMessage(refusal),
        }).callbacks;
        const result = await followPendingReview({
          wctx: makeWctx({ ...ref, bus, callbacks }),
          state,
          callbacks,
          setTrackedState: () => {},
          candidate: undefined,
        });
        if (result === undefined) throw new Error('The review did not continue');
        expect(result.next).toBe('review');
        expect(events.find((event) => event.type === 'planner_questions_asked')).toMatchObject({
          questions: [{ id: 'review-ask', text: resumeQuestion, type: 'input' }],
        });
        expect(briefCorrections(result.state, taskId('T001'))).toEqual([]);
      },
    );

    it('asks the plan seat when the planner also holds the review seat', async () => {
      const { planner, prompts } = consultPlanner([rewrite]);
      const result = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { config: makeNoValidationConfig(), planner },
      );
      expect(prompts).toHaveLength(1);
      expect(result.events.filter((event) => event.type === 'consult_answered')).toMatchObject([
        { reason: 'no-progress' },
      ]);
      expect(result.state.tasks.filter((task) => task.fix?.cycle === 2)).toHaveLength(1);
    });

    /** The planner's rewrite of plan brief T001, which a stuck review asks on before any fix cycle. */
    const rewritePlanBrief = (suggestedFiles: string[]): ConsultAnswer => ({
      answer: {
        diagnosis,
        action: 'rewrite-task',
        task: makeTaskSpec({
          id: 'T001',
          title: 'Verify the greeting',
          suggestedFiles,
          checks: [],
          criteria: [],
        }),
      },
    });

    /** A failed final review with no blocker: criterion C1 has no check that verified it. */
    function unverifiedReview(state: WorkflowState): WorkflowState {
      return transition(state, {
        type: 'RECORD_REVIEW',
        review: {
          scope: 'final',
          cycle: fixCyclesOf(state).used,
          at: new Date().toISOString(),
          outcome: 'fail',
          verification: [],
          verdict: {
            tasks: [],
            criteria: [{ id: 'C1', status: 'unverified', evidence: '' }],
            findings: [],
          },
        },
      });
    }

    it('asks the planner on a failed review with no blocker, and halts on its cannot', async () => {
      const { planner, prompts } = consultPlanner([cannotFix]);
      const state = unverifiedReview(runState('final-review'));
      const result = await follow(triaged(state, fixWorkNone), fixWorkNone, { planner });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('Criteria no check verified: C1');
      expect(result).toMatchObject({ next: 'stop' });
      expect(result.state.pendingRecovery).toMatchObject({
        reason: 'review-failed',
        message: 'Final review failed with 1 unverified criterion',
        details: ['Planner said: The plan keeps the old error type', 'Unverified criteria: C1'],
      });
    });

    it('runs the fix brief the planner writes for a failed review with no blocker', async () => {
      const { planner } = consultPlanner([rewritePlanBrief(['src/hello.ts'])]);
      const state = unverifiedReview(runState('final-review'));
      const result = await follow(triaged(state, fixWorkNone), fixWorkNone, { planner });
      expect(result).toMatchObject({ next: 'fix' });
      const next = result.state.tasks.filter((task) => task.fix?.cycle === 1);
      expect(next.map((task) => task.title)).toEqual(['Verify the greeting']);
      expect(next[0]?.fix?.findings).toEqual([]);
    });

    it("refuses a rewrite of the user's own file when the stuck review asks on a plan brief", async () => {
      const ref = setupProject();
      mkdirSync(join(ref.projectDir, 'src'), { recursive: true });
      writeFileSync(join(ref.projectDir, 'src/user.ts'), 'export const user = true;\n');
      const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
      const state: WorkflowState = {
        ...runState('final-review'),
        changedFilesBaseline: { ...RUN_BASELINE, runStartChangedFiles: ['src/user.ts'] },
        workspace: {
          kind: 'worktree',
          path: '/tmp/x',
          base: { snapshotId: base.manifest.id, head: null },
        },
      };
      const { planner, prompts } = consultPlanner([
        rewritePlanBrief(['src/user.ts']),
        rewritePlanBrief(['src/hello.ts']),
      ]);
      const result = await follow(
        triaged(reviewed(state, 'fail'), fixWorkNone),
        fixWorkNone,
        { planner },
        ref,
      );
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain(
        'targets src/user.ts: it was already changed when this run started',
      );
      expect(result).toMatchObject({ next: 'fix' });
    });

    it('does not ask the planner after a cycle that moved the blockers', async () => {
      const { planner, prompts } = consultPlanner([]);
      const F2 = { ...F1, id: 'F2', text: 'Keep the stack trace' };
      const result = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail', undefined, F2), fixTask('T901', 'F2')),
        fixTask('T901', 'F2'),
        { planner },
      );
      expect(prompts).toHaveLength(0);
      expect(result).toMatchObject({ next: 'fix' });
      expect(result.state.tasks.filter((task) => task.fix?.cycle === 2)).toHaveLength(1);
    });

    it('keeps the planner marker through a stop and asks the planner on continue', async () => {
      const controller = new AbortController();
      const stopping = makePlanner({
        typedCall: (ctx: TypedCallContext) => ({
          seat: ctx.seat,
          typedOutput: 'fallback',
          canResume: false,
          invoke: async () => {
            controller.abort();
            throw new Error('The call was stopped.');
          },
        }),
      });
      const stopped = await follow(
        triaged(reviewed(await firstCycleRan(), 'fail'), fixTask('T901', 'F1')),
        fixTask('T901', 'F1'),
        { planner: stopping, signal: controller.signal },
      );
      expect(stopped).toMatchObject({ next: 'stop' });
      const saved = loadState(stopped.ref);
      if (saved === null) throw new Error('expected a saved state');
      expect(saved.pendingTriage?.plannerConsult).toBe(true);
      expect(saved.pendingRecovery).toBeUndefined();

      const { planner, prompts } = consultPlanner([rewrite]);
      const callbacks = makeCallbacks().callbacks;
      const resumed = await followPendingReview({
        wctx: makeWctx({ ...stopped.ref, planner, callbacks }),
        state: saved,
        setTrackedState: vi.fn(),
        callbacks,
        candidate: undefined,
      });
      expect(prompts).toHaveLength(1);
      expect(resumed).toMatchObject({ next: 'fix' });
      expect(resumed?.state.tasks.filter((task) => task.fix?.cycle === 2)).toHaveLength(1);
    });
  });
});

function pendingReview(): WorkflowState {
  return makeImplState([makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002' })], {
    changedFilesBaseline: { ...RUN_BASELINE },
    review: {
      scope: 'task',
      afterTaskId: taskId('T001'),
      cycle: 2,
      at: '2026-10-04T00:00:00Z',
      outcome: 'fail',
      verification: [],
      verdict: {
        tasks: [{ id: makeTask().id, plan: 'met', note: '' }],
        criteria: [],
        findings: [
          {
            id: 'F1',
            kind: 'defect',
            severity: 'blocking',
            taskId: 'T001',
            file: null,
            line: null,
            text: 'Preserve the error',
            acceptance: null,
            checkIds: null,
            criterionId: null,
          },
        ],
      },
    },
    fixCycles: { used: 2, notes: [] },
  });
}

function capState(): WorkflowState {
  return makeImplState([makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002' })], {
    changedFilesBaseline: { ...RUN_BASELINE },
    review: {
      scope: 'task',
      cycle: 0,
      at: '2026-10-04T00:00:00Z',
      outcome: 'pass',
      verification: [],
      verdict: { tasks: [], criteria: [], findings: [] },
    },
  });
}

/** A review seat whose one call is refused as larger than the tool accepts. */
function inputCapReviewer(): Planner {
  return makePlanner({
    typedCall: (ctx) => ({
      seat: ctx.seat,
      typedOutput: 'strict-native',
      canResume: false,
      invoke: async () =>
        makeRunnerCallResult({
          status: 'failed',
          text: '',
          error: { code: 'input-too-large', message: CODEX_INPUT_TOO_LARGE },
        }),
    }),
  });
}

function scheduledReviewState(): WorkflowState {
  return makeImplState([makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002' })], {
    changedFilesBaseline: { ...RUN_BASELINE },
    pendingScheduledReview: { afterTaskId: taskId('T001') },
  });
}

function firstFailsThenPassesReviewer(): Planner {
  let calls = 0;
  return makePlanner({
    typedCall: (ctx) => ({
      seat: ctx.seat,
      typedOutput: 'strict-native',
      canResume: false,
      invoke: async ({ prompt }) =>
        ++calls === 1
          ? makeRunnerCallResult({
              status: 'failed',
              text: '',
              error: {
                code: 'review-unavailable',
                message: 'The review seat returned no verdict.',
              },
            })
          : makeRunnerCallResult({
              status: 'completed',
              text: JSON.stringify(passingReviewVerdict(prompt)),
            }),
    }),
  });
}

describe('runScheduledReview saved recovery', () => {
  it('halts a REVIEW model refusal on a route with a credential as a model to change, not a failed call', async () => {
    const ref = setupProject();
    const route = 'ollama-cloud/glm-5';
    const words = `provider.no-route: Model unavailable: ${route}`;
    const config = makeNoValidationConfig({
      reviewer: { kind: 'cli', tool: 'opencode', model: route },
    });
    writeConfig(ref.projectDir, config);
    await rememberDetectedTools(ref.projectDir, cliDetectionsFor('ready', ['opencode']));
    evidence.detectRunnerEvidence.mockResolvedValue({
      providerAuth: {
        kind: 'read',
        facts: [{ id: 'ollama-cloud', provider: 'Ollama Cloud', source: 'stored' }],
      },
      catalog: { kind: 'success', value: [] },
    });
    const state: WorkflowState = { ...capState(), phase: 'final-review' };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const diagnosis = diagnosePlannerCallFailure({
      err: error('runner-call-failed', 'Planner review call failed', {
        status: 'failed',
        error: { code: 'missing-model', message: words },
      }),
      label: 'Review failed',
      runner: readActiveRunner({ config, role: 'reviewer' }),
      seat: 'review',
    });
    const halted = await haltVerdictlessReview({
      wctx: makeWctx({ ...ref, config, bus }),
      state,
      review: {
        state,
        verdict: null,
        fixWork: null,
        reviewText: '',
        reviewStatus: 'failed',
        failure: { kind: 'seat-blocked', diagnosis },
      },
      setTrackedState: vi.fn(),
    });

    const message = `Model ${route} is not listed by OpenCode CLI; pick a listed model`;
    expect(evidence.detectRunnerEvidence).toHaveBeenCalledTimes(1);
    expect(halted?.pendingRecovery).toMatchObject({
      seat: 'review',
      reason: 'planner-call-failed',
      message,
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'review', candidates: [{ tool: 'opencode' }] },
    });
    expect(events.flatMap((event) => (event.type === 'error' ? [event.message] : []))).toEqual([
      message,
    ]);
  });

  it('offers an inherited REVIEW swap and records its own seat without changing PLAN', async () => {
    const ref = setupProject();
    const config = makeNoValidationConfig({
      planner: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', effort: 'high' },
    });
    const fallback = { tool: 'claude-code', model: 'sonnet' };
    writeConfig(ref.projectDir, {
      ...config,
      planner: { ...config.planner, fallback },
    });
    const plannerOfRecord = loadConfig(ref.projectDir).config.planner;
    await rememberDetectedTools(
      ref.projectDir,
      cliDetectionsFor('ready', ['codex', 'claude-code']),
    );
    const state: WorkflowState = { ...capState(), phase: 'final-review' };
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const review: FinalReviewResult = {
      state,
      verdict: null,
      fixWork: null,
      reviewText: '',
      reviewStatus: 'failed',
      failure: {
        kind: 'seat-blocked',
        diagnosis: diagnosePlannerCallFailure({
          err: new Error('Please sign in again'),
          label: 'Review failed',
          runner: config.planner,
          seat: 'review',
        }),
      },
    };
    const halted = await haltVerdictlessReview({
      wctx: makeWctx({ ...ref, config, bus }),
      state,
      review,
      setTrackedState: vi.fn(),
    });
    expect(halted?.pendingRecovery?.switchSeat).toMatchObject({
      seat: 'review',
      auto: { candidate: fallback },
    });
    expect(halted?.pendingRecovery?.details).toContain(
      'REVIEW = PLAN. Switching here gives REVIEW its own seat.',
    );
    if (halted === undefined) throw new Error('expected a REVIEW halt');
    const moved = await switchSeatAndPrepareResume({
      ...ref,
      state: halted,
      config,
      candidate: fallback,
      bus,
      policy: {
        purpose: 'resume',
        interaction: 'headless',
        allowRepoRunners: false,
        allowHooks: false,
        unverifiedAuth: 'denied',
      },
      signal: new AbortController().signal,
      prepare: async (input) => ({
        kind: 'prepared',
        execution: makePreparedExecution({
          ...ref,
          feature: state.feature,
          config: input.effectiveConfig ?? config,
          resumeState: halted,
        }),
      }),
    });
    expect(moved.kind).toBe('switched');
    if (moved.kind !== 'switched') throw new Error('expected a REVIEW switch');
    expect(moved.config.planner).toEqual(config.planner);
    const expectedReviewer = {
      kind: 'cli',
      ...fallback,
      fallback: { tool: 'codex', model: 'gpt-5-codex', effort: 'high' },
    };
    expect(moved.config.reviewer).toEqual(expectedReviewer);
    const recorded = loadConfig(ref.projectDir).config;
    expect(recorded.planner).toEqual(plannerOfRecord);
    expect(recorded.reviewer).toEqual(expectedReviewer);
    expect(moved.state.seatSwitches).toEqual([
      expect.objectContaining({ seat: 'review', auto: true }),
    ]);
  });

  it('waits for the saved review question before another review call', async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...scheduledReviewState(),
      review: pendingReview().review,
      fixCycles: pendingReview().fixCycles,
      pendingTriage: {
        inputs: [],
        question: { question: 'Change the API?', whyOnlyUserCanAnswer: 'The API is public.' },
      },
    };
    saveState(ref, state);
    let asked = false;
    const callbacks = makeCallbacks({
      onPlannerReply: vi.fn(async (reply) => {
        expect(reply.text).toBe('Change the API?');
        asked = true;
        return plainUserMessage('Keep the API');
      }),
    }).callbacks;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => {
          expect(asked).toBe(true);
          expect(prompt).toContain('Keep the API');
          return {
            ...passingReviewVerdict(prompt),
            rejected: [{ findingId: 'A1', reason: 'The answer keeps the approved API' }],
          };
        },
      ),
    });
    const result = await runScheduledReview({
      wctx: makeWctx({
        ...ref,
        callbacks,
        planner,
        config: makeNoValidationConfig({ validation: { endChecks: true } }),
      }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
    });
    expect(result.status).toBe('continue');
    expect(callbacks.onPlannerReply).toHaveBeenCalledOnce();
    expect(result.state.pendingTriage).toBeUndefined();
  });

  it('passes a task review whose reviewer sets aside the only red input', async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...scheduledReviewState(),
      review: pendingReview().review,
      fixCycles: pendingReview().fixCycles,
      pendingTriage: {
        inputs: [
          {
            id: 'V1.1',
            kind: 'defect',
            source: 'check',
            file: 'src/a.test.ts',
            text: 'Reviewer check V1 (npm test) failed with new failures.',
          },
        ],
      },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => ({
          ...passingReviewVerdict(prompt),
          rejected: [{ findingId: 'V1.1', reason: 'Transient timeout, passes in 50 s' }],
        }),
      ),
    });
    const result = await runScheduledReview({
      wctx: makeWctx({
        ...ref,
        bus,
        callbacks,
        planner,
        config: makeNoValidationConfig({ validation: { endChecks: true } }),
      }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
    });
    expect(result.status).toBe('continue');
    expect(result.state.pendingTriage).toBeUndefined();
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(events.filter((event) => event.type === 'review_completed')).toMatchObject([
      { verdict: 'pass', setAside: [{ id: 'V1.1', reason: 'Transient timeout, passes in 50 s' }] },
    ]);
  });

  it('re-reviews with the user answer to the review question', async () => {
    const ref = setupProject();
    const state = scheduledReviewState();
    saveState(ref, state);
    const callbacks = makeCallbacks({
      onPlannerReply: vi.fn(async () => plainUserMessage('Keep the API')),
    }).callbacks;
    const reviewPrompts: string[] = [];
    const { bus, events } = makeBusRecorder();
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt, call) => {
          reviewPrompts.push(prompt);
          return call === 1
            ? {
                ...passingReviewVerdict(prompt),
                ask: { question: 'Change the API?', whyOnlyUserCanAnswer: 'The API is public.' },
              }
            : {
                ...passingReviewVerdict(prompt),
                rejected: [{ findingId: 'A1', reason: 'The answer keeps the approved API' }],
              };
        },
      ),
    });
    const result = await runScheduledReview({
      wctx: makeWctx({
        ...ref,
        bus,
        callbacks,
        planner,
        config: makeNoValidationConfig({ validation: { endChecks: true } }),
      }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
    });
    expect(result.status).toBe('continue');
    expect(reviewPrompts).toHaveLength(2);
    expect(reviewPrompts[1]).toContain('Keep the API');
    expect(callbacks.onPlannerReply).toHaveBeenCalledOnce();
    expect(result.state.pendingTriage).toBeUndefined();
    expect(result.state.pendingScheduledReview).toBeUndefined();
    expect(
      events.filter((event) => event.type === 'review_completed' && event.setAside !== undefined),
    ).toEqual([]);
    expect(events.filter((event) => event.type === 'review_step')).toEqual([
      expect.objectContaining({ step: 'verdict' }),
      expect.objectContaining({ step: 'verdict' }),
    ]);
  });

  it('starts a scheduled fix cycle at fix cycle 2 with no cap', async () => {
    const ref = setupProject();
    const state = pendingReview();
    saveState(ref, state);
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => failedReviewVerdict(prompt, 'Preserve the error', { taskId: 'T001' }),
      ),
    });
    const callbacks = makeCallbacks().callbacks;
    const result = await runScheduledReview({
      wctx: makeWctx({ ...ref, config: makeNoValidationConfig(), callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      afterTaskId: taskId('T001'),
    });
    expect(result.status).toBe('continue');
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.fixCycles?.used).toBe(3);
    expect(result.state.tasks.map((task) => task.id)).toEqual(['T001', 'T003', 'T002']);
    expect(result.state.triage?.at(-1)).toMatchObject({ cycle: 3, blocking: ['finding:F1'] });
  });

  it('judges a review of another task by its own answer, not by the fix cycle before it', async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...pendingReview(),
      fixCycles: { used: 2, notes: [], open: { cycle: 2, lastFixTaskId: taskId('T003') } },
      triage: [
        {
          cycle: 2,
          at: '2026-10-03T00:00:00Z',
          inputIds: ['F1'],
          result: {
            fixTasks: [{ ...makeTaskSpec({ id: 'T003' }), findingIds: ['F1'] }],
            rejected: [],
            ask: null,
          },
          blocking: ['finding:F1'],
          scope: 'task',
        },
      ],
    };
    saveState(ref, state);
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => failedReviewVerdict(prompt, 'A new problem', { taskId: 'T001' }),
      ),
    });
    const callbacks = makeCallbacks().callbacks;
    const result = await runScheduledReview({
      wctx: makeWctx({ ...ref, config: makeNoValidationConfig(), callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      afterTaskId: taskId('T001'),
    });
    expect(result.status).toBe('continue');
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.fixCycles?.used).toBe(3);
  });

  it('halts a scheduled review whose fix cycle left the same blockers and resumes triage with pending tasks intact', async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...pendingReview(),
      fixCycles: { used: 2, notes: [], open: { cycle: 2, lastFixTaskId: taskId('T001') } },
      triage: [
        {
          cycle: 2,
          at: '2026-10-03T00:00:00Z',
          inputIds: ['F1'],
          result: {
            fixTasks: [{ ...makeTaskSpec({ id: 'T900' }), findingIds: ['F1'] }],
            rejected: [],
            ask: null,
          },
          blocking: ['finding:F1'],
          scope: 'task',
        },
      ],
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const triagePrompts: string[] = [];
    const callbacks = makeCallbacks().callbacks;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt, call) => {
          if (call === 1)
            return failedReviewVerdict(prompt, 'Preserve the error', { taskId: 'T001' });
          triagePrompts.push(prompt);
          return {
            ...passingReviewVerdict(prompt),
            rejected: [{ findingId: 'U3', reason: 'The correction guides continuation' }],
          };
        },
        () => cannotFix,
      ),
    });
    const wctx = makeWctx({ ...ref, config: makeNoValidationConfig(), bus, callbacks, planner });
    const args = {
      wctx,
      state,
      callbacks,
      setTrackedState: vi.fn(),
      afterTaskId: taskId('T001'),
    };
    const halted = await runScheduledReview(args);
    expect(halted.status).toBe('stopped');
    expect(halted.state.phase).toBe('implementing');
    expect(halted.state.reviewStatus).toBeUndefined();
    expect(halted.state.tasks).toEqual(state.tasks);
    expect(halted.state.review?.scope).toBe('task');
    expect(halted.state.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
    expect(halted.state.pendingTriage).toEqual({ inputs: [], reviewAfterTaskId: 'T001' });
    expect(halted.state.pendingRecovery?.facts).toMatchObject({
      blocking: 1,
      noProgress: 'F1',
      fixCycle: 2,
      cannot: 'The plan keeps the old error type',
    });
    expect(halted.state.pendingRecovery?.availableActions).not.toContain('accept-as-is');
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
    expect(triagePrompts).toEqual([]);
    const corrected = await applyRecoveryAction({
      ...ref,
      state: halted.state,
      action: 'revise',
      comment: plainUserMessage('Keep the reviewed correction'),
      bus,
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) throw new Error(corrected.message);
    const continued = await runScheduledReview({ ...args, state: corrected.state });
    expect(continued.status).toBe('continue');
    expect(continued.state.phase).toBe('implementing');
    expect(continued.state.tasks).toEqual(state.tasks);
    expect(continued.state.fixCycles?.used).toBe(2);
    expect(continued.state.pendingScheduledReview).toBeUndefined();
    expect(triagePrompts).toHaveLength(1);
    expect(triagePrompts[0]).toContain('Keep the reviewed correction');
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });

  it("continues a scheduled review on the planner's accept, with the blockers open", async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...pendingReview(),
      fixCycles: { used: 2, notes: [], open: { cycle: 2, lastFixTaskId: taskId('T001') } },
      triage: [
        {
          cycle: 2,
          at: '2026-10-03T00:00:00Z',
          inputIds: ['F1'],
          result: {
            fixTasks: [{ ...makeTaskSpec({ id: 'T900' }), findingIds: ['F1'] }],
            rejected: [],
            ask: null,
          },
          blocking: ['finding:F1'],
          scope: 'task',
        },
      ],
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const note = 'The error type stays for the next brief to replace';
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => failedReviewVerdict(prompt, 'Preserve the error', { taskId: 'T001' }),
        () => ({ answer: { diagnosis: 'The next brief replaces it', action: 'accept', note } }),
      ),
    });
    const result = await runScheduledReview({
      wctx: makeWctx({ ...ref, config: makeNoValidationConfig(), bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
      afterTaskId: taskId('T001'),
    });
    expect(result.status).toBe('continue');
    expect(result.state.phase).toBe('implementing');
    expect(result.state.pendingScheduledReview).toBeUndefined();
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.reviewStatus).toBeUndefined();
    expect(result.state.acceptedAsIs).toMatchObject({
      findings: ['Preserve the error'],
      note,
      by: 'planner',
    });
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });

  it('keeps a twice-invalid review answer on the reviewer seat', async () => {
    const ref = setupProject();
    const state = {
      ...pendingReview(),
      fixCycles: { used: 0, notes: [] },
      pendingScheduledReview: { afterTaskId: taskId('T001') },
      pendingTriage: { inputs: [], reviewAfterTaskId: taskId('T001') },
    };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        () => '{}',
      ),
    });
    const result = await runScheduledReview({
      wctx: makeWctx({ ...ref, config: makeNoValidationConfig(), bus, callbacks, planner }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
    });
    expect(result.status).toBe('stopped');
    expect(result.state.phase).toBe('implementing');
    expect(result.state.pendingTriage).toBeDefined();
    expect(result.state.pendingRecovery).toMatchObject({
      reason: 'seat-protocol-error',
      seat: 'review',
    });
    expect(result.state.pendingRecovery?.availableActions).toContain('retry-same-worker');
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });

  it('offers skip with a note when a task-cadence review hits the input cap', async () => {
    const ref = setupProject();
    const state = capState();
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const reviewer = inputCapReviewer();
    const wctx = makeWctx({
      ...ref,
      config: makeNoValidationConfig(),
      bus,
      callbacks,
      planner: reviewer,
      reviewer,
    });
    const halted = await runScheduledReview({
      wctx,
      state,
      callbacks,
      setTrackedState: vi.fn(),
      afterTaskId: taskId('T001'),
    });

    expect(halted.status).toBe('stopped');
    expect(halted.state.phase).toBe('implementing');
    expect(halted.state.pendingTriage).toBeDefined();
    expect(halted.state.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
    const issue = halted.state.pendingRecovery;
    expect(issue?.reason).toBe('review-input-too-large');
    expect(issue?.availableActions).toEqual(expect.arrayContaining(['accept-as-is', 'end-run']));
    expect(recoveryActionLabel('accept-as-is', { reason: 'review-input-too-large' })).toBe(
      'Skip review with a note',
    );

    const skipped = await applyRecoveryAction({
      ...ref,
      state: halted.state,
      action: 'accept-as-is',
      comment: plainUserMessage('Reviewed the diff by hand.'),
      bus,
    });
    expect(skipped).toMatchObject({ ok: true, status: 'continued' });
    if (!skipped.ok) throw new Error(skipped.message);
    expect(skipped.state.phase).toBe('implementing');
    expect(skipped.state.pendingTriage).toBeUndefined();
    expect(skipped.state.pendingScheduledReview).toBeUndefined();
    expect(skipped.state.pendingRecovery).toBeUndefined();
    expect(skipped.state.review?.scope).toBe('task');
    expect(skipped.state.acceptedAsIs?.note).toBe('Reviewed the diff by hand.');
    // Skipping one task's review never makes the whole run ready to apply or closes it.
    expect(
      deriveRunStatus({ reviewNone: false, state: skipped.state, liveness: 'not-alive' }).kind,
    ).toBe('open');
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });

  it('keeps the scheduled review pending after a verdictless halt and re-runs it on continue', async () => {
    const ref = setupProject();
    const state = scheduledReviewState();
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const reviewer = firstFailsThenPassesReviewer();
    const wctx = makeWctx({
      ...ref,
      config: makeNoValidationConfig(),
      bus,
      callbacks,
      planner: reviewer,
      reviewer,
    });
    const args = { wctx, state, callbacks, setTrackedState: vi.fn() };
    const halted = await runScheduledReview(args);

    expect(halted.status).toBe('stopped');
    expect(halted.state.phase).toBe('implementing');
    expect(halted.state.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
    expect(halted.state.pendingRecovery?.reason).toBe('review-failed');
    expect(halted.state.pendingRecovery?.availableActions).toContain('retry-same-worker');

    const corrected = await applyRecoveryAction({
      ...ref,
      state: halted.state,
      action: 'retry-same-worker',
      bus,
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) throw new Error(corrected.message);

    const resumed = await runScheduledReview({ ...args, state: corrected.state });
    expect(resumed.status).toBe('continue');
    expect(resumed.state.phase).toBe('implementing');
    expect(resumed.state.review?.scope).toBe('task');
    expect(resumed.state.review?.afterTaskId).toBe('T001');
    expect(resumed.state.pendingScheduledReview).toBeUndefined();
    expect(resumed.state.pendingTriage).toBeUndefined();
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });

  it.each(['worktree', 'checkout', 'no-workspace'] as const)(
    'offers accept as is when the final review hits the input cap in %s',
    async (kind) => {
      const ref = setupProject();
      const workspace = {
        kind: kind === 'checkout' ? ('checkout' as const) : ('worktree' as const),
        path: ref.projectDir,
        base: { snapshotId: 'base', head: null },
      };
      const state: WorkflowState = {
        ...makeImplState([makeTask({ id: 'T001', status: 'done' })]),
        phase: 'final-review',
        ...(kind !== 'no-workspace' && { workspace }),
      };
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      const wctx = makeWctx({ ...ref, config: makeNoValidationConfig(), bus });
      const review: FinalReviewResult = {
        state,
        verdict: null,
        fixWork: null,
        reviewText: '',
        reviewStatus: 'failed',
        failure: {
          kind: 'input-too-large',
          figures: { unit: 'characters', size: 1_106_026, limit: 1_048_576 },
          promptSize: { characters: 1_106_026 },
          changeFile: '.splitbrief/reviews/run-1.diff',
          workspaceDir: '/work',
        },
      };

      const halted = await haltVerdictlessReview({ wctx, state, setTrackedState: vi.fn(), review });

      expect(halted?.pendingRecovery?.reason).toBe('review-input-too-large');
      expect(halted?.pendingRecovery?.availableActions).toEqual(
        expect.arrayContaining(['accept-as-is', 'end-run']),
      );
      expect(halted?.pendingTriage).toBeUndefined();
      expect(halted?.pendingScheduledReview).toBeUndefined();
      if (halted === undefined) throw new Error('Review did not halt');
      const accepted = await applyRecoveryAction({
        ...ref,
        state: halted,
        action: 'accept-as-is',
        bus,
      });
      expect(accepted.ok).toBe(true);
      expect(accepted.state.reviewStatus).toBe('accepted');
      expect(
        deriveRunStatus({ reviewNone: false, state: accepted.state, liveness: 'not-alive' }).kind,
      ).toBe(kind === 'worktree' ? 'ready-to-apply' : 'closed');
    },
  );

  it('resumes a verdictless scheduled review instead of triaging an older task verdict', async () => {
    const ref = setupProject();
    const state = makeImplState(
      [makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002', status: 'done' })],
      {
        changedFilesBaseline: { ...RUN_BASELINE },
        review: {
          scope: 'task',
          afterTaskId: taskId('T001'),
          cycle: 0,
          at: '2026-10-04T00:00:00Z',
          outcome: 'pass',
          verification: [],
          verdict: { tasks: [], criteria: [], findings: [] },
        },
        pendingScheduledReview: { afterTaskId: taskId('T002') },
        pendingTriage: { inputs: [], reviewAfterTaskId: taskId('T002') },
      },
    );
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const callbacks = makeCallbacks().callbacks;
    const triagePrompts: string[] = [];
    let reviewCalls = 0;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks(state.tasks),
        (prompt) => {
          reviewCalls += 1;
          return passingReviewVerdict(prompt);
        },
      ),
    });
    const wctx = makeWctx({ ...ref, config: makeNoValidationConfig(), bus, callbacks, planner });
    const resumed = await runScheduledReview({ wctx, state, callbacks, setTrackedState: vi.fn() });

    expect(resumed.status).toBe('continue');
    expect(reviewCalls).toBe(1);
    expect(triagePrompts).toEqual([]);
    expect(resumed.state.review?.scope).toBe('task');
    expect(resumed.state.review?.afterTaskId).toBe('T002');
    expect(resumed.state.pendingTriage).toBeUndefined();
    expect(resumed.state.pendingScheduledReview).toBeUndefined();
    expect(events.filter((event) => event.type === 'workflow_complete')).toEqual([]);
  });
});

describe('scheduled review steering', () => {
  it.each([false, true])(
    'forwards the run port to each scheduled verdict with separateReviewer=%s',
    async (separateReviewer) => {
      const ref = setupProject();
      const done = makeTask({ id: 'T001', status: 'done' });
      const state = makeImplState([done, makeTask({ id: 'T002' })], {
        currentTaskIndex: 1,
        changedFilesBaseline: { head: null, fingerprints: {}, runStartChangedFiles: [] },
      });
      saveState(ref, state);
      writeEvidenceLedger(
        ref,
        createEvidenceLedger({
          sessionId: ref.sessionId,
          feature: state.feature,
          tasks: state.tasks,
        }),
      );
      const steering = createSteeringPort();
      const calls: Array<{ context: TypedCallContext; schemaName: string | undefined }> = [];
      const typedCall = typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => ({
          ...passingReviewVerdict(prompt),
          ...(call === 1
            ? { ask: { question: 'Keep the API?', whyOnlyUserCanAnswer: 'The API is public.' } }
            : { rejected: [{ findingId: 'A1', reason: 'Keep the approved API.' }] }),
        }),
      );
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          const call = typedCall(ctx);
          return {
            ...call,
            invoke: (input) => {
              calls.push({ context: ctx, schemaName: input.schema?.name });
              return call.invoke(input);
            },
          };
        },
      });
      const callbacks = makeCallbacks({
        onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('Keep the API')),
      }).callbacks;
      const wctx = makeWctx({
        ...ref,
        steering,
        callbacks,
        planner: separateReviewer ? makePlanner() : reviewer,
        reviewer,
        config: makeNoValidationConfig({
          workflow: { review: 'task' },
          validation: { endChecks: true },
          ...(separateReviewer && { reviewer: { kind: 'cli', tool: 'claude-code' } }),
        }),
      });

      const result = await runScheduledReview({
        wctx,
        state,
        callbacks,
        afterTaskId: done.id,
        setTrackedState: vi.fn(),
      });

      expect(result.status).toBe('continue');
      expect(result.state.pendingScheduledReview).toBeUndefined();
      expect(callbacks.onPlannerReply).toHaveBeenCalledOnce();
      const verdicts = calls.filter((call) => call.schemaName === 'review_answer');
      expect(verdicts).toHaveLength(2);
      expect(calls).toHaveLength(2);
      for (const call of verdicts) expect(call.context.callbacks.steering).toBe(steering);
    },
  );
});

describe('scheduled review seat change', () => {
  /**
   * The task review of T001, the brief that ended, on the run screen. `seatWaits` says if a saved
   * seat waits after the given count of verdict calls.
   */
  async function reviewAfterBrief(
    seatWaits: (verdictCalls: number) => boolean,
    verdict: (prompt: string, call: number) => ReviewVerdict,
  ) {
    const ref = setupProject();
    const done = makeTask({ id: 'T001', status: 'done' });
    const state = makeImplState([done, makeTask({ id: 'T002' })], {
      currentTaskIndex: 1,
      changedFilesBaseline: { ...RUN_BASELINE },
    });
    saveState(ref, state);
    writeEvidenceLedger(
      ref,
      createEvidenceLedger({
        sessionId: ref.sessionId,
        feature: state.feature,
        tasks: state.tasks,
      }),
    );
    let verdictCalls = 0;
    const screen = seatChangeScreen(() => seatWaits(verdictCalls));
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          verdictCalls = call;
          return verdict(prompt, call);
        },
      ),
    });
    const callbacks = makeCallbacks({
      onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('Keep the API')),
      onContinuationNeeded: screen.onContinuationNeeded,
    }).callbacks;
    const { bus, events } = makeBusRecorder();
    const wctx = makeWctx({
      ...ref,
      bus,
      callbacks,
      planner: reviewer,
      reviewer,
      sinks: screen.sinks,
      signal: screen.signal,
      config: makeNoValidationConfig({
        workflow: { review: 'task' },
        validation: { endChecks: true },
      }),
    });

    const result = await runScheduledReview({
      wctx,
      state,
      callbacks,
      afterTaskId: done.id,
      setTrackedState: vi.fn(),
    });

    const parks = events.filter((event) => event.type === 'turn_interrupted');
    return { result, verdictCalls, parks };
  }

  it('parks for a seat change before a task review runs again after an answer', async () => {
    // The seat is saved while the first verdict call runs, and that call asks a question.
    const { result, verdictCalls, parks } = await reviewAfterBrief(
      (calls) => calls > 0,
      (prompt, call) => ({
        ...passingReviewVerdict(prompt),
        ...(call === 1
          ? { ask: { question: 'Keep the API?', whyOnlyUserCanAnswer: 'The API is public.' } }
          : { rejected: [{ findingId: 'A1', reason: 'Keep the approved API.' }] }),
      }),
    );

    expect(verdictCalls).toBe(1);
    expect(result.status).toBe('stopped');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({ at: 'boundary', cause: 'seat-change' });
  });

  it('parks for a seat change before the task review of the brief that ended', async () => {
    // The seat was saved while the brief ran.
    const { result, verdictCalls, parks } = await reviewAfterBrief(
      () => true,
      (prompt) => passingReviewVerdict(prompt),
    );

    expect(verdictCalls).toBe(0);
    expect(result.status).toBe('stopped');
    expect(result.state.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({ at: 'boundary', cause: 'seat-change' });
  });

  it('parks for a seat change before a task review runs again after the answer to a question that a resumed run asks again', async () => {
    const ref = setupProject();
    const state: WorkflowState = {
      ...scheduledReviewState(),
      review: pendingReview().review,
      fixCycles: pendingReview().fixCycles,
      pendingTriage: {
        inputs: [],
        question: { question: 'Keep the API?', whyOnlyUserCanAnswer: 'The API is public.' },
      },
    };
    saveState(ref, state);
    let seatSaved = false;
    let verdictCalls = 0;
    const screen = seatChangeScreen(() => seatSaved);
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          verdictCalls = call;
          return {
            ...passingReviewVerdict(prompt),
            rejected: [{ findingId: 'A1', reason: 'Keep the approved API.' }],
          };
        },
      ),
    });
    const callbacks = makeCallbacks({
      // The seat is saved while the question waits, and then the user answers.
      onPlannerReply: vi.fn(async () => {
        seatSaved = true;
        return plainUserMessage('Keep the API');
      }),
      onContinuationNeeded: screen.onContinuationNeeded,
    }).callbacks;
    const { bus, events } = makeBusRecorder();

    const result = await runScheduledReview({
      wctx: makeWctx({
        ...ref,
        bus,
        callbacks,
        planner: reviewer,
        reviewer,
        sinks: screen.sinks,
        signal: screen.signal,
        config: makeNoValidationConfig({
          workflow: { review: 'task' },
          validation: { endChecks: true },
        }),
      }),
      state,
      callbacks,
      setTrackedState: vi.fn(),
    });

    expect(callbacks.onPlannerReply).toHaveBeenCalledOnce();
    expect(verdictCalls).toBe(0);
    expect(result.status).toBe('stopped');
    const parks = events.filter((event) => event.type === 'turn_interrupted');
    expect(parks).toHaveLength(1);
    expect(parks[0]).toMatchObject({ at: 'boundary', cause: 'seat-change' });
    expect(result.state.pendingScheduledReview).toEqual({ afterTaskId: 'T001' });
  });
});
