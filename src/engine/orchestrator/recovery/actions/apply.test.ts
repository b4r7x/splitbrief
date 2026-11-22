import { plainUserMessage, type UserMessageInput } from '../../../../core/types/user-input.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { configPath } from '../../../../core/config/load/document.js';
import { writeConfig } from '../../../../core/config/load/io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import {
  readEvidenceLedger,
  writeEvidenceLedger,
} from '../../../../core/evidence/ledger-storage.js';
import { createEvidenceLedger } from '../../../../core/evidence/ledger-state.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  ensureSessionDir,
  readSpecFile,
  writeSpecFile,
} from '../../../../core/sessions/spec-files.js';
import type { RecoveryIssue } from '../../../../core/schemas/recovery/schemas.js';
import type { Task } from '../../../../core/schemas/task.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import type { ReviewRecord } from '../../../../core/schemas/workflow/review-record.js';
import { loadState, saveState } from '../../../../core/state/persistence.js';
import { writeSeatIdentities } from '../../../../core/state/seats/record.js';
import { seatWaitToolWord } from '../../../../core/sessions/seat-wait-line.js';
import type { CrewSeatId } from '../../../../core/crew/identity.js';
import type { SeatIds } from '../../../../core/crew/seat-ids.js';
import { commitSeatSwitch } from '../seat/switch/commit.js';
import { planSwitchSeatRecoveryAction } from '../seat/switch/plan.js';
import { applyRecoveryAction } from './apply.js';
import { resumeSeatWait } from '../../escalation/seat/wait.js';
import { buildReviewFailedRecoveryIssue } from '../builders/review-failed.js';
import { buildRunnerInputTooLargeRecoveryIssue } from '../builders/runner-defect.js';
import { buildSeatDownIssue } from '../builders/seat-down.js';
import { buildReviewInputTooLargeRecoveryIssue } from '../builders/review-input.js';
import { inputTooLargeRefusal } from '../../../runners/input-limit.js';
import { EngineEventSchema } from '../../../events/schema.js';
import { createJsonlSink } from '../../../events/sinks/jsonl.js';
import {
  attachedMessage,
  expectCompactMessage,
  expectResumedMessage,
} from '#testing/helpers/user-message.js';
import { transitionAndSave } from '../../state-ops/transition.js';
import { formatDrainedMessages } from '../../queue/prompt.js';

const createdAt = '2026-04-28T12:00:00.000Z';

describe('typed review overrides', () => {
  it('records effective typed blockers and unresolved criteria instead of edited markdown', async () => {
    const ref = setupSession('typed-override');
    const issue = buildReviewFailedRecoveryIssue({
      blocking: 1,
      phase: 'complete',
      createdAt,
      acceptAsIs: true,
    });
    const state: WorkflowState = {
      ...makeImplState([]),
      phase: 'complete',
      reviewStatus: 'failed',
      pendingRecovery: issue,
      review: {
        cycle: 0,
        at: createdAt,
        outcome: 'fail',
        verification: [],
        verdict: {
          tasks: [],
          criteria: [{ id: 'C1', status: 'unverified', evidence: 'Render pending' }],
          findings: [
            {
              id: 'F1',
              kind: 'unverified',
              severity: 'blocking',
              taskId: null,
              file: null,
              line: null,
              text: 'Need proof',
              acceptance: null,
              checkIds: ['K1'],
              criterionId: null,
            },
          ],
        },
      },
    };
    saveState(ref, state);
    writeSpecFile(
      ref,
      'review.md',
      '### Verdict\n\nfail\n\n### Findings\n\n**Critical**\n\n- STALE markdown blocker',
    );
    const result = await applyRecoveryAction({
      ...ref,
      state,
      action: 'accept-as-is',
      comment: plainUserMessage('  Proof is in the PR.  '),
      bus: makeBusRecorder().bus,
    });
    expect(result.ok).toBe(true);
    expect(result.state.acceptedAsIs?.findings).toEqual([
      'Need proof',
      'Criterion C1: unverified — Render pending',
    ]);
    expect(result.state.acceptedAsIs?.note).toBe('Proof is in the PR.');
  });

  it('leaves out a red Apply re-check the reviewer set aside', async () => {
    const ref = setupSession('set-aside-override');
    const issue = buildReviewFailedRecoveryIssue({
      blocking: 1,
      phase: 'complete',
      createdAt,
      acceptAsIs: true,
    });
    const state: WorkflowState = {
      ...makeImplState([]),
      phase: 'complete',
      reviewStatus: 'failed',
      pendingRecovery: issue,
      applyReview: { merged: [], failures: ['T001 check K1 failed: e2e timed out after 60 s'] },
      review: {
        cycle: 0,
        at: createdAt,
        outcome: 'fail',
        verification: [],
        redInputs: [],
        verdict: {
          tasks: [],
          criteria: [],
          findings: [
            {
              id: 'F1',
              kind: 'defect',
              severity: 'blocking',
              taskId: null,
              file: null,
              line: null,
              text: 'The greeting drops an empty name',
              acceptance: null,
              checkIds: null,
              criterionId: null,
            },
          ],
        },
      },
    };
    saveState(ref, state);
    const result = await applyRecoveryAction({
      ...ref,
      state,
      action: 'accept-as-is',
      bus: makeBusRecorder().bus,
    });
    expect(result.state.acceptedAsIs?.findings).toEqual(['The greeting drops an empty name']);
  });
});

describe('Accept as is while a red check blocks', () => {
  const reviewAt = '2026-11-13T10:00:00.000Z';
  const frontmatter =
    '---\ngenerated_by: splitbrief v0.1.0\nplanner: Claude Code CLI · auto\ncreated_at: 2026-11-13T10:00:01.000Z\n---\n';
  const staleReview = `${frontmatter}### Verdict\n\nfail\n`;
  const finding = (id: string, text: string): ReviewRecord['verdict']['findings'][number] => ({
    id,
    kind: 'defect',
    severity: 'blocking',
    taskId: null,
    file: null,
    line: null,
    text,
    acceptance: null,
    checkIds: null,
    criterionId: null,
  });
  /**
   * The review of a red halt: V1 is red in two files and K004 is red, the reviewer set V2.1 aside,
   * and its finding under the id V1.1 says more than that input.
   */
  const review: ReviewRecord = {
    cycle: 0,
    at: reviewAt,
    outcome: 'fail',
    verification: [],
    redInputs: [
      { id: 'V1.2', text: 'npm test failed in src/bye.test.ts' },
      { id: 'P1', text: 'Last changed by T001.\nRequired check K004 failed in src/a.ts' },
    ],
    verdict: {
      tasks: [{ id: makeTask().id, plan: 'met', note: '' }],
      criteria: [],
      findings: [
        finding('V1.1', 'The hello test fails because the greeting drops an empty name'),
        finding('F1', 'The greeting drops an empty name'),
      ],
    },
  };
  const redHalt = (workspace: WorkflowState['workspace']): WorkflowState => ({
    ...makeImplState([makeTask({ title: 'Add the hello export', status: 'done' })]),
    ...(workspace !== undefined && { workspace }),
    review,
    pendingTriage: {
      inputs: [
        {
          id: 'V1.1',
          kind: 'defect',
          source: 'check',
          text: 'npm test failed in src/hello.test.ts',
          file: 'src/hello.test.ts',
          checkIds: ['V1'],
          command: 'npm test',
          output: 'RUN v4\nError: 2 specs failed\n',
        },
        {
          id: 'V1.2',
          kind: 'defect',
          source: 'check',
          text: 'npm test failed in src/bye.test.ts',
          file: 'src/bye.test.ts',
          checkIds: ['V1'],
          command: 'npm test',
          output: 'RUN v4\nError: 2 specs failed\n',
        },
        {
          id: 'P1',
          kind: 'defect',
          source: 'check',
          text: 'Last changed by T001.\nRequired check K004 failed in src/a.ts',
          file: 'src/a.ts',
          checkIds: ['K004'],
          output: 'src/a.ts(3,1): TS2322\n',
        },
        {
          id: 'V2.1',
          kind: 'defect',
          source: 'check',
          text: 'npm run lint failed: 1 error',
          file: null,
          checkIds: ['V2'],
          command: 'npm run lint',
          output: '1 error\n',
        },
      ],
    },
    triage: [
      {
        reviewAt,
        cycle: 1,
        at: reviewAt,
        inputIds: ['V1.1', 'F1', 'V1.2', 'P1', 'V2.1'],
        result: {
          fixTasks: [],
          rejected: [{ findingId: 'V2.1', reason: 'Lint is red at the run base too' }],
          ask: null,
        },
      },
    ],
  });

  const acceptRedHalt = (
    ref: { projectDir: string; sessionId: string },
    workspace: WorkflowState['workspace'],
    comment?: UserMessageInput,
  ) => {
    const state: WorkflowState = {
      ...redHalt(workspace),
      phase: 'complete',
      reviewStatus: 'failed',
      pendingRecovery: buildReviewFailedRecoveryIssue({
        blocking: 4,
        phase: 'complete',
        createdAt,
        acceptAsIs: true,
      }),
    };
    saveState(ref, state);
    writeSpecFile(ref, 'review.md', staleReview);
    return applyRecoveryAction({
      ...ref,
      state,
      action: 'accept-as-is',
      bus: makeBusRecorder().bus,
      ...(comment !== undefined && { comment }),
    });
  };

  it.each<{ run: string; workspace: WorkflowState['workspace'] }>([
    { run: 'checkout', workspace: undefined },
    {
      run: 'worktree',
      workspace: { kind: 'worktree', path: '/work/run', base: { snapshotId: 'base', head: null } },
    },
  ])(
    'records each red check that still blocks, once per check: a $run run',
    async ({ run, workspace }) => {
      const ref = setupSession(`red-accept-${run}`);
      const result = await acceptRedHalt(ref, workspace);
      expect(result.ok).toBe(true);
      expect.soft(result.state.acceptedAsIs?.redChecks).toEqual([
        { id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' },
        { id: 'K004', lastLine: 'src/a.ts(3,1): TS2322' },
      ]);
      expect
        .soft(result.state.acceptedAsIs?.findings)
        .toEqual(['The greeting drops an empty name']);
      expect
        .soft(readSpecFile(ref, 'review.md'))
        .toBe(
          frontmatter +
            [
              '### Verdict',
              '',
              'fail',
              '',
              '### Tasks',
              '',
              '- [met] T001 Add the hello export',
              '',
              '### Criteria Results',
              '',
              'None.',
              '',
              '### Findings',
              '',
              '**Critical**',
              '',
              '- The hello test fails because the greeting drops an empty name',
              '- The greeting drops an empty name',
              '- V1.2: npm test failed in src/bye.test.ts',
              '- P1: Last changed by T001.',
              '  Required check K004 failed in src/a.ts',
              '',
              '**Set aside**',
              '',
              '- Set aside V2.1: Lint is red at the run base too',
              '',
              '**Accepted as is by you**',
              '',
              'The planner did not accept this result. You accepted it as is, with 2 red checks:',
              '',
              '- V1 failed · npm test · Error: 2 specs failed',
              '- K004 failed · src/a.ts(3,1): TS2322',
              '',
              '**Note**',
              '',
              'None.',
              '',
            ].join('\n'),
        );
    },
  );

  it('writes a note given with your accept under the red checks', async () => {
    const ref = setupSession('red-accept-note');
    const result = await acceptRedHalt(ref, undefined, plainUserMessage('  Proof is in the PR.  '));
    expect(result.state.acceptedAsIs?.note).toBe('Proof is in the PR.');
    expect(readSpecFile(ref, 'review.md')).toContain(
      '- K004 failed · src/a.ts(3,1): TS2322\n\nYour note: Proof is in the PR.\n\n**Note**',
    );
  });

  it('keeps one finding and no red check on a review too large to send, and leaves review.md as it is', async () => {
    const ref = setupSession('red-too-large');
    const issue = buildReviewInputTooLargeRecoveryIssue({
      phase: 'final-review',
      failure: {
        kind: 'input-too-large',
        figures: { unit: 'characters', size: 900_000, limit: 400_000 },
        promptSize: { characters: 900_000 },
        changeFile: '.splitbrief/reviews/run-1.diff',
        workspaceDir: '/work',
      },
      tool: 'codex',
      acceptAsIs: true,
      createdAt,
    });
    const state: WorkflowState = {
      ...redHalt(undefined),
      phase: 'final-review',
      pendingRecovery: issue,
    };
    saveState(ref, state);
    writeSpecFile(ref, 'review.md', staleReview);
    const result = await applyRecoveryAction({
      ...ref,
      state,
      action: 'accept-as-is',
      bus: makeBusRecorder().bus,
    });
    expect(result.ok).toBe(true);
    expect.soft(result.state.acceptedAsIs).toEqual({
      at: expect.any(String),
      findings: [issue.message],
    });
    expect.soft(readSpecFile(ref, 'review.md')).toBe(staleReview);
  });
});

let dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});

function setupSession(name: string): { projectDir: string; sessionId: string } {
  const projectDir = createTempDir(name);
  dirs.push(projectDir);
  const sessionId = `sess-${name}`;
  ensureSessionDir(projectDir, sessionId);
  return { projectDir, sessionId };
}

describe('applyRecoveryAction: halt policy', () => {
  it("blocks an action its cause's halt does not offer even when advertised in state", async () => {
    const { projectDir, sessionId } = setupSession('policy-block');
    const task = makeTask({ id: 'T200', status: 'in_progress' });
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      phase: 'implementing',
      taskId: task.id,
      taskTitle: task.title,
      files: [task.suggestedFiles[0]],
      affectedTaskIds: [task.id],
      availableActions: ['retry-same-worker', 'revise', 'end-run'],
      recommendedAction: 'retry-same-worker',
    });
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      config: makeConfig(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('action-not-available');
    expect(result.message).toContain('not allowed');
  });
});

describe('applyRecoveryAction: continue', () => {
  it('blocks continue on a live cause that is not a spent bound, even if the issue advertised it', async () => {
    const { projectDir, sessionId } = setupSession('continue-unsafe');
    const persistedIssue = makeRecoveryIssue();
    const issue: RecoveryIssue = {
      ...persistedIssue,
      availableActions: ['continue', 'retry-same-worker', 'skip-current-task', 'end-run'],
    };
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: persistedIssue });
    const state = { ...base, pendingRecovery: issue };
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'continue',
      bus,
    });

    expect(result).toMatchObject({ ok: false, status: 'blocked', code: 'unsafe-continue' });
    expect(result.state.pendingRecovery).toEqual(issue);
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toEqual(persistedIssue);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['recovery_action_selected', 'recovery_action_failed']),
    );
  });

  it('continues past a halt on a retired cause, which names nothing the run still checks', async () => {
    const { projectDir, sessionId } = setupSession('continue-retired');
    const issue = makeRecoveryIssue({
      reason: 'constitution-check-failed',
      availableActions: ['continue', 'end-run'],
      recommendedAction: 'continue',
    });
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'continue',
      bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toBeUndefined();
    expect(events.map((event) => event.type)).toContain('recovery_resolved');
  });
});

describe('applyRecoveryAction: the run-level answers', () => {
  it.each(['planner-revise', 'seat-retry', 'review-correction'] as const)(
    'delivers an attached file through %s and records compact text once',
    async (route) => {
      const ref = setupSession(`attached-${route}`);
      const message = attachedMessage(ref.projectDir);
      const issue: RecoveryIssue =
        route === 'review-correction'
          ? buildReviewFailedRecoveryIssue({ blocking: 1, phase: 'complete', createdAt })
          : route === 'planner-revise'
            ? reviseIssue('brief-review-no-progress')
            : {
                id: 'seat-failed',
                reason: 'planner-call-failed',
                phase: 'planning',
                seat: 'plan',
                status: 'awaiting-user',
                files: [],
                affectedTaskIds: [],
                message: 'Planning failed',
                details: [],
                availableActions: ['retry-same-worker', 'end-run'],
                recommendedAction: 'retry-same-worker',
                createdAt,
              };
      const state: WorkflowState = {
        ...makeImplState([]),
        phase: route === 'review-correction' ? 'complete' : 'planning',
        pendingRecovery: issue,
        ...(route === 'review-correction' ? { reviewStatus: 'failed' as const } : {}),
      };
      saveState(ref, state);
      const { bus, events } = makeBusRecorder();
      bus.subscribe(createJsonlSink(ref));
      const result = await applyRecoveryAction({
        ...ref,
        state,
        action: route === 'seat-retry' ? 'retry-same-worker' : 'revise',
        comment: message,
        bus,
      });
      expect(result).toMatchObject({
        ok: true,
        status: 'continued',
        correctionRecorded: true,
      });
      const seatText =
        route === 'review-correction'
          ? result.state.pendingTriage?.inputs[0]?.text
          : formatDrainedMessages(result.state.messageQueue);
      expect(seatText).toContain('PELICAN-42');
      if (route !== 'review-correction')
        expect(result.state.messageQueue[0]).toMatchObject(message);
      await expectCompactMessage(ref, events, message);
      if (route !== 'review-correction') {
        transitionAndSave(ref, result.state, {
          type: 'DRAIN_QUEUE',
          ids: result.state.messageQueue.map((queued) => queued.id),
        });
      }
      await expectResumedMessage(ref, message);
    },
  );

  function plannerHaltState(projectDir: string, sessionId: string, issue: RecoveryIssue) {
    const base = makeImplState([makeTask({ id: 'T001' })]);
    const state = { ...base, pendingRecovery: issue };
    saveState({ projectDir, sessionId }, state);
    const saved = loadState({ projectDir, sessionId });
    if (saved === null) throw new Error('expected the halt to persist');
    return saved;
  }

  function reviseIssue(reason: RecoveryIssue['reason']): RecoveryIssue {
    return {
      id: `rec_${reason}`,
      reason,
      phase: 'reviewing-briefs',
      status: 'awaiting-user',
      files: [],
      affectedTaskIds: [],
      message: 'the planner needs a correction',
      details: [],
      availableActions: ['revise', 'end-run'],
      recommendedAction: 'revise',
      createdAt,
    };
  }

  it('revise queues the comment and clears the halt', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      comment: plainUserMessage('split the first brief'),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued', correctionRecorded: true });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.messageQueue.map((message) => message.text)).toEqual([
      'split the first brief',
    ]);
    expect(loadState({ projectDir, sessionId })?.messageQueue).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['recovery_action_selected', 'recovery_resolved']),
    );
  });

  it('marks the chosen action of a run on REVIEW None', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise-none');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus, events } = makeBusRecorder();

    await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      config: makeConfig({ reviewer: 'none' }),
    });

    expect(events.find((event) => event.type === 'recovery_action_selected')).toMatchObject({
      reviewNone: true,
    });
  });

  it('leaves that mark off a run with a review seat', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise-seat');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus, events } = makeBusRecorder();

    await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      config: makeConfig(),
    });

    expect(events.find((event) => event.type === 'recovery_action_selected')).not.toHaveProperty(
      'reviewNone',
    );
  });

  it('reads the mark from the config the next pass runs on', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise-entry-none');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus, events } = makeBusRecorder();

    await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      config: makeConfig(),
      entryConfig: makeConfig({ reviewer: 'none' }),
    });

    expect(events.find((event) => event.type === 'recovery_action_selected')).toMatchObject({
      reviewNone: true,
    });
  });

  it('keeps a note on a failed review out of the review when the next pass runs on REVIEW None', async () => {
    const { projectDir, sessionId } = setupSession('recovery-review-entry-none');
    const halted: WorkflowState = {
      ...makeImplState([makeTask({ id: 'T001', status: 'done' })]),
      phase: 'complete',
      reviewStatus: 'failed',
      pendingRecovery: buildReviewFailedRecoveryIssue({
        blocking: 1,
        phase: 'complete',
        createdAt,
      }),
    };
    saveState({ projectDir, sessionId }, halted);
    const state = loadState({ projectDir, sessionId });
    if (state === null) throw new Error('expected the failed review to persist');
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      config: makeConfig(),
      entryConfig: makeConfig({ reviewer: 'none' }),
      comment: plainUserMessage('a note no review reads'),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued', correctionRecorded: false });
    expect(result.state.pendingTriage?.inputs ?? []).toEqual([]);
  });

  it('revise with no comment still resolves the halt and queues nothing', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise-empty');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'continued', correctionRecorded: false });
    expect(result.state.messageQueue).toHaveLength(0);
    expect(result.state.pendingRecovery).toBeUndefined();
  });

  // No spec step is left to rewind to: an old run's constitution halt sends its note to the one
  // planning session as a queued correction.
  it('revise on an old constitution halt queues the note and clears the halt', async () => {
    const { projectDir, sessionId } = setupSession('recovery-revise-constitution');
    const issue = {
      ...reviseIssue('constitution-check-failed'),
      phase: 'constitution-check' as const,
    };
    const state = plannerHaltState(projectDir, sessionId, issue);
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      comment: plainUserMessage('drop the class'),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    expect(result.state.rewindPending).toBeUndefined();
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.messageQueue.map((message) => message.text)).toEqual(['drop the class']);
    expect(loadState({ projectDir, sessionId })?.messageQueue).toHaveLength(1);
  });

  it('switch-seat on a plan-seat halt resolves it without resetting a brief', async () => {
    const { projectDir, sessionId } = setupSession('recovery-plan-seat-swap');
    const issue: RecoveryIssue = {
      id: 'rec_planner_call_failed',
      reason: 'planner-call-failed',
      phase: 'planning',
      status: 'awaiting-user',
      seat: 'plan',
      files: [],
      affectedTaskIds: [],
      message: 'Planning failed.',
      details: [],
      switchSeat: { seat: 'plan', candidates: [{ tool: 'claude-code' }] },
      availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      createdAt,
    };
    const state = plannerHaltState(projectDir, sessionId, issue);
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'switch-seat',
      bus,
      config: makeConfig(),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.tasks[0]?.status).toBe(state.tasks[0]?.status);
  });

  it('end-run closes the run and refuses every later transition', async () => {
    const { projectDir, sessionId } = setupSession('recovery-end-run');
    const state = plannerHaltState(projectDir, sessionId, reviseIssue('brief-review-no-progress'));
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'end-run',
      bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'closed' });
    expect(result.state.closed?.as).toBe('ended');
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(loadState({ projectDir, sessionId })?.closed?.as).toBe('ended');
    expect(events.filter((event) => event.type === 'recovery_resolved')).toEqual([
      expect.objectContaining({ action: 'end-run', outcome: 'aborted' }),
    ]);
    expect(events.filter((event) => event.type === 'workflow_cancelled')).toHaveLength(1);
  });

  it('continue on a no-progress halt an older run saved resolves it', async () => {
    const { projectDir, sessionId } = setupSession('recovery-no-progress');
    const base = makeImplState([makeTask({ id: 'T001', status: 'in_progress' })]);
    const issue = makeRecoveryIssue({
      phase: 'implementing',
      reason: 'no-progress',
      availableActions: ['continue', 'skip-current-task', 'end-run'],
      recommendedAction: 'continue',
      createdAt,
    });
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const state = loadState({ projectDir, sessionId });
    if (state === null) throw new Error('expected the halt to persist');

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'continue',
      bus: makeBusRecorder().bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    if (!result.ok) return;
    expect(result.state.pendingRecovery).toBeUndefined();
  });
});

describe('applyRecoveryAction: revise on a failed review', () => {
  function failedReviewHalt(projectDir: string, sessionId: string): WorkflowState {
    const issue = buildReviewFailedRecoveryIssue({
      id: 'rec_review_correction',
      blocking: 1,
      phase: 'complete',
      createdAt,
    });
    const state = {
      ...makeImplState([
        makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' }),
      ]),
      phase: 'complete' as const,
      reviewStatus: 'failed' as const,
      fixCycles: { used: 2, notes: [] },
      pendingRecovery: issue,
    };
    saveState({ projectDir, sessionId }, state);
    const loaded = loadState({ projectDir, sessionId });
    if (loaded === null) throw new Error('expected the halt to persist');
    return loaded;
  }

  it('queues the correction as a triage input and moves the run back to final-review', async () => {
    const { projectDir, sessionId } = setupSession('recovery-review-correction');
    const state = failedReviewHalt(projectDir, sessionId);
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
      comment: plainUserMessage('log the error, then rethrow it'),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    if (!result.ok) return;
    expect(result.state.phase).toBe('final-review');
    expect(result.state.reviewStatus).toBeUndefined();
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.pendingTriage).toEqual({
      inputs: [
        {
          id: 'U1',
          kind: 'defect',
          source: 'user',
          text: 'log the error, then rethrow it',
          file: null,
        },
      ],
    });
    // The operator's note is recorded for the next fix cycle.
    expect(result.state.fixCycles).toEqual({
      used: 2,
      notes: ['log the error, then rethrow it'],
      briefed: 2,
    });
    // The correction never resets a brief; the fix work is triaged into new tasks.
    expect(result.state.tasks[0]?.status).toBe('done');
    expect(events.map((event) => event.type)).toContain('user_message');
    expect(events.map((event) => event.type)).not.toContain('review_fix_started');
    expect(events.map((event) => event.type)).not.toContain('task_reset');
  });

  it('resolves even when no correction text is given', async () => {
    const { projectDir, sessionId } = setupSession('recovery-review-correction-empty');
    const state = failedReviewHalt(projectDir, sessionId);
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'revise',
      bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'continued', correctionRecorded: false });
    if (!result.ok) return;
    expect(result.state.phase).toBe('final-review');
    expect(result.state.pendingTriage).toEqual({ inputs: [] });
    expect(result.state.pendingRecovery).toBeUndefined();
  });
});

describe('applyRecoveryAction: Try again on a review its seat could not see', () => {
  function noImagesHalt(projectDir: string, sessionId: string): WorkflowState {
    const issue = buildReviewFailedRecoveryIssue({
      id: 'rec_review_no_images',
      blocking: 0,
      unverified: 1,
      reviewSeatNoImages: true,
      cannot: 'The render criterion needs a reviewer that sees images',
      phase: 'complete',
      createdAt,
    });
    saveState(
      { projectDir, sessionId },
      {
        ...makeImplState([
          makeTask({ id: 'T001', suggestedFiles: ['src/alpha.ts'], status: 'done' }),
        ]),
        phase: 'complete' as const,
        reviewStatus: 'failed' as const,
        pendingTriage: { inputs: [], plannerConsult: true },
        pendingRecovery: issue,
      },
    );
    const state = loadState({ projectDir, sessionId });
    if (state === null) throw new Error('expected the halt to persist');
    return state;
  }

  it('moves the failed final review back to final-review, so the review runs again', async () => {
    const { projectDir, sessionId } = setupSession('recovery-review-no-images');
    const state = noImagesHalt(projectDir, sessionId);
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'retry-same-worker',
      bus,
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    if (!result.ok) return;
    expect(result.state.phase).toBe('final-review');
    expect(result.state.reviewStatus).toBeUndefined();
    // The planner's recorded cannot is not asked again: the review judges the candidate first.
    expect(result.state.pendingTriage).toEqual({ inputs: [] });
    expect(result.state.pendingRecovery).toBeUndefined();
  });

  it('queues a typed note for the review that runs again, as Review again does', async () => {
    const { projectDir, sessionId } = setupSession('recovery-review-no-images-note');
    const state = noImagesHalt(projectDir, sessionId);
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'retry-same-worker',
      bus,
      comment: plainUserMessage('judge the greeting from its text output'),
    });

    expect(result).toMatchObject({
      ok: true,
      action: 'retry-same-worker',
      status: 'continued',
      correctionRecorded: true,
    });
    if (!result.ok) return;
    expect(result.state.phase).toBe('final-review');
    expect(result.state.pendingTriage).toEqual({
      inputs: [
        {
          id: 'U1',
          kind: 'defect',
          source: 'user',
          text: 'judge the greeting from its text output',
          file: null,
        },
      ],
    });
  });
});

function usageLimitIssue(task: Task): RecoveryIssue {
  return {
    id: `rec_${task.id}_usage_limit`,
    reason: 'runner-usage-limit',
    phase: 'implementing',
    status: 'awaiting-user',
    taskId: task.id,
    taskTitle: task.title,
    files: [task.suggestedFiles[0]],
    affectedTaskIds: [task.id],
    message: 'Codex hit its usage limit.',
    details: [],
    switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }, { tool: 'opencode' }] },
    availableActions: ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
    recommendedAction: 'switch-seat',
    createdAt,
  };
}

describe('applyRecoveryAction: switch-seat', () => {
  it('records the catalog name for both sides of a fallback switch', async () => {
    const ref = setupSession('catalog-seat-switch');
    const task = makeTask({ status: 'in_progress' });
    const candidate = { tool: 'codex', model: 'gpt-6-luna', effort: 'high' } as const;
    const issue = {
      ...usageLimitIssue(task),
      switchSeat: { seat: 'build' as const, candidates: [candidate] },
    };
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    saveState(ref, state);
    const config = makeConfig({
      implementer: { kind: 'cli', tool: 'codex', model: 'gpt-6-luna', effort: 'low' },
    });
    const result = await applyRecoveryAction({
      ...ref,
      state,
      config,
      bus: makeBusRecorder().bus,
      action: 'switch-seat',
      candidate,
      modelCache: makeModelCacheAccessor({
        providerModels: { codex: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna' }] },
      }),
    });
    expect(result.state.seatSwitches?.[0]).toMatchObject({
      from: 'OpenAI Codex CLI · GPT-6-Luna · low',
      to: 'OpenAI Codex CLI · GPT-6-Luna · high',
    });
  });

  it('records the refused prompt and its tool as the cause of a BUILD tool change', async () => {
    const ref = setupSession('prompt-too-large-switch');
    const task = makeTask({ id: 'T400', status: 'in_progress' });
    const runner = { kind: 'cli', tool: 'opencode' } as const;
    const issue = buildRunnerInputTooLargeRecoveryIssue({
      task,
      phase: 'implementing',
      runner,
      toolMessage: inputTooLargeRefusal(195_203, { max: 120_000, unit: 'characters' }).message,
      attempts: 1,
      seatSwap: {
        seat: 'build',
        currentTool: 'opencode',
        detectedTools: [{ tool: 'claude-code', ready: true }],
      },
      createdAt,
    });
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const result = await applyRecoveryAction({
      ...ref,
      state,
      bus,
      action: 'switch-seat',
      candidate: { tool: 'claude-code' },
      config: makeConfig({ implementer: runner }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const headline = 'Prompt too large for OpenCode CLI on T400';
    expect(result.state.seatSwitches?.[0]).toMatchObject({ cause: 'context-overflow', headline });
    expect(events.find((event) => event.type === 'seat_switched')).toMatchObject({ headline });
  });

  it.each([
    'version: 3\nplanner:\n  kind: cli\n  tool: invalid-tool\n',
    'version: 3\nplanner: [broken\n',
  ])('blocks a manual switch when config.yaml does not load: %s', async (rawYaml) => {
    const ref = setupSession('manual-switch-invalid-config');
    const task = makeTask({ id: 'T400', status: 'in_progress' });
    const issue = usageLimitIssue(task);
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
    writeConfig(ref.projectDir, config);
    writeFileSync(configPath(ref.projectDir), rawYaml);
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      ...ref,
      state,
      bus,
      action: 'switch-seat',
      candidate: { tool: 'claude-code' },
      config,
    });

    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'fallback-read-failed',
      message: expect.stringContaining('config.yaml does not load'),
    });
    expect(result.state.pendingRecovery).toEqual(issue);
    expect(loadState(ref)?.pendingRecovery).toEqual(issue);
    expect(events).toContainEqual(expect.objectContaining({ type: 'recovery_action_failed' }));
    expect(events.some((event) => event.type === 'seat_switched')).toBe(false);
  });

  it('keeps the declared fallback when a manual command chooses an automatic intent candidate', async () => {
    const ref = setupSession('manual-switch-auto-candidate');
    const task = makeTask({ id: 'T400', status: 'in_progress' });
    const candidate = { tool: 'claude-code' };
    const issue: RecoveryIssue = {
      ...usageLimitIssue(task),
      switchSeat: {
        seat: 'build',
        candidates: [candidate],
        auto: { candidate, configRevision: 'revision' },
      },
    };
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const result = await applyRecoveryAction({
      ...ref,
      state,
      bus,
      action: 'switch-seat',
      candidate,
      config: makeConfig({ implementer: { kind: 'cli', tool: 'codex', fallback: candidate } }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.switchedConfig?.implementer.fallback).toEqual(candidate);
    expect(result.state.seatSwitches?.[0]?.auto).toBe(false);
  });
  it.each([undefined, 'high'] as const)(
    'records the balance cause when committing an automatic seat switch',
    (variant) => {
      const ref = setupSession('switch-seat-balance');
      const task = makeTask({ id: 'T400', status: 'in_progress' });
      const candidate = {
        tool: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        variant: 'high',
      } as const;
      const runner = {
        kind: 'cli',
        tool: 'opencode',
        model: 'deepseek/deepseek-flash',
        variant,
        fallback: candidate,
      } as const;
      const issue = buildSeatDownIssue({
        seat: 'build',
        phase: 'implementing',
        task,
        runner,
        classification: { class: 'account', cause: 'balance' },
        words: 'Insufficient Balance',
        createdAt,
        seatSwap: {
          seat: 'build',
          currentTool: 'opencode',
          currentModel: runner.model,
          fallback: candidate,
          detectedTools: [{ ...candidate, ready: true }],
          configRevision: 'revision',
        },
      });
      const state = { ...makeImplState([task]), pendingRecovery: issue };
      saveState(ref, state);
      const { bus, events } = makeBusRecorder();
      const opts = { ...ref, state, bus, config: makeConfig({ implementer: runner }), candidate };
      const planned = planSwitchSeatRecoveryAction(opts);
      expect(planned.ok).toBe(true);
      if (!planned.ok) throw new Error(planned.message);
      const result = commitSeatSwitch({ ...opts, action: 'switch-seat' }, planned.plan, {
        auto: true,
        configRevision: 'revision',
      });

      expect(result.state.seatSwitches?.[0]).toMatchObject({
        from: `OpenCode CLI · DeepSeek V4.1 Flash · via deepseek${variant === undefined ? '' : ' · high'}`,
        to: 'OpenCode CLI · DeepSeek V4.1 Flash · via opencode-go · high',
        cause: 'runner-usage-limit',
        accountCause: 'balance',
        headline: 'Balance spent on deepseek (OpenCode CLI)',
        auto: true,
      });
      expect(loadState(ref)?.seatSwitches?.[0]).toEqual(result.state.seatSwitches?.[0]);
      expect(
        EngineEventSchema.parse(events.find((event) => event.type === 'seat_switched')),
      ).toMatchObject({
        type: 'seat_switched',
        cause: 'runner-usage-limit',
        accountCause: 'balance',
        headline: 'Balance spent on deepseek (OpenCode CLI)',
        auto: true,
      });
    },
  );

  it('restarts the brief attempt on the chosen tool and returns the switched config', async () => {
    const { projectDir, sessionId } = setupSession('switch-seat-apply');
    const task = makeTask({ id: 'T400', status: 'in_progress' });
    const issue = usageLimitIssue(task);
    const base = makeImplState([task]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const state = { ...base, pendingRecovery: issue };
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state,
      action: 'switch-seat',
      bus,
      config: makeConfig(),
      candidate: { tool: 'opencode' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe('retry-current-task');
    expect(result.action).toBe('switch-seat');
    expect(result.switchedSeat).toEqual({ seat: 'build', candidate: { tool: 'opencode' } });
    expect(result.switchedConfig?.implementer).toMatchObject({ kind: 'cli', tool: 'opencode' });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(result.state.currentTaskIndex).toBe(0);
    expect(result.state.seatSwitches?.[0]).toMatchObject({ seat: 'build', auto: false });
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['recovery_action_selected', 'seat_switched', 'recovery_resolved']),
    );
    // A brief halt moves the seat without resetting the brief the halt named.
    expect(events.map((event) => event.type)).not.toContain('task_reset');
  });

  it('takes the first offered tool when no candidate is named', async () => {
    const { projectDir, sessionId } = setupSession('switch-seat-default');
    const task = makeTask({ id: 'T401', status: 'in_progress' });
    const issue = usageLimitIssue(task);
    const base = makeImplState([task]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'switch-seat',
      bus,
      config: makeConfig(),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.switchedSeat?.candidate).toEqual({ tool: 'claude-code' });
  });

  it('blocks a tool the issue never offered', async () => {
    const { projectDir, sessionId } = setupSession('switch-seat-not-offered');
    const task = makeTask({ id: 'T402', status: 'in_progress' });
    const issue = usageLimitIssue(task);
    const base = makeImplState([task]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'switch-seat',
      bus,
      config: makeConfig(),
      candidate: { tool: 'cursor' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'candidate-not-offered',
      message: 'Cursor Agent CLI is not one of the tools offered for the build seat.',
    });
  });

  it('names the tool by its catalog name when the seat cannot take it', async () => {
    const { projectDir, sessionId } = setupSession('switch-seat-cannot-host');
    const task = makeTask({ id: 'T402', status: 'in_progress' });
    const issue: RecoveryIssue = {
      ...usageLimitIssue(task),
      switchSeat: { seat: 'plan', candidates: [{ tool: 'claude-code', model: '' }] },
    };
    const base = makeImplState([task]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'switch-seat',
      bus,
      config: makeConfig(),
      candidate: { tool: 'claude-code', model: '' },
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'candidate-not-offered',
      message: 'Claude Code CLI cannot host the plan seat.',
    });
  });

  it('blocks when the halt carried no seat-swap offer', async () => {
    const { projectDir, sessionId } = setupSession('switch-seat-no-offer');
    const task = makeTask({ id: 'T403', status: 'in_progress' });
    const { switchSeat: _offer, ...withoutOffer } = usageLimitIssue(task);
    const base = makeImplState([task]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: withoutOffer });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: withoutOffer },
      action: 'switch-seat',
      bus,
      config: makeConfig(),
    });

    expect(result).toMatchObject({ ok: false, code: 'seat-swap-unavailable' });
  });
});

describe('applyRecoveryAction: a review seat switch and the render checks', () => {
  const textOnly = { tool: 'opencode', model: 'opencode-go/qwen3.7-max' } as const;
  const modelCache = makeModelCacheAccessor({
    providerModels: { opencode: [{ id: textOnly.model, supportsImages: false }] },
  });
  const NOTE =
    'The review seat, OpenCode CLI, cannot see images. The criteria of render check K1 cannot pass with this seat. Change the review seat to a tool that reads images with /crew review.';

  async function switchReviewSeat(name: string, tool: 'opencode' | 'claude-code') {
    const ref = setupSession(name);
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      phase: 'final-review',
      seat: 'review',
      switchSeat: {
        seat: 'review',
        candidates: [textOnly, { tool: 'claude-code' }],
      },
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
    });
    const task = makeTask({
      id: 'T001',
      checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
    });
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const result = await applyRecoveryAction({
      ...ref,
      state,
      bus,
      action: 'switch-seat',
      candidate: tool === 'opencode' ? textOnly : { tool },
      modelCache,
      config: makeConfig({ reviewer: { kind: 'cli', tool: 'codex' } }),
    });
    expect(result.ok).toBe(true);
    return events.filter((event) => event.type === 'info');
  }

  it('publishes the note when the review seat moves to a tool with no image input', async () => {
    expect(await switchReviewSeat('review-switch-no-image', 'opencode')).toEqual([
      expect.objectContaining({ type: 'info', message: NOTE }),
    ]);
  });

  it('has no note when the review seat moves to a tool that reads images', async () => {
    expect(await switchReviewSeat('review-switch-image', 'claude-code')).toEqual([]);
  });

  it('has no note when the BUILD seat moves beside a review seat with no image input', async () => {
    const ref = setupSession('build-switch-no-image-review');
    const task = makeTask({
      id: 'T001',
      status: 'in_progress',
      checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
    });
    const issue = usageLimitIssue(task);
    const state = { ...makeImplState([task]), pendingRecovery: issue };
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const result = await applyRecoveryAction({
      ...ref,
      state,
      bus,
      action: 'switch-seat',
      candidate: { tool: 'claude-code' },
      modelCache,
      config: makeConfig({ reviewer: { kind: 'cli', ...textOnly } }),
    });

    expect(result.ok).toBe(true);
    expect(events.filter((event) => event.type === 'seat_switched')).toEqual([
      expect.objectContaining({ seat: 'build' }),
    ]);
    expect(events.filter((event) => event.type === 'info')).toEqual([]);
  });
});

describe('applyRecoveryAction: retry-later', () => {
  function seatDownHalt(resetAt: string | undefined): RecoveryIssue {
    return makeRecoveryIssue({
      reason: 'runner-usage-limit',
      phase: 'final-review',
      seat: 'review',
      ...(resetAt !== undefined && { resetAt }),
      availableActions: ['retry-later', 'end-run'],
      recommendedAction: 'retry-later',
    });
  }

  it('parks the seat on the reset the halt names and clears the halt', async () => {
    const { projectDir, sessionId } = setupSession('retry-later');
    const issue = seatDownHalt('2026-05-01T10:00:00.000Z');
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus, events } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'retry-later',
      bus,
      entryConfig: makeConfig({ reviewer: { kind: 'cli', tool: 'codex' } }),
    });

    expect(result).toMatchObject({ ok: true, status: 'continued' });
    if (!result.ok) return;
    expect(result.state.pendingRecovery).toBeUndefined();
    const wait = {
      seat: 'review',
      resetAt: '2026-05-01T10:00:00.000Z',
      holds: { tool: 'codex', kind: 'cli' },
    };
    expect(result.state.seatWait).toEqual(wait);
    expect(loadState({ projectDir, sessionId })?.seatWait).toEqual(wait);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['recovery_action_selected', 'recovery_resolved']),
    );
  });

  it('blocks when the halt names no reset to wait for', async () => {
    const { projectDir, sessionId } = setupSession('retry-later-no-reset');
    const issue = seatDownHalt(undefined);
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'retry-later',
      bus,
    });

    expect(result).toMatchObject({ ok: false, code: 'action-not-available' });
    expect(result.state.pendingRecovery).toEqual(issue);
    expect(result.state.seatWait).toBeUndefined();
  });

  it('blocks when it is not given the config the run continues on', async () => {
    const { projectDir, sessionId } = setupSession('retry-later-no-config');
    const issue = seatDownHalt('2026-05-01T10:00:00.000Z');
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus } = makeBusRecorder();

    const result = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'retry-later',
      bus,
    });

    expect(result).toMatchObject({ ok: false, code: 'action-not-available' });
    expect(result.state.pendingRecovery).toEqual(issue);
    expect(result.state.seatWait).toBeUndefined();
  });

  describe('the wait names the runner the halted call ran on', () => {
    type RecordedIds = SeatIds & Readonly<{ axes: readonly string[] }>;
    const CLAUDE_IDS: RecordedIds = {
      tool: 'claude-code',
      model: 'claude-3-5-sonnet',
      axes: [],
      kind: 'cli',
    };
    const CODEX_IDS: RecordedIds = { tool: 'codex', model: 'gpt-5-codex', axes: [], kind: 'cli' };
    const OLLAMA_IDS: RecordedIds = { tool: 'ollama', model: 'llama3', axes: [], kind: 'api' };
    const SHELL_IDS: RecordedIds = { tool: 'shell', axes: [], kind: 'shell' };
    const AGENT_IDS: RecordedIds = { tool: 'agent', axes: [], kind: 'agent' };
    // The run started on Claude Code for every seat; its state keeps that start.
    const STARTED = {
      plannerTool: 'claude-code',
      plannerKind: 'cli',
      implementerTool: 'claude-code',
      implementerKind: 'cli',
    } as const;

    function writeRecord(
      ref: { projectDir: string; sessionId: string },
      ids: Partial<Record<CrewSeatId, RecordedIds>>,
      buildProfiles?: Record<string, RecordedIds>,
    ): void {
      writeSeatIdentities(ref, {
        plan: 'p',
        build: 'b',
        review: 'r',
        ids: { plan: CLAUDE_IDS, build: CLAUDE_IDS, review: CLAUDE_IDS, ...ids },
        reviewSeat: 'own',
        ...(buildProfiles !== undefined && {
          buildProfiles: Object.fromEntries(
            Object.entries(buildProfiles).map(([name, profileIds]) => [
              name,
              { identity: name, ids: profileIds },
            ]),
          ),
        }),
      });
    }

    async function retryLater(
      name: string,
      issue: RecoveryIssue,
      record: ((ref: { projectDir: string; sessionId: string }) => void) | null,
      started: Partial<WorkflowState> = STARTED,
    ): Promise<WorkflowState | null> {
      const ref = setupSession(name);
      const base = makeImplState([makeTask({ id: 'T001' })], started);
      saveState(ref, { ...base, pendingRecovery: issue });
      record?.(ref);
      const result = await applyRecoveryAction({
        ...ref,
        state: { ...base, pendingRecovery: issue },
        action: 'retry-later',
        bus: makeBusRecorder().bus,
        entryConfig: makeConfig(),
      });
      expect(result.ok).toBe(true);
      return loadState(ref);
    }

    function waitWord(state: WorkflowState | null): string | undefined {
      return state?.seatWait === undefined ? undefined : seatWaitToolWord(state, state.seatWait);
    }

    function halt(seat: CrewSeatId, extra: Partial<RecoveryIssue> = {}): RecoveryIssue {
      return makeRecoveryIssue({
        reason: 'runner-usage-limit',
        phase: seat === 'plan' ? 'planning' : seat === 'build' ? 'implementing' : 'final-review',
        seat,
        resetAt: '2026-05-01T10:00:00.000Z',
        availableActions: ['retry-later', 'end-run'],
        recommendedAction: 'retry-later',
        ...extra,
      });
    }

    it.each([
      { seat: 'plan', ids: CODEX_IDS, word: 'OpenAI Codex CLI' },
      { seat: 'plan', ids: OLLAMA_IDS, word: 'Ollama' },
      { seat: 'build', ids: SHELL_IDS, word: 'Custom Shell' },
      { seat: 'build', ids: AGENT_IDS, word: 'Agent' },
      { seat: 'review', ids: CODEX_IDS, word: 'OpenAI Codex CLI' },
      { seat: 'review', ids: OLLAMA_IDS, word: 'Ollama' },
    ] as const)('a $seat seat the latest pass put on $ids.tool', async ({ seat, ids, word }) => {
      const state = await retryLater(`retry-later-${seat}-${ids.tool}`, halt(seat), (ref) =>
        writeRecord(ref, { [seat]: ids }),
      );
      expect(state?.seatWait).toMatchObject({ seat, tool: ids.tool, kind: ids.kind });
      expect(waitWord(state)).toBe(word);
    });

    it('a seat moved by Seat down names the tool the halted call ran on', async () => {
      const issue = halt('build', {
        switchSeat: {
          seat: 'build',
          from: { tool: 'codex', model: 'gpt-5-codex' },
          candidates: [{ tool: 'claude-code', model: 'claude-3-5-sonnet' }],
        },
      });
      const state = await retryLater('retry-later-switched', issue, (ref) => writeRecord(ref, {}));
      expect(state?.seatWait).toMatchObject({ seat: 'build', tool: 'codex' });
      expect(waitWord(state)).toBe('OpenAI Codex CLI');
    });

    it('a brief routed to a named profile names that profile tool', async () => {
      const issue = halt('build', { selectedImplementerProfile: 'large' });
      const state = await retryLater('retry-later-profile', issue, (ref) =>
        writeRecord(ref, {}, { large: OLLAMA_IDS }),
      );
      expect(state?.seatWait).toMatchObject({ seat: 'build', tool: 'ollama', kind: 'api' });
      expect(waitWord(state)).toBe('Ollama');
    });

    it('a run with no seat record names the tool it started on by its catalog name', async () => {
      const state = await retryLater('retry-later-no-record', halt('build'), null, {
        implementerTool: 'codex',
        implementerKind: 'cli',
      });
      expect(waitWord(state)).toBe('OpenAI Codex CLI');
    });

    it('a run with no seat record and no start tool names the seat', async () => {
      const state = await retryLater('retry-later-no-tool', halt('build'), null, {});
      expect(waitWord(state)).toBe('BUILD');
    });
  });

  it('honours a seat wait beyond the rate-limit bound when the run resumes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-01T00:00:00.000Z'));
    const { projectDir, sessionId } = setupSession('retry-later-far');
    const resetAt = '2026-05-01T02:00:00.000Z';
    const issue = seatDownHalt(resetAt);
    const base = makeImplState([makeTask({ id: 'T001' })]);
    saveState({ projectDir, sessionId }, { ...base, pendingRecovery: issue });
    const { bus, events } = makeBusRecorder();

    const applied = await applyRecoveryAction({
      projectDir,
      sessionId,
      state: { ...base, pendingRecovery: issue },
      action: 'retry-later',
      bus,
      entryConfig: makeConfig(),
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.state.seatWait?.resetAt).toBe(resetAt);

    const pending = resumeSeatWait({
      ref: { projectDir, sessionId, bus },
      state: applied.state,
      config: makeConfig(),
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((event) => event.type === 'seat_wait_started')).toHaveLength(1);
    expect(loadState({ projectDir, sessionId })?.seatWait?.resetAt).toBe(resetAt);

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    const resumed = await pending;
    expect(resumed.seatWait).toBeUndefined();
    expect(loadState({ projectDir, sessionId })?.seatWait).toBeUndefined();
  });
});

it('records CLI recovery evidence with no workflow mode, even for a run that saved one', async () => {
  const ref = setupSession('skip-saved-mode');
  const state = makeImplState([makeTask({ status: 'failed' })], {
    mode: 'speckit',
    pendingRecovery: makeRecoveryIssue(),
  });
  saveState(ref, state);
  const { bus } = makeBusRecorder();
  const result = await applyRecoveryAction({ ...ref, state, action: 'skip-current-task', bus });
  expect(result.ok).toBe(true);
  expect(readEvidenceLedger(ref)).not.toHaveProperty('mode');
});

it('records the recovery skip on the stored ledger of the run', async () => {
  const ref = setupSession('skip-stored-ledger');
  const task = makeTask({ status: 'failed' });
  const state = makeImplState([task], { pendingRecovery: makeRecoveryIssue() });
  saveState(ref, state);
  writeEvidenceLedger(
    ref,
    createEvidenceLedger({ sessionId: ref.sessionId, feature: 'stored run', tasks: [task] }),
  );
  const { bus } = makeBusRecorder();
  const result = await applyRecoveryAction({ ...ref, state, action: 'skip-current-task', bus });
  expect(result.ok).toBe(true);
  expect(readEvidenceLedger(ref)).toMatchObject({
    feature: 'stored run',
    tasks: [expect.objectContaining({ id: task.id, status: 'skipped' })],
  });
});
