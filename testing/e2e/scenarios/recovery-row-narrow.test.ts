import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App, type AppProps } from '../../../src/app/root.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { recoveryNoticeStore } from '../../../src/stores/workflow/recovery-notice.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  ALPHA_FILE,
  consultFailureHaltFixture,
  dependentPlan,
  startToHalt,
} from '../helpers/consult-failure-halt.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { cli, readState, type StopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { transcriptText } from '../helpers/transcript-text.js';

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;
let ui: ReturnType<typeof renderFeature> | undefined;
const engine = vi.fn(runWorkflow);

beforeEach(() => resetAllStores());

afterEach(async () => {
  ui?.unmount();
  ui = undefined;
  await settleOpenedRuns();
  await Promise.allSettled(engine.mock.results.map((result) => result.value));
  engine.mockClear();
  resetAllStores();
  restorePath?.();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
});

const NOTE_FILE = 'src/alpha-note.txt';
const planWithNote = {
  ...dependentPlan,
  tasks: dependentPlan.tasks.map((task) =>
    task.id === 'T001' ? { ...task, suggestedFiles: [...task.suggestedFiles, NOTE_FILE] } : task,
  ),
};

it.each([
  { cols: 80, rows: 24, isolation: 'worktree' },
  { cols: 60, rows: 18, isolation: 'none' },
] as const)(
  'reads the Skip file consequence before choosing the action at $cols×$rows ($isolation)',
  async ({ cols, rows, isolation }) => {
    const target = consultFailureHaltFixture(planWithNote, { isolation });
    ({ fixture, restorePath } = target);
    vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
    vi.stubGlobal('fetch', async () => {
      throw new Error('E2E network disabled');
    });
    const projectDir = await canonicalizeProjectDir({ project: fixture.projectDir });
    const prepared = await prepareExecution({
      projectDir,
      feature: 'smoke',
      effectiveConfig: loadConfig(projectDir).config,
      configWarnings: [],
      signal: new AbortController().signal,
      policy: {
        purpose: 'new-workflow',
        interaction: 'headless',
        allowRepoRunners: true,
        allowHooks: false,
        unverifiedAuth: 'allowed',
      },
    });
    if (prepared.kind !== 'prepared') throw new Error('Could not prepare the run');
    const { execution } = prepared;
    const { ref } = execution.session;
    const viewport = { cols, rows, isSmall: true };
    configStore.load(projectDir);
    terminalSizeStore.__testReset(viewport);
    routerStore.init({
      screen: 'workflow',
      run: readRunRecord(ref, false),
      execution: { kind: 'local', prepared: execution },
    });
    ui = renderFeature(
      createElement<AppProps>(App, { workflowDeps: { runWorkflow: engine } }),
      viewport,
    );
    const live = ui;
    await vi.waitFor(() => expect(engine).toHaveBeenCalledOnce());
    const [build] = engine.mock.results;
    if (build?.type !== 'return') throw new Error('The live run did not start');
    await build.value;
    await vi.waitFor(() => expect(stripAnsiStyles(live.lastFrame())).toContain('s  Skip brief'), {
      timeout: 30_000,
    });
    const consequence = /s {2}Skip brief +undoes this brief's file changes/u;
    expect.soft(stripAnsiStyles(live.lastFrame()), 'live halt').toMatch(consequence);

    live.unmount();
    ui = undefined;
    await vi.waitFor(() => expect(recoveryNoticeStore.get().open).toBe(false));
    resetAllStores();
    const opened = await openHaltedRun(fixture, { heading: 's  Skip brief', viewport });
    ui = opened.screen;
    expect.soft(stripAnsiStyles(ui.lastFrame()), 'reopened halt').toMatch(consequence);

    const workspace = opened.state.workspace;
    expect(workspace?.kind).toBe(isolation === 'none' ? 'checkout' : 'worktree');
    if (workspace === undefined) throw new Error('Missing run workspace');
    const note = join(workspace.path, NOTE_FILE);
    expect(existsSync(note)).toBe(true);
    if (isolation === 'none') writeFileSync(note, 'Edited while halted\n');

    ui.stdin.write('s');
    const warning = await vi.waitFor(
      async () => {
        const { events } = await readRunEvents(ref);
        const resolvedAt = events.findIndex(
          (event) => event.type === 'recovery_resolved' && event.outcome === 'skipped-current-task',
        );
        expect(resolvedAt, stripAnsiStyles(opened.screen.lastFrame())).toBeGreaterThan(-1);
        const warningAt = events.findIndex(
          (event) =>
            event.type === 'warning' && event.message.includes('of the failing brief to its start'),
        );
        expect(warningAt).toBeGreaterThan(resolvedAt);
        const warning = events[warningAt];
        if (warning?.type !== 'warning') throw new Error('Missing Skip restore warning');
        return warning.message;
      },
      { timeout: 30_000 },
    );
    expect(existsSync(join(workspace.path, ALPHA_FILE))).toBe(false);
    if (isolation === 'none') {
      expect.soft(readFileSync(note, 'utf8')).toBe('Edited while halted\n');
      expect(warning).toMatch(
        /^Restored 1 change of the failing brief to its start: src\/alpha\.mjs\. The replaced files are saved in \.splitbrief\/sessions\/\S+\/reverted\/\S+\. Left these checkout paths as they are because their changes could not be attributed safely: src\/alpha-note\.txt\.$/u,
      );
    } else {
      expect.soft(existsSync(note)).toBe(false);
      expect(warning).toBe(
        `Restored 2 changes of the failing brief to its start: ${NOTE_FILE}, ${ALPHA_FILE}`,
      );
    }
  },
);

it('keeps the arrow and the outcome of a Skip brief Recovery row together at 60 columns', async () => {
  ({ fixture, restorePath } = consultFailureHaltFixture(dependentPlan));
  const sessionId = await startToHalt(fixture);
  const firstSkip = await cli(fixture, ['continue', sessionId, '--plain', '--action', 'skip']);
  expect(firstSkip.exitCode, `${firstSkip.stdout}\n${firstSkip.stderr}`).toBe(1);
  expect(readState(fixture, sessionId).pendingRecovery?.reason).toBe('dependency-blocked');

  const secondSkip = await cli(fixture, ['continue', sessionId, '--plain', '--action', 'skip']);

  expect(secondSkip.exitCode, `${secondSkip.stdout}\n${secondSkip.stderr}`).toBe(0);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const lines = transcriptText(events, 60)
    .split('\n')
    .map((line) => line.trimEnd());
  const recoveryAt = lines.findIndex((line) => line.includes('Recovery  Dependency blocked'));
  expect(recoveryAt).toBeGreaterThan(-1);
  expect(lines[recoveryAt]).toMatch(/Skip brief$/);
  expect(lines[recoveryAt + 1]?.trim()).toMatch(/^\S+ skipped$/);
});
