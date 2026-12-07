import { once } from 'node:events';
import { createElement } from 'react';
import { type Mock, onTestFinished, vi } from 'vitest';
import { App, type AppProps } from '../../../src/app/root.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Summary } from '../../../src/core/schemas/summary.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import type { RunRecord } from '../../../src/core/sessions/run/record.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { loadState } from '../../../src/core/state/persistence.js';
import type { SessionRef } from '../../../src/core/types/session-ref.js';
import type { EngineEventOf } from '../../../src/engine/events/types.js';
import type { PreparedExecution } from '../../../src/engine/runners/prepare-execution/prepared.js';
import type { RunWorkflowFn } from '../../../src/features/workflow/hooks/use-run-loop.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { flushSessionDrafts, saveSessionDraft } from '../../../src/stores/ui/session-drafts.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature, type RenderViewport } from '#testing/helpers/ink.js';
import { prepareWorkflowExecution } from '#testing/helpers/workflow-screen.js';
import type { StopContinueFixture } from './stop-continue-fixture.js';

const VIEWPORT = { cols: 120, rows: 40, isSmall: false };
type RunViewport = RenderViewport & { readonly isSmall?: boolean };

/** Every engine entry an opened screen made, until `settleOpenedRuns` waits for it. */
const openedEngines: Mock<RunWorkflowFn>[] = [];

export function nextRecoveryResolution(): Promise<EngineEventOf<'recovery_resolved'>> {
  const resolution = Promise.withResolvers<EngineEventOf<'recovery_resolved'>>();
  onTestFinished(
    eventsStore.subscribe(() => {
      const event = eventsStore.get().events.at(-1);
      if (event?.type === 'recovery_resolved') resolution.resolve(event);
    }),
  );
  return resolution.promise;
}

/**
 * Waits until each engine entry of the screens opened so far has ended. A real engine still
 * stops every registered tool process when it ends, after the run is saved, so a test that ends
 * first lets that stop reach the next test's probes. Call it after the screen unmounts.
 */
export async function settleOpenedRuns(): Promise<void> {
  const engines = openedEngines.splice(0);
  await Promise.allSettled(
    engines.flatMap((engine) => engine.mock.results.map((result) => result.value)),
  );
}

/**
 * An engine entry that stays open until the screen aborts it. The screen aborts at unmount, so
 * the run ends there and no later test meets its config subscriber.
 */
export function heldUntilAborted({
  savedState,
  tuiSink,
  resumeCause,
  signal,
}: Parameters<RunWorkflowFn>[0]): Promise<Summary> {
  if (savedState !== undefined) {
    tuiSink?.({
      type: 'workflow_resumed',
      ts: Date.now(),
      phase: savedState.phase,
      ...(resumeCause !== undefined && { cause: resumeCause }),
    });
  }
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

export function mountRunScreen(
  record: RunRecord,
  prepared: PreparedExecution,
  engine: RunWorkflowFn,
  viewport: RunViewport = VIEWPORT,
) {
  terminalSizeStore.__testReset({ ...viewport, isSmall: viewport.isSmall ?? VIEWPORT.isSmall });
  routerStore.init({ screen: 'workflow', run: record, execution: { kind: 'local', prepared } });
  const runWorkflow = vi.fn<RunWorkflowFn>(engine);
  openedEngines.push(runWorkflow);
  const screen = renderFeature(
    createElement<AppProps>(App, { workflowDeps: { runWorkflow } }),
    viewport,
  );
  return { screen, runWorkflow };
}

/**
 * Opens a run the CLI left halted in the App, on its workflow screen with its recovery menu up.
 * By default the preparation is a stand-in and each engine entry stays open until the screen
 * aborts it at unmount, so a test sees what the screen does before re-entry; a test that runs
 * the real engine passes both.
 */
export async function openHaltedRun(
  target: Pick<StopContinueFixture, 'projectDir' | 'stateHome'>,
  options: Readonly<{
    heading: string;
    cliOutput?: Readonly<{ stdout: string; stderr: string }>;
    draft?: string | undefined;
    viewport?: RunViewport | undefined;
    runWorkflow?: RunWorkflowFn | undefined;
    prepare?:
      | ((input: Readonly<{ ref: SessionRef; state: WorkflowState }>) => Promise<PreparedExecution>)
      | undefined;
  }>,
) {
  vi.stubEnv('XDG_STATE_HOME', target.stateHome);
  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
  const sessionId = readActive(projectDir);
  if (sessionId === null) {
    const output = options.cliOutput;
    throw new Error(
      output === undefined
        ? 'The halted run saved no session'
        : `The halted run saved no session\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`,
    );
  }
  const ref = { projectDir, sessionId };
  const state = loadState(ref);
  if (state === null) throw new Error('The halted run saved no state');
  if (options.draft !== undefined) {
    saveSessionDraft(ref, createDraftDocument(options.draft));
    flushSessionDrafts();
  }
  const record = readRunRecord(ref, false);
  const { config } = loadConfig(projectDir);
  configStore.load(projectDir);
  await hydrateRun(record);
  const prepared =
    options.prepare === undefined
      ? prepareWorkflowExecution({
          projectDir,
          sessionId,
          config,
          feature: state.feature,
          resumeState: state,
        })
      : await options.prepare({ ref, state });
  const { screen, runWorkflow } = mountRunScreen(
    record,
    prepared,
    options.runWorkflow ?? heldUntilAborted,
    options.viewport,
  );
  try {
    while (!stripAnsiStyles(screen.lastFrame()).includes(options.heading)) {
      await once(screen.stdout, 'frame');
    }
  } catch (err) {
    screen.unmount();
    throw err;
  }
  await flushEffects();
  return { screen, ref, state, runWorkflow };
}
