import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../../src/core/schemas/task.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import type { EngineEvent, EventBus } from '../../../src/engine/events/types.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { WorkflowFooter } from '../../../src/features/workflow/components/chrome.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { hydrateFromState } from '../../../src/stores/workflow/actions/hydrate.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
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

/** The step the run waits on: `hold` is the point and its visit. */
const control = vi.hoisted(() => {
  const visits = new Map<string, number>();
  const self = {
    hold: '',
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    reset(hold: string) {
      visits.clear();
      self.hold = hold;
      self.reached = Promise.withResolvers<void>();
      self.release = Promise.withResolvers<void>();
    },
    async at(point: string) {
      const visit = (visits.get(point) ?? 0) + 1;
      visits.set(point, visit);
      if (`${point}:${visit}` !== self.hold) return;
      self.reached.resolve();
      await self.release.promise;
    },
  };
  return self;
});

const VIEWPORT = { cols: 120, rows: 40 };

const dirs: string[] = [];

beforeEach(() => {
  forceUnicodeGlyphs();
  resetAllStores();
  terminalSizeStore.__testReset({ cols: VIEWPORT.cols, rows: VIEWPORT.rows, isSmall: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAllStores();
  while (dirs.length > 0) cleanupTempDir(dirs.pop() as string);
});

async function composerLine(): Promise<string> {
  const ui = renderFeature(
    <WorkflowFooter
      handleInput={() => {}}
      onRuntimeCommand={() => {}}
      commands={[]}
      mode="normal"
      inputHint=""
      questionEpoch={0}
      disabled={false}
    />,
    VIEWPORT,
  );
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  ui.unmount();
  return frame.split('\n').find((line) => line.includes('Message ')) ?? frame;
}

function liveBus(events: EngineEvent[]): EventBus {
  const bus = createEventBus();
  bus.subscribe((event) => events.push(event));
  bus.subscribe(addEvent);
  return bus;
}

describe('review fxpr-explore: who reads a message typed while a worktree run continues a stopped brief', () => {
  it('review F1: names BUILD on T001, read when its call starts, while the continue checks its PLAN tool', {
    timeout: 120_000,
  }, async () => {
    const projectDir = createTempDir('queue-reader-stopped-workspace');
    dirs.push(projectDir);
    createTestGitRepo(projectDir);
    const ref = { projectDir, sessionId: 'sess-queue-reader-stopped-workspace' };
    const feature = 'a greeting and a farewell';
    const config = makeNoValidationConfig({
      validation: { testCommand: 'node --test' },
      workflow: { approve: 'none', isolation: 'worktree' },
    });
    const tasks: Task[] = [
      makeTask({ id: 'T001', title: 'Add the greeting', suggestedFiles: ['src/greet.mjs'] }),
      makeTask({
        id: 'T002',
        title: 'Add the farewell',
        suggestedFiles: ['src/farewell.mjs'],
        dependsOn: ['T001'],
      }),
    ];
    const planner = makePlanner({
      // The PLAN seat's availability probe, which an API seat answers with a model-list request.
      isAvailable: vi.fn(async () => {
        await control.at('planner-available');
        return true;
      }),
      typedCall: vi.fn(
        typedCallPlanAndReview(
          () => planFromTasks(tasks),
          (prompt) => passingReviewVerdict(prompt),
        ),
      ),
    });
    const stop = new AbortController();
    let stopped = false;
    const events: EngineEvent[] = [];
    const implementer = makeImplementer({
      implement: vi.fn(async (opts) => {
        // The user stops the run during T001's first BUILD call.
        if (!stopped) {
          stopped = true;
          stop.abort();
        }
        mkdirSync(join(opts.projectDir, 'src'), { recursive: true });
        for (const file of opts.task.suggestedFiles) {
          writeFileSync(join(opts.projectDir, file), 'export const words = "hello";\n');
        }
        return { success: true, output: 'written', usage: { inputTokens: 10, outputTokens: 5 } };
      }),
    });
    configStore.__testReset({ config, projectDir });
    routerStore.init({
      screen: 'workflow',
      run: makeRunRecord(),
      execution: {
        kind: 'local',
        prepared: makePreparedExecution({ ...ref, feature, config, gates: () => [] }),
      },
    });
    const run = (bus: EventBus, signal?: AbortSignal) => {
      const saved = loadState(ref) ?? undefined;
      return runWorkflow({
        prepared: makePreparedExecution({ ...ref, feature, config, resumeState: saved }),
        savedState: saved,
        callbacks: makeCallbacks().callbacks,
        sinks: TEST_SINKS,
        eventBus: bus,
        signal,
        _planner: planner,
        _implementer: implementer,
      });
    };

    control.reset('');
    await run(liveBus(events), stop.signal);
    const saved = loadState(ref);
    if (saved === null) throw new Error('No saved state');
    expect({
      status: saved.tasks[0]?.status,
      cut: saved.interruptedStep?.cut,
      dispatched: saved.dispatchedTaskId,
      workspace: saved.workspace !== undefined,
    }).toEqual({ status: 'in_progress', cut: 'mid-step', dispatched: 'T001', workspace: true });

    // The user continues the run at rest: the screen lays the saved state over its stores.
    hydrateFromState(saved, false);

    control.reset('planner-available:1');
    const running = run(liveBus(events));
    await Promise.race([
      control.reached.promise,
      running.then(() => {
        const seen = events.map((event) => event.type).join(' ');
        throw new Error(`The run ended before the PLAN tool probe: ${seen}`);
      }),
    ]);

    const composer = await composerLine();
    const reader = events.findLast((event) => event.type === 'queue_reader');
    control.release.resolve();
    await running;

    expect({ composer, reader }).toEqual({
      composer: expect.stringContaining('Message BUILD on T001 · read when its call starts…'),
      reader: expect.objectContaining({ seat: 'build', taskId: 'T001', timing: 'starts' }),
    });
  });
});
