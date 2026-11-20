import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { waitPastGrace } from '#testing/helpers/typeahead-grace.js';
import { App, type AppProps } from '../../../src/app/root.js';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { loadState } from '../../../src/core/state/persistence.js';
import type { SessionRef } from '../../../src/core/types/session-ref.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { transcriptText } from '../helpers/transcript-text.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const BLOCKED =
  '{"status":"blocked","question":"Which criterion covers the fallback?","filesNeeded":[]}';

const GUARD_DEFAULT = 'Keep the original criteria and checks. Fix the implementation.';
const GUARD_ALTERNATIVE = 'Keep the original brief. Identify the exact blocker before editing.';
const CUSTOM_ANSWER = 'Trace the fallback with the original checks.';
const REWRITE_REASON = 'the rewritten brief changes its criteria: adds C4';
const SPLIT_REASON =
  'the new briefs together drop the checks their criteria require: T001-K1 (src/greet.ts), T001-K2 (src/greet.ts)';
const VIEWPORT = { cols: 120, rows: 40 };
const PATIENCE = { timeout: 30_000 };

function implementerScript(projectDir: string): string {
  return `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
if (!existsSync(${JSON.stringify(MARKER_FILE)})) {
  mkdirSync('src', { recursive: true });
  writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  process.stdout.write(${JSON.stringify(BLOCKED)});
} else {
  writeFileSync(${JSON.stringify(join(projectDir, '..', 'retry-prompt.txt'))}, Buffer.concat(chunks));
  writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
}
`;
}

function consultAnswering(answer: unknown): string {
  return `(prompt) => {
  const heading = prompt.split('\\n').find((line) => line.startsWith('# '));
  return heading === '# Consult on a failing task' || heading === '# Consult continued'
    ? ${JSON.stringify(JSON.stringify(answer))}
    : undefined;
}`;
}

function guardAnswers(): Readonly<{ rewrite: unknown; split: unknown }> {
  const [task] = PLAN_ANSWER.result.tasks;
  if (task === undefined) throw new Error('the fixture plan has no task');
  return {
    rewrite: {
      answer: {
        diagnosis: 'The brief misses the fallback criterion.',
        action: 'rewrite-task',
        task: { ...task, criteria: ['C1', 'C4'] },
      },
    },
    split: {
      answer: {
        diagnosis: 'The brief mixes two changes.',
        action: 'split-task',
        tasks: [
          { ...task, id: 'T002', title: 'Add the marker', checks: [] },
          { ...task, id: 'T003', title: 'Add the greeting', checks: [], dependsOn: ['T002'] },
        ],
      },
    },
  };
}

let fixture: StopContinueFixture | undefined;
let ui: ReturnType<typeof renderFeature> | undefined;
let restorePath: (() => void) | undefined;
const engine = vi.fn(runWorkflow);

beforeEach(() => resetAllStores());

afterEach(async () => {
  vi.useRealTimers();
  ui?.unmount();
  ui = undefined;
  await Promise.allSettled(engine.mock.results.map((result) => result.value));
  engine.mockClear();
  resetAllStores();
  restorePath?.();
  restorePath = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

function setup(answer: unknown): StopContinueFixture {
  const target = createStopContinueFixture(implementerScript, {
    consult: () => consultAnswering(answer),
  });
  fixture = target;
  restorePath = activateSafeCliShimPath(target.tmpDir);
  return target;
}

async function openQuestion(target: StopContinueFixture) {
  vi.stubEnv('XDG_STATE_HOME', target.stateHome);
  vi.stubGlobal('fetch', async () => {
    throw new Error('Network disabled in guard replay');
  });
  const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
  const config = loadConfig(projectDir).config;
  const prepared = await prepareExecution({
    projectDir,
    feature: 'smoke',
    effectiveConfig: config,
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
  if (prepared.kind !== 'prepared') throw new Error(`Run preparation returned ${prepared.kind}`);
  const { execution } = prepared;
  const ref = execution.session.ref;
  configStore.load(projectDir);
  terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
  routerStore.init({
    screen: 'workflow',
    run: readRunRecord(ref, false),
    execution: { kind: 'local', prepared: execution },
  });
  const screen = renderFeature(
    createElement<AppProps>(App, { workflowDeps: { runWorkflow: engine } }),
    VIEWPORT,
  );
  ui = screen;
  const frame = () => stripAnsiStyles(screen.lastFrame());
  await vi.waitFor(() => expect(frame()).toContain('adds C4'), PATIENCE);
  await waitPastGrace(screen, 'esc type a reply');
  return { screen, frame, ref };
}

async function expectGuardReply(
  target: StopContinueFixture,
  ref: SessionRef,
  reason: string,
  answer: string,
): Promise<void> {
  const prompt = readFileSync(join(target.tmpDir, 'retry-prompt.txt'), 'utf8');
  expect(prompt).toContain(answer);

  const { events } = await readRunEvents(ref);
  expect(events.filter((event) => event.type === 'user_message' && event.qa !== undefined)).toEqual(
    [
      expect.objectContaining({
        qa: [
          {
            question: `SPLITBRIEF asked the planner to fix T001, but ${reason}. How should T001 proceed?`,
            answer,
          },
        ],
      }),
    ],
  );
  expect(
    events.some((event) => event.type === 'task_replaced' || event.type === 'tasks_inserted'),
  ).toBe(false);
  const transcript = transcriptText(events);
  expect(transcript).not.toMatch(/rewrote T001|split into T002, T003|Dropped criteria/);
  expect(transcript).toContain(answer);
  const tasks = loadState(ref)?.tasks;
  expect(tasks).toMatchObject([
    {
      id: 'T001',
      criteria: ['C1'],
      checks: PLAN_ANSWER.result.tasks[0]?.checks,
      status: 'done',
    },
  ]);
  expect(tasks?.[0]?.revision ?? 1).toBe(1);
}

describe('e2e: a consult answer that the criteria guard holds', () => {
  it('the guard shows the default and Enter sends it to BUILD', async () => {
    const target = setup(guardAnswers().rewrite);
    const { screen, frame, ref } = await openQuestion(target);

    expect(frame()).toMatch(
      /Keep the original criteria and checks\. Fix the implementation\.[^\n]+default/,
    );
    expect(frame()).toContain(GUARD_ALTERNATIVE);
    expect(frame()).toContain('Write your own answer…');
    expect(frame()).not.toContain('rewrote T001');
    screen.stdin.write('\r');

    await engine.mock.results[0]?.value;
    await expectGuardReply(target, ref, REWRITE_REASON, GUARD_DEFAULT);
  });

  it('a custom answer after Esc reaches BUILD', async () => {
    const target = setup(guardAnswers().rewrite);
    const { screen, frame, ref } = await openQuestion(target);

    screen.stdin.write('\u001B');
    await vi.waitFor(() => expect(frame()).not.toContain('Question 1 of 1'), PATIENCE);
    await flushEffects();
    screen.stdin.write(CUSTOM_ANSWER);
    await vi.waitFor(() => expect(frame()).toContain(CUSTOM_ANSWER), PATIENCE);
    await flushEffects();
    screen.stdin.write('\r');

    await engine.mock.results[0]?.value;
    await expectGuardReply(target, ref, REWRITE_REASON, CUSTOM_ANSWER);
  });

  it.each([
    ['--plain', 'rewrite', REWRITE_REASON],
    ['--plain', 'split', SPLIT_REASON],
    ['--json', 'rewrite', REWRITE_REASON],
    ['--json', 'split', SPLIT_REASON],
  ] as const)(
    '%s uses the default without applying the rejected %s',
    async (mode, proposal, reason) => {
      const target = setup(guardAnswers()[proposal]);
      const run = await cli(target, ['start', 'smoke'], {
        json: mode === '--json',
        timeoutMs: 60_000,
      });

      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
      const [sessionId] = readdirSync(sessionsRoot(projectDir));
      if (sessionId === undefined) throw new Error('the guarded run saved no session');
      await expectGuardReply(target, { projectDir, sessionId }, reason, GUARD_DEFAULT);
    },
  );
});
