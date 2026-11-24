import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_LOG_FILE, STATE_FILE, sessionDir } from '../../../src/core/paths.js';
import type { Task } from '../../../src/core/schemas/task.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import type { EngineEvent, EventBus } from '../../../src/engine/events/types.js';
import type { ImplementerOptions } from '../../../src/engine/implementers/types.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import type { QueueHandler } from '../../../src/engine/orchestrator/types.js';
import { WorkflowFooter } from '../../../src/features/workflow/components/chrome.js';
import { queueRowBlock } from '../../../src/features/workflow/conversation-rows/event-rows/queue.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { hydrateFromState } from '../../../src/stores/workflow/actions/hydrate.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { runViewStore } from '../../../src/stores/workflow/run-view.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { rowText } from '#testing/helpers/event-rows.js';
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

/** The step the run waits on, as in queue-reader-words.test.tsx: `hold` is the point and its visit. */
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
const WORDS = 'keep it short';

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

async function queuedRow(submit: QueueHandler, events: readonly EngineEvent[]): Promise<string> {
  const result = await submit(plainUserMessage(WORDS), runViewStore.get().phase);
  expect(result.status).toBe('accepted');
  const queued = events.findLast((event) => event.type === 'message_queued');
  if (queued?.type !== 'message_queued') throw new Error('The queue published no message_queued');
  const block = queueRowBlock('queued', queued, VIEWPORT.cols);
  const first = block?.createRows(0, block.rowCount)[0];
  return first === undefined ? '' : rowText(first);
}

function liveBus(events: EngineEvent[]): EventBus {
  const bus = createEventBus();
  bus.subscribe((event) => events.push(event));
  bus.subscribe(addEvent);
  return bus;
}

describe('review rr-fxpr: who reads a message typed on a resume after the process went away', () => {
  it('review F1: names BUILD on T001, read when its call starts, in the row and the composer while the resume of an in-flight brief probes its BUILD tool', {
    timeout: 120_000,
  }, async () => {
    const projectDir = createTempDir('queue-reader-killed');
    dirs.push(projectDir);
    createTestGitRepo(projectDir);
    const ref = { projectDir, sessionId: 'sess-queue-reader-killed' };
    const feature = 'a greeting and a farewell';
    const config = makeNoValidationConfig({
      validation: { testCommand: 'node --test' },
      workflow: { approve: 'none', isolation: 'none' },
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
      typedCall: vi.fn(
        typedCallPlanAndReview(
          () => planFromTasks(tasks),
          (prompt) => passingReviewVerdict(prompt),
        ),
      ),
    });
    const dir = sessionDir(projectDir, ref.sessionId);
    const stop = new AbortController();
    // The files on disk while T001's BUILD call runs: the process goes away here.
    let inFlight: { state: string; log: string; events: number } | undefined;
    const events: EngineEvent[] = [];
    const implementer = makeImplementer({
      // The BUILD seat's availability probe, which an API seat answers with a model-list request: the resume waits here.
      isAvailable: vi.fn(async () => {
        await control.at('available');
        return true;
      }),
      implement: vi.fn(async (opts: ImplementerOptions) => {
        if (inFlight === undefined) {
          inFlight = {
            state: readFileSync(join(dir, STATE_FILE), 'utf8'),
            log: readFileSync(join(dir, SESSION_LOG_FILE), 'utf8'),
            events: events.length,
          };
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
    let submit: QueueHandler | undefined;
    const sinks = {
      ...TEST_SINKS,
      setQueueHandler: (handler: QueueHandler | null) => {
        submit = handler ?? undefined;
      },
    };
    const run = (bus: EventBus, signal?: AbortSignal) => {
      const saved = loadState(ref) ?? undefined;
      return runWorkflow({
        prepared: makePreparedExecution({ ...ref, feature, config, resumeState: saved }),
        savedState: saved,
        callbacks: makeCallbacks().callbacks,
        sinks,
        eventBus: bus,
        signal,
        _planner: planner,
        _implementer: implementer,
      });
    };

    control.reset('');
    await run(liveBus(events), stop.signal);
    if (inFlight === undefined) throw new Error('The first pass made no BUILD call');
    // The process went away during the call: the files stay as the call left them.
    writeFileSync(join(dir, STATE_FILE), inFlight.state);
    writeFileSync(join(dir, SESSION_LOG_FILE), inFlight.log);
    const saved = loadState(ref);
    if (saved === null) throw new Error('No saved state');
    expect(saved.tasks[0]?.status).toBe('in_progress');
    expect(saved.interruptedStep).toBeUndefined();
    expect(saved.dispatchedTaskId).toBe('T001');

    // The screen reopens the run: its log, then its saved state, as the run loop lays it.
    loadEvents(events.slice(0, inFlight.events));
    hydrateFromState(saved, false);

    control.reset('available:1');
    const running = run(liveBus(events));
    await Promise.race([
      control.reached.promise,
      running.then(() => {
        const seen = events.map((event) => event.type).join(' ');
        throw new Error(`The run ended before the BUILD tool probe: ${seen}`);
      }),
    ]);
    if (submit === undefined) throw new Error('The run installed no queue handler');
    // The engine reset the in-flight brief: its next call starts from the top.
    expect(loadState(ref)?.tasks[0]?.status).toBe('pending');

    const composer = await composerLine();
    const row = await queuedRow(submit, events);
    control.release.resolve();
    await running;

    expect({ composer, row }).toEqual({
      composer: expect.stringContaining('Message BUILD on T001 · read when its call starts…'),
      row: 'Queued for BUILD on T001 · read when its call starts',
    });
  });
});
