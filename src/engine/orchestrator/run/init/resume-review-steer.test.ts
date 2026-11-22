import { afterEach, expect, it } from 'vitest';
import { dirs, setupProjectDir } from '#testing/helpers/continuation.js';
import { makeCallbacks, TEST_SINKS } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { createInitialState } from '../../../../core/state/machine.js';
import { loadState } from '../../../../core/state/persistence.js';
import { plainUserMessage } from '../../../../core/types/user-input.js';
import { createEventBus } from '../../../events/bus.js';
import { createJsonlSink } from '../../../events/sinks/jsonl.js';
import { withContinuationLoop } from '../../continuation/loop.js';
import { parkStoppedRun } from '../../state-ops/halts.js';
import { resumeContinuation } from './resume-repair.js';

afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

it('review F1: an empty Resume restores the instruction for the interrupted REVIEW step', async () => {
  const ref = setupProjectDir();
  const step = { kind: 'review', cycle: 0 } as const;
  const instruction = plainUserMessage('Check the exported greeting signature.');
  const bus = createEventBus();
  bus.subscribe(createJsonlSink(ref));
  const workflow = new AbortController();
  let state: WorkflowState = { ...createInitialState('greeting'), phase: 'final-review' };
  let interrupt: (() => void) | null = null;
  const { callbacks } = makeCallbacks({ onContinuationNeeded: async () => instruction });

  const review = withContinuationLoop({
    ctx: {
      ...ref,
      bus,
      callbacks,
      signal: workflow.signal,
      sinks: {
        ...TEST_SINKS,
        setAbortHandler: (handler) => {
          interrupt = handler;
        },
      },
    },
    step,
    state,
    onStateChange: (next) => {
      state = next;
    },
    body: async ({ steerInput, signal }) => {
      if (steerInput === undefined) interrupt?.();
      else workflow.abort();
      signal.throwIfAborted();
    },
  });
  await expect(review).rejects.toHaveProperty('name', 'AbortError');
  await parkStoppedRun({ ...ref, bus }, state, false);
  const saved = loadState(ref);
  if (saved?.interruptedStep?.step.kind !== 'review') throw new Error('Expected a parked REVIEW');
  const resumed = await resumeContinuation({
    ref,
    state: saved,
    steer: undefined,
    reviewNone: false,
  });
  expect(resumed.take(step)?.steer?.text).toBe(instruction.text);
});
