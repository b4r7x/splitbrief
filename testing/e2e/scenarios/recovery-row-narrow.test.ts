import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { App, type AppProps } from '../../../src/app/root.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { saveState } from '../../../src/core/state/persistence.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { recoveryNoticeStore } from '../../../src/stores/workflow/recovery-notice.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  ALPHA_FILE,
  consultFailureHaltFixture,
  dependentPlan,
  startToHalt,
} from '../helpers/consult-failure-halt.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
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

async function startLiveRun(target: StopContinueFixture, cols: number, rows: number) {
  vi.stubEnv('XDG_STATE_HOME', target.stateHome);
  vi.stubGlobal('fetch', async () => {
    throw new Error('E2E network disabled');
  });
  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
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
  const screen = renderFeature(
    createElement<AppProps>(App, { workflowDeps: { runWorkflow: engine } }),
    viewport,
  );
  ui = screen;
  await vi.waitFor(() => expect(engine).toHaveBeenCalledOnce());
  const [run] = engine.mock.results;
  if (run?.type !== 'return') throw new Error('The live run did not start');
  await run.value;
  return { screen, ref, viewport };
}

it.each([
  { cols: 80, rows: 24, isolation: 'worktree' },
  { cols: 60, rows: 18, isolation: 'none' },
] as const)(
  'reads the Skip file consequence before choosing the action at $cols×$rows ($isolation)',
  async ({ cols, rows, isolation }) => {
    const target = consultFailureHaltFixture(planWithNote, { isolation });
    ({ fixture, restorePath } = target);
    const { screen: live, ref, viewport } = await startLiveRun(fixture, cols, rows);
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

it('reads the attempt count and reaches recovery actions at 80 columns', async () => {
  const headline = 'The reviewer seat answer did not match its contract after 2 attempts.';
  const olderHeadline = 'The reviewer seat answer did not match its contract after 2 attempt(s).';
  const details = [
    'Task T001 is missing from the verdict.',
    'Criterion C1 is missing from the verdict.',
  ];
  const incomplete = JSON.stringify(
    passingVerdict({ kind: 'final', taskIds: [], criterionIds: [] }),
  );
  fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});`,
    {
      isolation: 'none',
      builtCli: true,
      consult: () =>
        `(prompt) => prompt.includes('# Final Implementation Review') ? ${JSON.stringify(incomplete)} : undefined`,
    },
  );
  restorePath = activateSafeCliShimPath(fixture.tmpDir);
  const offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('E2E network disabled'); };",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(offlinePath).href}`);

  const { screen: live, ref, viewport } = await startLiveRun(fixture, 80, 24);
  const { sessionId } = ref;
  const action = 'a  End run';
  const menuText = (screen: typeof live) =>
    stripAnsiStyles(screen.lastFrame())
      .split('\n')
      .flatMap((line) => {
        const [, text] = line.split(/[│|]/u);
        return text === undefined ? [] : [text.trim()];
      })
      .join(' ');
  await vi.waitFor(() => expect(stripAnsiStyles(live.lastFrame())).toContain(action));
  expect.soft(menuText(live), 'live halt panel').toContain(`Seat down · ${headline}`);

  live.unmount();
  ui = undefined;
  await vi.waitFor(() => expect(recoveryNoticeStore.get().open).toBe(false));
  const { events } = await readRunEvents(ref);
  const transcript = transcriptText(events, 80).replace(/[│|\s]+/gu, ' ');
  const plain = await cli(fixture, ['continue', sessionId]);
  expect(plain.exitCode, plain.stderr).toBe(1);
  for (const text of [headline, ...details]) {
    expect(transcript).toContain(text);
    expect(plain.stderr).toContain(text);
  }
  const json = await cli(fixture, ['continue', sessionId, '--action', 'retry'], {
    json: true,
    timeoutMs: 30_000,
  });
  expect(json.exitCode, json.stderr).toBe(1);
  const records = json.stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  expect(records).toContainEqual(
    expect.objectContaining({
      type: 'event',
      data: expect.objectContaining({
        type: 'recovery_prompted',
        issue: expect.objectContaining({
          reason: 'seat-protocol-error',
          details,
          facts: expect.objectContaining({ attempts: '2' }),
        }),
      }),
    }),
  );

  const state = readState(fixture, sessionId);
  const issue = state.pendingRecovery;
  if (issue === undefined) throw new Error('Missing saved contract halt');
  saveState(ref, { ...state, pendingRecovery: { ...issue, message: olderHeadline } });
  resetAllStores();
  const opened = await openHaltedRun(fixture, { heading: action, viewport });
  ui = opened.screen;
  expect.soft(menuText(ui), 'older saved halt panel').toContain(`Seat down · ${olderHeadline}`);
  ui.stdin.write('\u001b[B');
  await vi.waitFor(() =>
    expect(stripAnsiStyles(opened.screen.lastFrame())).toMatch(/(?:▌|\|) a {2}End run/u),
  );
  const ended = Promise.withResolvers<void>();
  onTestFinished(
    eventsStore.subscribe(() => {
      if (
        eventsStore
          .get()
          .events.some(
            (event) =>
              event.type === 'recovery_resolved' &&
              event.issueId === issue.id &&
              event.action === 'end-run' &&
              event.outcome === 'aborted',
          )
      )
        ended.resolve();
    }),
  );
  ui.stdin.write('\r');
  await ended.promise;
  expect(readState(fixture, sessionId).closed?.as).toBe('ended');
});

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
