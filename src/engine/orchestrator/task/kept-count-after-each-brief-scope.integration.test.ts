import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { makeCallbacks, makePlanner, TEST_SINKS } from '#testing/helpers/orchestrator-factories.js';
import { readStopMenuInput, resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { runTrackedWorkflow, settleTrackedWorkflows } from '#testing/helpers/tracked-workflow.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  guidanceConsult,
  planFromTasks,
  typedCallPlanAndConsult,
} from '#testing/helpers/typed-planner.js';
import { markHooksConfigTrusted } from '../../../core/hooks/trust.js';
import type { ConsultAnswer } from '../../../core/schemas/consult.js';
import type { HooksConfig } from '../../../core/schemas/hooks.js';
import { loadState } from '../../../core/state/persistence.js';
import { addTuiEvent } from '../../../features/workflow/tui-sink.js';
import { processError } from '../../../lib/process/errors.js';
import * as hookProcess from '../../../lib/process/spawn/progress.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { abortError } from '../../../utils/abort.js';
import { createChangeDetector } from '../../change-detection.js';
import { createEventBus } from '../../events/bus.js';
import { createImplementerBase } from '../../implementers/pipeline/run.js';
import type { Implementer } from '../../implementers/types.js';
import type { Planner } from '../../planners/types.js';
import { keptBriefFiles } from '../kept-work.js';
import { createImplementerPublisher } from '../publish/runner.js';

type Mode = 'checkout' | 'worktree';

/**
 * Each restore scope of a brief: the scope writes `src/b.ts`, which no other step of the row
 * writes, and the user reads the Stop options when the next step starts. The formatter also
 * rewrites a file outside the files it was given, after the BUILD call changed `src/a.ts`.
 */
interface Row {
  readonly scope:
    | 'the BUILD call'
    | 'the retry'
    | 'the formatter'
    | 'the pre_validation hook'
    | 'a check command'
    | 'the check of a consult verify after a retry';
  /** The brief's files that stay after the scope, in the order the brief declares them. */
  readonly stays: readonly string[];
}

const ROWS: readonly Row[] = [
  { scope: 'the BUILD call', stays: ['src/b.ts'] },
  { scope: 'the retry', stays: ['src/b.ts'] },
  { scope: 'the formatter', stays: ['src/a.ts', 'src/b.ts'] },
  { scope: 'the pre_validation hook', stays: ['src/b.ts'] },
  { scope: 'a check command', stays: ['src/b.ts'] },
  { scope: 'the check of a consult verify after a retry', stays: ['src/b.ts'] },
];

const SEED = { 'README.md': '# test\n', 'package.json': '{}\n', 'src/a.ts': 'one\n' } as const;
const BRIEF = makeTask({
  id: 'T001',
  title: 'Original brief',
  action: 'modify',
  suggestedFiles: ['src/a.ts', 'src/b.ts'],
  scope: { inBounds: ['src/a.ts', 'src/b.ts'] },
  criteria: [],
  checks: [
    { id: 'K1', kind: 'cmd', value: 'tsc --noEmit' },
    { id: 'K2', kind: 'cmd', value: 'tsc --noEmit -p tsconfig.json' },
  ],
});
const VERIFY: ConsultAnswer = {
  answer: {
    diagnosis: 'The red may predate',
    action: 'verify',
    checkIds: ['K1'],
    reason: 'Run K1',
  },
};
const HOOK = { command: 'node', args: ['-e', ''], timeout_ms: 30_000, on_failure: 'warn' } as const;

const dirs: string[] = [];
let trustHome: ReturnType<typeof useTrustHome>;
beforeEach(() => {
  trustHome = useTrustHome('kept-count-scope-home-');
});
afterEach(async () => {
  await settleTrackedWorkflows();
  vi.restoreAllMocks();
  resetAllStores();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
  trustHome.restore();
});

function write(dir: string, file: string, content: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
}

/**
 * Runs the brief until the step after the row's scope starts. `afterScope` is the count the
 * scope published; `shown` is the count the Stop options read when the next step starts; `stays`
 * is the brief's files that stay, read from the stored run.
 */
async function runCell(row: Row, mode: Mode) {
  const { scope } = row;
  const ref = setupGitSessionProject({
    prefix: 'kept-count-scope-',
    sessionId: 'kept-count-scope-sid',
    files: scope === 'the formatter' ? { ...SEED, 'biome.json': '{}\n' } : SEED,
  });
  dirs.push(ref.projectDir);
  const hooks: HooksConfig | undefined =
    scope === 'the pre_validation hook'
      ? { pre_validation: [{ ...HOOK, args: [...HOOK.args] }] }
      : undefined;
  if (hooks !== undefined) markHooksConfigTrusted(ref.projectDir, hooks, 'loaded');
  const config = makeNoValidationConfig({
    workflow: { approve: 'none', isolation: mode === 'checkout' ? 'none' : 'worktree' },
    ...(hooks !== undefined && { hooks }),
  });
  const controller = new AbortController();
  const bus = createEventBus();
  let armed = false;
  let afterScope: number | null | undefined;
  bus.subscribe((event) => {
    if (!armed || event.type !== 'task_writes_recorded') return;
    armed = false;
    afterScope = event.briefKept ?? null;
  });
  let read: { shown: number | null; stays: string[] } | undefined;
  const readAndStop = async (): Promise<never> => {
    const shown = readStopMenuInput().view.briefKept;
    const state = loadState(ref);
    if (state === null) throw new Error('the run saved no state');
    const codeDir = mode === 'checkout' ? ref.projectDir : state.workspace?.path;
    if (codeDir === undefined) throw new Error('the worktree run opened no workspace');
    read = {
      shown,
      stays: await keptBriefFiles(
        codeDir,
        state,
        {
          kind: 'brief',
          taskId: BRIEF.id,
          attempt: state.attempt,
        },
        ref,
      ),
    };
    controller.abort();
    throw abortError(controller.signal);
  };
  let verifyAnswered = false;
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (command, args, options) => {
    const cwd = options?.cwd ?? ref.projectDir;
    if (command === 'npx' && scope === 'the formatter') {
      armed = true;
      write(cwd, 'src/b.ts', 'formatted\n');
    }
    if (command !== 'tsc' || read !== undefined) return { stdout: '', stderr: '', code: 0 };
    const k1 = !args.includes('-p');
    if (k1 && scope === 'a check command') {
      armed = true;
      write(cwd, 'src/b.ts', 'fixed by K1\n');
      return { stdout: '', stderr: '', code: 0 };
    }
    if (scope === 'the check of a consult verify after a retry' && verifyAnswered) {
      if (k1) {
        armed = true;
        write(cwd, 'src/b.ts', 'rewritten by the verify check\n');
        throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'still red', output: '' });
      }
      return { stdout: '', stderr: '', code: 0 };
    }
    if (scope === 'a check command' ? k1 : !k1) return { stdout: '', stderr: '', code: 0 };
    return readAndStop();
  });
  const spawnHook = hookProcess.spawnWithTimeout;
  vi.spyOn(hookProcess, 'spawnWithTimeout').mockImplementation((opts) => {
    if (hooks !== undefined && opts.command === HOOK.command) {
      armed = true;
      write(loadState(ref)?.workspace?.path ?? ref.projectDir, 'src/b.ts', 'hook\n');
    }
    return spawnHook(opts);
  });
  let calls = 0;
  const build = createImplementerBase({
    extractsCode: false,
    detectChanges: createChangeDetector('Kept count BUILD'),
    publisher: createImplementerPublisher(bus),
    invoke: async ({ projectDir, signal }) => {
      if (signal?.aborted) throw abortError(signal);
      calls += 1;
      if (calls === 1 && scope === 'the BUILD call') {
        armed = true;
        write(projectDir, 'src/b.ts', 'call 1\n');
      }
      if (calls === 1 && scope === 'the formatter') write(projectDir, 'src/a.ts', 'call 1\n');
      if (calls === 2 && scope === 'the retry') {
        armed = true;
        write(projectDir, 'src/b.ts', 'retry\n');
      }
      return makeRunnerCallResult({ status: 'completed', text: `call ${calls}` });
    },
  });
  const allowsNoChange = scope === 'the pre_validation hook' || scope === 'a check command';
  const implementer: Implementer = {
    ...build,
    implement: (opts) => build.implement(allowsNoChange ? { ...opts, allowNoChange: true } : opts),
  };
  const consults: ConsultAnswer[] =
    scope === 'the retry'
      ? [guidanceConsult()]
      : scope === 'the check of a consult verify after a retry'
        ? [guidanceConsult(), VERIFY]
        : [];
  const planned = typedCallPlanAndConsult(
    () => planFromTasks([BRIEF]),
    () => {
      const answer = consults.shift();
      if (answer === undefined) throw new Error('Planner call failed');
      if (answer === VERIFY) verifyAnswered = true;
      return answer;
    },
  );
  const planner: Planner = makePlanner({
    typedCall: (ctx) => {
      const call = planned(ctx);
      return {
        ...call,
        invoke: async (input) =>
          input.prompt.includes('# Consult') && consults.length === 0 && verifyAnswered
            ? readAndStop()
            : call.invoke(input),
      };
    },
  });
  await runTrackedWorkflow({
    prepared: makePreparedExecution({ ...ref, feature: 'count what stays', config }),
    sinks: TEST_SINKS,
    callbacks: makeCallbacks().callbacks,
    signal: controller.signal,
    eventBus: bus,
    savedState: undefined,
    _eventSink: addTuiEvent,
    _planner: planner,
    _implementer: implementer,
  });
  if (read === undefined) throw new Error(`the run never reached the step after ${scope}`);
  return { afterScope, ...read };
}

describe.each(['checkout', 'worktree'] as const)(
  'the brief kept count right after each restore scope of a brief · %s',
  (mode) => {
    it.each(ROWS.map((row) => [row.scope, row] as const))(
      'equals the stored files that stay after %s',
      async (_scope, row) => {
        const counted = await runCell(row, mode);

        expect(counted).toEqual({
          afterScope: row.stays.length,
          shown: row.stays.length,
          stays: row.stays,
        });
      },
    );
  },
);
