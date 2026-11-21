import { realpathSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { installClaudeShim } from '#testing/helpers/claude-cli-shim.js';
import { invokeTestClaude } from '#testing/helpers/claude-planner-steer-test-invoke.js';
import { prependPath } from '#testing/helpers/command-shim.js';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createCommandPlanner } from '../../planners/command-invoke.js';
import { requestTyped } from '../../runners/typed-output.js';
import { seatResetWaitDeadline } from '../escalation/seat/wait.js';
import { seatFailureFromError } from '../escalation/seat/call.js';
import { diagnosePlannerCallFailure } from './planner-call-failure.js';

import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { loadState, saveState } from '../../../core/state/persistence.js';
import { requestConsult } from '../consult/request.js';
import { handlePlanningFailure } from '../planning/failure.js';
import { publishReviewFailure } from '../review/failure.js';
import { haltVerdictlessReview } from '../review/loop/halts.js';
import { handleTaskPlannerCallFailure } from '../task/planner-failure.js';

const LIMIT_LINE = "Error: You've hit your usage limit. Your limit resets at 3pm.";
const BASH_EXECUTABLE = executableReceipt('/bin/bash');

let projectDir: string;

beforeEach(() => {
  projectDir = createTempDir('planner-call-failure-stdout');
});

afterEach(() => {
  cleanupTempDir(projectDir);
  cleanupTaskProjects();
});

const stderrProgress = 'Checking the workspace index.\n'.repeat(170);

function seatConfig(kind: 'shell' | 'agent', stdout: readonly string[]) {
  const script = [
    'cat >/dev/null',
    ...stdout.map((line) => `echo ${JSON.stringify(line)}`),
    'exit 1',
  ];
  return makeConfig({ planner: { kind, command: 'bash', args: ['-c', script.join('; ')] } });
}

function lateFailureConfig(kind: 'shell' | 'agent', diagnostic: string) {
  return makeConfig({
    planner: {
      kind,
      command: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        `for await (const chunk of process.stdin) void chunk;
         process.stderr.write(${JSON.stringify(stderrProgress + diagnostic)});
         process.exitCode = 1;`,
      ],
    },
  });
}

async function failedCall(
  kind: 'shell' | 'agent',
  seat: 'planner' | 'reviewer',
  stdout: readonly string[],
) {
  const config = seatConfig(kind, stdout);
  const planner = createCommandPlanner(config, kind, BASH_EXECUTABLE);
  const err = await failedTypedCall(planner, seat, projectDir);
  return { err, runner: config.planner };
}

async function failedTypedCall(
  planner: ReturnType<typeof createCommandPlanner>,
  seat: 'planner' | 'reviewer',
  dir: string,
): Promise<unknown> {
  return requestTyped({
    prompt: 'q',
    schema: z.object({ answer: z.string() }),
    jsonSchema: { type: 'object' },
    schemaName: 'probe',
    call: planner.typedCall({ projectDir: dir, callbacks: { onOutput: vi.fn() }, seat }),
  }).then(
    () => {
      throw new Error('the seat call resolved');
    },
    (thrown: unknown) => thrown,
  );
}

describe('diagnosePlannerCallFailure — a limit a seat prints only on stdout', () => {
  it.each([
    ['shell', 'planner', 'plan', 'Planning failed'],
    ['agent', 'reviewer', 'review', 'Review failed'],
  ] as const)(
    'the %s %s seat halts on its usage limit with the reset',
    async (kind, seat, swap, label) => {
      const { err, runner } = await failedCall(kind, seat, ['working…', LIMIT_LINE]);

      const diagnosis = diagnosePlannerCallFailure({ err, label, runner, seat: swap });

      expect(diagnosis.failure).toBe('usage-limit');
      expect(diagnosis.words).toBe(LIMIT_LINE);
      expect([diagnosis.resetsAt?.getHours(), diagnosis.resetsAt?.getMinutes()]).toEqual([15, 0]);
    },
  );

  it.each([
    ['a limit phrase above an ordinary last line', [LIMIT_LINE, 'done']],
    ['a last line of prose that names a limit', ['The file is within the size limit']],
  ])('keeps an ordinary failed call on %s', async (_, stdout) => {
    const { err, runner } = await failedCall('shell', 'planner', stdout);

    const diagnosis = diagnosePlannerCallFailure({
      err,
      label: 'Planning failed',
      runner,
      seat: 'plan',
    });

    expect(diagnosis.failure).toBe('call-failed');
    expect(diagnosis.message).toBe('Planning failed: bash exited with code 1');
  });
});

describe('diagnosePlannerCallFailure — a failed call whose model last named a limit', () => {
  it('keeps a claude-code planner stream that ends without a result as a failed call', async () => {
    const shimDir = createTempDir('planner-call-failure-claude');
    const restorePath = prependPath(shimDir);
    try {
      const prose =
        'The new handler returns HTTP 429 Too Many Requests once the usage limit is hit.';
      installClaudeShim(shimDir, [
        '{"type":"system","session_id":"s1"}',
        JSON.stringify({
          type: 'assistant',
          message: { id: 'm1', content: [{ type: 'text', text: prose }] },
        }),
      ]);
      const path = realpathSync(`${shimDir}/claude`);
      const { dev, ino, size, mtimeMs } = statSync(path);
      const err = await invokeTestClaude({
        prompt: 'p',
        projectDir,
        onOutput: vi.fn(),
        executable: { path, fingerprint: { dev, ino, size, mtimeMs } },
      }).then(
        () => {
          throw new Error('the seat call resolved');
        },
        (thrown: unknown) => thrown,
      );
      const runner = makeConfig({
        planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
      }).planner;

      const diagnosis = diagnosePlannerCallFailure({
        err,
        label: 'Planning failed',
        runner,
        seat: 'plan',
      });

      expect(err).toMatchObject({ kind: 'runner-call-failed', data: { output: prose } });
      expect(diagnosis.failure).toBe('call-failed');
      expect(diagnosis.seatDown).toBeUndefined();
    } finally {
      restorePath();
      cleanupTempDir(shimDir);
    }
  });
});

describe('seatFailureFromError — a consult whose seat prints its limit only on stdout', () => {
  it('waits for the reset the stdout line names', async () => {
    const { err } = await failedCall('shell', 'planner', [LIMIT_LINE]);
    const now = new Date(2026, 9, 22, 14, 55);

    const deadline = seatResetWaitDeadline(seatFailureFromError(err), now);

    expect(deadline).toEqual(new Date(2026, 9, 22, 15, 0));
  });
});

describe.each(['shell', 'agent'] as const)('late refusals from a %s seat', (kind) => {
  it.each(['PLAN', 'consult', 'REVIEW', 'inherited REVIEW'] as const)(
    'routes a late refusal on %s to the failing seat',
    async (route) => {
      const ref = setupTaskProject();
      const late = lateFailureConfig(kind, 'Error: not logged in\n');
      const review = route === 'REVIEW' || route === 'inherited REVIEW';
      const config =
        route === 'REVIEW'
          ? { ...late, planner: makeConfig().planner, reviewer: late.planner }
          : late;
      const seat = createCommandPlanner(late, kind, executableReceipt());
      const wctx = makeTaskWorkflowContext({
        ...ref,
        config,
        ...(route === 'consult' && { planner: seat }),
        ...(review && { reviewer: seat }),
      });
      const task = makeTask({ status: 'in_progress' });
      const state =
        route === 'PLAN'
          ? transition(createInitialState('feature'), { type: 'START' })
          : makeImplState([task], review ? { phase: 'final-review' } : undefined);
      saveState(ref, state);

      if (route === 'consult') {
        const err = await requestConsult(
          { ...wctx, state },
          {
            task,
            reason: 'failed',
            failingOutput: 'validation failed',
          },
        ).then(
          (outcome) => {
            if ('error' in outcome) return outcome.error;
            throw new Error('Expected the consult to fail');
          },
          (failure: unknown) => failure,
        );
        await handleTaskPlannerCallFailure({
          wctx,
          task,
          state,
          err,
          label: 'Planner consult failed',
          setTrackedState: vi.fn(),
        });
      } else {
        const err = await failedTypedCall(seat, review ? 'reviewer' : 'planner', ref.projectDir);
        if (review) {
          const failure = publishReviewFailure({
            ...wctx,
            err,
            named: undefined,
            sent: { text: 'q', suffix: '' },
            review: { scope: 'final' },
            phase: state.phase,
          });
          await haltVerdictlessReview({
            wctx,
            state,
            setTrackedState: vi.fn(),
            review: {
              state,
              verdict: null,
              fixWork: null,
              reviewText: '',
              reviewStatus: 'failed',
              failure,
            },
          });
        } else {
          await handlePlanningFailure({ ...ref, wctx, state, err });
        }
      }

      const issue = loadState(ref)?.pendingRecovery;
      expect(issue).toMatchObject({
        reason: 'runner-unauthenticated',
        seat: review ? 'review' : 'plan',
        facts: { providerMessage: expect.stringContaining('Error: not logged in') },
      });
      if (route === 'inherited REVIEW') {
        expect(issue?.details).toContain(
          'REVIEW = PLAN. Switching here gives REVIEW its own seat.',
        );
      }
    },
  );
});

it.each([0, 1])(
  'keeps a real reset on the next stderr line with %i blank lines',
  async (blankLines) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 22, 14, 55));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const config = lateFailureConfig(
      'shell',
      `usage limit reached\n${'\n'.repeat(blankLines)}resets at 3pm\n`,
    );
    const planner = createCommandPlanner(config, 'shell', executableReceipt());
    const err = await failedTypedCall(planner, 'planner', projectDir);
    const diagnosis = diagnosePlannerCallFailure({
      err,
      label: 'Planning failed',
      runner: config.planner,
      seat: 'plan',
    });

    expect(diagnosis.failure).toBe('usage-limit');
    expect(diagnosis.resetsAt).toEqual(new Date(2026, 9, 22, 15, 0));
  },
);

it('keeps the last stdout refusal when stderr has no diagnosis', async () => {
  const { err, runner } = await failedCall('shell', 'planner', ['Working', 'Error: not logged in']);
  const diagnosis = diagnosePlannerCallFailure({
    err,
    label: 'Planning failed',
    runner,
    seat: 'plan',
  });

  expect(diagnosis.failure).toBe('unauthenticated');
  expect(diagnosis.words).toBe('Error: not logged in');
});
