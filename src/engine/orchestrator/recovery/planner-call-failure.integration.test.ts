import { realpathSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { installClaudeShim } from '#testing/helpers/claude-cli-shim.js';
import { invokeTestClaude } from '#testing/helpers/claude-planner-steer-test-invoke.js';
import { prependPath } from '#testing/helpers/command-shim.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';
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
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { DEFAULT_PROCESS_OUTPUT_MAX_BYTES } from '../../../lib/process/spawn/types.js';
import { errorOutput } from '../../implementers/pipeline/call-result.js';
import { requestConsult } from '../consult/request.js';
import { handlePlanningFailure } from '../planning/failure.js';
import { publishReviewFailure } from '../review/failure.js';
import { haltVerdictlessReview } from '../review/loop/halts.js';
import { handleTaskPlannerCallFailure } from '../task/planner-failure.js';

isolateCliPathPerTest();

const LIMIT_LINE = "Error: You've hit your usage limit. Your limit resets at 3pm.";
const RETRY_AFTER_LINE = 'Error: HTTP 429 Too Many Requests. Retry-After: 172800';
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
  prompt = 'q',
): Promise<unknown> {
  return requestTyped({
    prompt,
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

describe('a two-day reset on the last stdout line of a command seat', () => {
  async function failedCallWithPromptOutput(
    promptLine: string,
    stdoutScript: string,
  ): Promise<unknown> {
    const config = makeConfig({
      planner: {
        kind: 'shell',
        command: process.execPath,
        args: [
          '--input-type=module',
          '-e',
          `import { readFileSync } from 'node:fs';
           const line = readFileSync(0, 'utf8').split('\\n').find(
             (line) => line.endsWith(${JSON.stringify(RETRY_AFTER_LINE)}),
           );
           if (line === undefined) throw new Error('The request line is missing from stdin');
           ${stdoutScript}
           process.exitCode = 1;`,
        ],
      },
    });
    const err = await failedTypedCall(
      createCommandPlanner(config, 'shell', executableReceipt()),
      'planner',
      projectDir,
      `Example refusal:\n${promptLine}\nExplain what this means.`,
    );
    expect(err).toMatchObject({ kind: 'process-output', data: { code: 1, stderr: '' } });
    return err;
  }

  it('ignores a prompt echo followed by a standalone ANSI reset', async () => {
    const err = await failedCallWithPromptOutput(
      RETRY_AFTER_LINE,
      `process.stdout.write(line + '\\n\\u001b[0m\\n');`,
    );
    expect(errorOutput(err)).toBe(`${RETRY_AFTER_LINE}\n\n`);
    const now = new Date('2026-10-22T14:55:00Z');
    expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toBeUndefined();
  });

  it('ignores a prompt echo after carriage-return progress and before a standalone ANSI reset', async () => {
    const err = await failedCallWithPromptOutput(
      RETRY_AFTER_LINE,
      `process.stdout.write('Working…\\r' + line + '\\r\\n\\u001b[0m\\n');`,
    );
    expect(errorOutput(err)).toBe(`Working…\n${RETRY_AFTER_LINE}\n\n`);
    const now = new Date('2026-10-22T14:55:00Z');
    expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toBeUndefined();
  });

  it.each([
    ['ignores a prompt echo whose line exceeds the retained stdout tail', '', undefined],
    [
      'keeps a wrapper reset when only the retained suffix matches a prompt line',
      'Wrapper: ',
      new Date('2026-10-24T14:55:00Z'),
    ],
  ] as const)('%s', async (_, wrapperPrefix, expectedReset) => {
    const truncationMarker = '\n[... output truncated ...]\n';
    const tailBytes = Math.ceil((DEFAULT_PROCESS_OUTPUT_MAX_BYTES - truncationMarker.length) / 2);
    const suffix = ' '.repeat(tailBytes - RETRY_AFTER_LINE.length) + RETRY_AFTER_LINE;
    const prefix = 'Diagnostic: '.repeat(2_000);
    const err = await failedCallWithPromptOutput(
      wrapperPrefix ? suffix : prefix + suffix,
      `process.stdout.write('Working on request. '.repeat(28_000) + '\\n');
       process.stdout.write(${JSON.stringify(wrapperPrefix ? wrapperPrefix + prefix : '')} + line);`,
    );

    const output = errorOutput(err);
    expect(output).toContain(truncationMarker);
    expect(output.split('\n').at(-1) === suffix).toBe(true);
    const now = new Date('2026-10-22T14:55:00Z');
    expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toEqual(expectedReset);
  });

  it.each([
    ['shell', 'planner', 'plan'],
    ['agent', 'reviewer', 'review'],
  ] as const)('ignores a line the %s %s echoes from its prompt', async (kind, seat, swap) => {
    const line = `  ${RETRY_AFTER_LINE}  `;
    const config = seatConfig(kind, [line, '']);
    const err = await failedTypedCall(
      createCommandPlanner(config, kind, BASH_EXECUTABLE),
      seat,
      projectDir,
      `Example refusal:\r\n${line}\r\nExplain what this means.`,
    );

    const now = new Date('2026-10-22T14:55:00Z');
    expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toBeUndefined();
    expect(
      diagnosePlannerCallFailure({ err, label: 'Call failed', runner: config.planner, seat: swap }),
    ).toMatchObject({ failure: 'call-failed', resetsAt: null });
  });

  it('keeps the full reset when a wrapper prints a line different from the prompt', async () => {
    const config = seatConfig('shell', [RETRY_AFTER_LINE]);
    const err = await failedTypedCall(
      createCommandPlanner(config, 'shell', BASH_EXECUTABLE),
      'planner',
      projectDir,
      `Example refusal:\n  ${RETRY_AFTER_LINE}\nExplain what this means.`,
    );

    const now = new Date('2026-10-22T14:55:00Z');
    expect(seatResetWaitDeadline(seatFailureFromError(err), now)).toEqual(
      new Date('2026-10-24T14:55:00Z'),
    );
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
