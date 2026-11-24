import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { clearAllHandlers } from '../../../src/features/workflow/run-requests/registry.js';
import { createReviewInputHandler } from '../../../src/features/workflow/review-gate/input-handler.js';
import type { UseInputModeResult } from '../../../src/features/workflow/hooks/use-input-mode.js';
import { configStore } from '../../../src/stores/project/config.js';
import { controlsStore } from '../../../src/stores/ui/controls.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { runViewStore } from '../../../src/stores/workflow/run-view.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';

/** The run's first workspace snapshot waits here until the test has read the screen. */
const gate = vi.hoisted(() => ({
  calls: 0,
  reached: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
}));

vi.mock('../../../src/engine/snapshots/create.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/engine/snapshots/create.js')>();
  return {
    ...actual,
    createSnapshot: async (...args: Parameters<typeof actual.createSnapshot>) => {
      gate.calls += 1;
      if (gate.calls === 1) {
        gate.reached.resolve();
        await gate.release.promise;
      }
      return actual.createSnapshot(...args);
    },
  };
});

const dirs: string[] = [];

beforeEach(() => {
  resetAllStores();
});

afterEach(() => {
  clearAllHandlers();
  resetAllStores();
  while (dirs.length > 0) cleanupTempDir(dirs.pop() as string);
});

function normalInputMode(): UseInputModeResult {
  controlsStore.setInputMode('normal');
  return {
    mode: 'normal',
    hint: '',
    questionEpoch: 0,
    setReviewMode: vi.fn<UseInputModeResult['setReviewMode']>(),
    setQuestionMode: vi.fn<UseInputModeResult['setQuestionMode']>(),
    resolve: vi.fn(),
    resetMode: vi.fn(),
  };
}

describe('who reads a message typed as a fresh run starts', { timeout: 60_000 }, () => {
  it('review F1: the screen shows PLAN running before the run says who reads a message', async () => {
    const projectDir = createTempDir('queue-reader-run-start');
    dirs.push(projectDir);
    createTestGitRepo(projectDir);
    const ref = { projectDir, sessionId: 'sess-queue-reader-start' };
    const feature = 'a greeting';
    const config = makeNoValidationConfig({ workflow: { approve: 'none', isolation: 'none' } });
    configStore.__testReset({ config, projectDir });
    const bus = createEventBus();
    bus.subscribe(addEvent);
    const stop = new AbortController();
    const running = runWorkflow({
      prepared: makePreparedExecution({ ...ref, feature, config }),
      callbacks: makeCallbacks().callbacks,
      sinks: TEST_SINKS,
      eventBus: bus,
      signal: stop.signal,
      _planner: makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([makeTask({ id: 'T001' })]),
          (prompt) => passingReviewVerdict(prompt),
        ),
      }),
      _implementer: makeImplementer(),
    });
    await gate.reached.promise;

    // A fresh run starts from an empty screen; the user sends a message as PLAN starts.
    const { phase, messageReader } = runViewStore.get();
    await createReviewInputHandler(normalInputMode()).handleInput(
      plainUserMessage('keep it short'),
    );
    const feedback = feedbackStore.get().message;
    stop.abort();
    gate.release.resolve();
    await running;

    expect({ phase, messageReader, feedback }).toEqual({
      phase: 'planning',
      messageReader: { seat: 'plan' },
      feedback: expect.not.stringContaining('The review takes no message'),
    });
  });
});
