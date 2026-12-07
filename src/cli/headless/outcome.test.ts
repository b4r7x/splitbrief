import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialState } from '../../core/state/machine.js';
import type { WorkflowState } from '../../core/schemas/workflow/state.js';
import type { RecoveryIssue } from '../../core/schemas/recovery/schemas.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { buildReviewFailedRecoveryIssue } from '../../engine/orchestrator/recovery/builders/review-failed.js';
import { buildSeatDownIssue } from '../../engine/orchestrator/recovery/builders/seat-down.js';
import { formatRecoveryPrompt } from '../../features/workflow/recovery/prompt-text.js';
import { emitRecoveryAndFailIfPending, failIfSessionFailed } from './outcome.js';

const POINTER = 'Workflow failed — see the error output above.';
const CAUSE = 'The run baseline snapshot could not be initialized; workspace acquisition stopped.';

const failedState: WorkflowState = {
  ...createInitialState('Add a probe'),
  phase: 'implementing',
  lastFailure: {
    step: { kind: 'planner', call: 'plan' },
    message: CAUSE,
    at: '2026-10-19T00:00:00.000Z',
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('failIfSessionFailed', () => {
  it('prints the cause on stderr once, before the pointer to it', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    expect(() => failIfSessionFailed(failedState, 's-1', vi.fn(), CAUSE)).toThrow(POINTER);
    expect(stderr.mock.calls.map(([chunk]) => chunk)).toEqual([`${CAUSE}\n`]);
  });

  it('prints nothing more when no cause was collected', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const writeRecord = vi.fn();

    expect(() => failIfSessionFailed(failedState, 's-1', writeRecord, undefined)).toThrow(POINTER);
    expect(stderr.mock.calls).toEqual([]);
    expect(writeRecord).toHaveBeenCalledWith({
      type: 'error',
      message: 'Session s-1 failed.',
    });
  });

  it('prints no cause for a run that did not fail', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { lastFailure: _, ...stopped } = failedState;

    expect(() => failIfSessionFailed(stopped, 's-1', vi.fn(), CAUSE)).not.toThrow();
    expect(stderr.mock.calls).toEqual([]);
  });
});

describe('emitRecoveryAndFailIfPending — a review halt that needs another review seat', () => {
  const createdAt = '2026-11-04T12:00:00.000Z';

  function haltOn(issue: RecoveryIssue) {
    const state: WorkflowState = {
      ...createInitialState('Add a probe'),
      phase: 'final-review',
      pendingRecovery: issue,
    };
    const writeRecord = vi.fn();
    let thrown: unknown;
    try {
      emitRecoveryAndFailIfPending({
        projectDir: '/project',
        plain: false,
        reviewNone: false,
        state,
        sessionId: 's-1',
        writeRecord,
      });
    } catch (err) {
      thrown = err;
    }
    return {
      message: thrown instanceof Error ? thrown.message : '',
      resumeCommand: writeRecord.mock.calls[0]?.[0]?.resumeCommand,
    };
  }

  it.each([
    [
      'the review seat could not see the renders',
      buildReviewFailedRecoveryIssue({
        createdAt,
        blocking: 0,
        unverified: 1,
        reviewSeatNoImages: true,
        cannot: 'No fix brief can make a seat that cannot see images judge the renders.',
      }),
    ],
    [
      'the review seat had too small a context',
      buildReviewFailedRecoveryIssue({
        createdAt,
        failure: {
          kind: 'insufficient-context',
          diagnostic: {
            code: 'insufficient-context',
            seat: 'review',
            cause: 'input-budget',
            missingSections: [],
          },
        },
      }),
    ],
  ])('names the review seat change in the line to paste when %s', (_name, issue) => {
    const line = 'splitbrief continue s-1 --project /project';

    const halt = haltOn(issue);

    expect(halt.message).toContain(
      `\nContinue with: ${line}\nIn the terminal, change the REVIEW tool with /crew review, then choose Try again.`,
    );
    expect(halt.resumeCommand).toBe(line);
  });

  it('keeps a bare retry when the review call failed on a seat that can review', () => {
    const halt = haltOn(
      buildReviewFailedRecoveryIssue({
        createdAt,
        failure: { kind: 'call-failed', code: 'ETIMEDOUT', message: 'Review call failed.' },
      }),
    );

    expect(halt.message).toContain(
      '\nContinue with: splitbrief continue s-1 --project /project --action retry --json',
    );
    expect(halt.resumeCommand).toBe(
      'splitbrief continue s-1 --project /project --action retry --json',
    );
  });
});

it('prints the attributed diagnostic from a signed-out halt in plain mode', () => {
  const diagnostic = 'OpenAI Codex CLI reported: Please run /login';
  const state = {
    ...createInitialState('Add a probe'),
    pendingRecovery: makeRecoveryIssue({
      reason: 'runner-unauthenticated',
      message: 'Signed out of OpenAI Codex CLI.',
      details: ['OpenAI Codex CLI reported: Please run\n/login', 'no fallback set'],
      facts: { providerMessage: 'Please run /login' },
    }),
  };

  expect(() =>
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      reviewNone: false,
      state,
      sessionId: 's-1',
      plain: true,
    }),
  ).toThrow(`Signed out of OpenAI Codex CLI.\n${diagnostic}\nRecommended:`);
});

it('prints the attributed diagnostic after a usage-limit hint in plain mode', () => {
  const state = {
    ...createInitialState('Add a probe'),
    pendingRecovery: makeRecoveryIssue({
      reason: 'runner-usage-limit',
      message: 'Custom Shell hit its usage limit.',
      details: ['Custom Shell reported: HTTP 429 Too Many Requests.\nDaily quota exhausted.'],
    }),
  };

  expect(() =>
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      reviewNone: false,
      state,
      sessionId: 's-1',
      plain: true,
    }),
  ).toThrow(
    'Custom Shell hit its usage limit.\nCustom Shell reported: HTTP 429 Too Many Requests.\nRecommended:',
  );
});

it('masks a key in the first line of the sign-in diagnostic', () => {
  const key = `sk-ant-api03-${'a'.repeat(40)}`;
  const remedy = 'Ask the organization owner to renew access.';
  const issue = buildSeatDownIssue({
    seat: 'plan',
    runner: { kind: 'shell', command: 'provider' },
    classification: { class: 'account', cause: 'auth' },
    phase: 'planning',
    words: `HTTP 401. Key ${key} was refused.\n${remedy}`,
    createdAt: '2026-11-21T10:00:00Z',
  });
  const state = { ...createInitialState('Add a probe'), pendingRecovery: issue };

  let stderr = '';
  try {
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      plain: false,
      reviewNone: false,
      state,
      sessionId: 's-1',
      writeRecord: vi.fn(),
    });
  } catch (error) {
    stderr = error instanceof Error ? error.message : '';
  }
  const panel = formatRecoveryPrompt(issue);

  for (const surface of [stderr, panel]) {
    expect(surface).toContain('Key sk-ant-***REDACTED*** was refused.');
    expect(surface).not.toContain(key);
    expect(surface).not.toContain(remedy);
  }
});
