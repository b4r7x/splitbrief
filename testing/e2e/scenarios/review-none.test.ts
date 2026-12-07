import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { fixCyclesOf } from '../../../src/core/state/selectors.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { resolveTheme } from '../../../src/core/theme/resolve.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { readForegroundAtText, type TerminalForeground } from '../helpers/terminal-cells.js';

const VIEWPORT = { cols: 120, rows: 40 };
const NONE_ROW = 'Review · none · no seat reviewed this run';
const SCREEN_THEME = resolveTheme({ variant: 'dark', level: 3, terminalBackground: undefined });

const TOTAL_FILE = 'src/total.mjs';
const TOTAL_TEST_FILE = 'src/total.test.mjs';
const TOTAL_SOURCE = 'export const total = (a, b) => a + b;\n';
const TOTAL_BASE_SOURCE =
  '// total helper\n// adds two numbers\nexport const total = (a, b) => a - b;\n// two arguments\n// end\n';
const TOTAL_CHECKOUT_SOURCE =
  '// total helper\n// adds two numbers\nexport const total = (x, y) => x - y;\n// two arguments\n// end\n';
const TOTAL_TEST_SOURCE = `import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { total } from './total.mjs';

test('total adds two numbers', () => {
  assert.equal(total(1, 2), 3);
});
`;

const brief = makeTaskSpec({
  id: 'T001',
  title: 'Add the total helper',
  intent: 'Return the sum of two numbers.',
  criteria: ['C1'],
  suggestedFiles: [TOTAL_FILE, TOTAL_TEST_FILE],
  checks: [{ id: 'T001-K1', kind: 'test', value: TOTAL_TEST_FILE }],
});
const plan = makePlanProposal({
  summary: 'Add a total helper with its test.',
  decisions: [],
  criteria: [{ id: 'C1', text: 'total returns the sum.', checkIds: ['T001-K1'] }],
  tasks: [brief],
});

const REVIEW_REPLY = JSON.stringify(
  passingVerdict({ kind: 'final', taskIds: [brief.id], criterionIds: ['C1'] }),
);

/** The planner answers the plan, and the final review only when `review` is a reply. */
function plannerScript(
  callsPath: string,
  reviewPromptsPath: string,
  review: string | null,
): string {
  return `import { appendFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const kind = prompt.includes('# Final Implementation Review')
  ? 'final-review'
  : prompt.includes('# Plan the change')
    ? 'plan'
    : 'other';
appendFileSync(${JSON.stringify(callsPath)}, kind + '\\n');
if (kind === 'final-review') appendFileSync(${JSON.stringify(reviewPromptsPath)}, prompt);
const review = ${JSON.stringify(review)};
if (kind === 'final-review' && review !== null) {
  process.stdout.write(review);
} else {
  if (kind !== 'plan') throw new Error('Unexpected prompt: ' + prompt);
  process.stdout.write(JSON.stringify(${JSON.stringify({ result: plan })}));
}
`;
}

type Written = Readonly<{ source: string; test: string }>;

function implementerScript(callsPath: string, written: Written): string {
  return `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const title = Buffer.concat(chunks).toString('utf8').match(/^## Task: (.+)$/m)?.[1];
appendFileSync(${JSON.stringify(callsPath)}, 'implement ' + title + '\\n');
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(TOTAL_FILE)}, ${JSON.stringify(written.source)});
writeFileSync(${JSON.stringify(TOTAL_TEST_FILE)}, ${JSON.stringify(written.test)});
console.log('Implemented ' + title);
`;
}

/** The test of `total` holds while `hold` exists and `release` does not, so a check can be caught mid-run. */
function heldTotalTest(hold: string, release: string): string {
  return `import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { total } from './total.mjs';

test('total adds two numbers', async () => {
  const deadline = Date.now() + 120_000;
  while (existsSync(${JSON.stringify(hold)}) && !existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(total(1, 2), 3);
});
`;
}

type Tui = Readonly<{
  screen: () => string;
  until: ReturnType<typeof ptyScreen>['until'];
  write: (keys: string) => void;
  foregroundAt: (phrase: string, offset?: number) => TerminalForeground;
}>;

/** Writes the fake tools and the config of a run, and returns the file the tools log their calls in. */
function prepareRun(
  target: StopContinueFixture,
  review: string | null,
  written: Written = { source: TOTAL_SOURCE, test: TOTAL_TEST_SOURCE },
) {
  const callsPath = join(target.tmpDir, 'calls.txt');
  const reviewPromptsPath = join(target.tmpDir, 'review-prompts.txt');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  writeFileSync(callsPath, '');
  writeFileSync(reviewPromptsPath, '');
  writeFileSync(plannerPath, plannerScript(callsPath, reviewPromptsPath, review));
  writeFileSync(implementerPath, implementerScript(callsPath, written));
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Network disabled in REVIEW None E2E'); };\n",
  );
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent fixture runners');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    workflow: { ...config.workflow, approve: 'none' },
    validation: { ...config.validation, testCommand: 'node --test' },
  });
  return { callsPath, reviewPromptsPath, offlinePath };
}

/** Commits the total module and prepares a run whose merge with `checkoutSource` is clean and touches the same file. */
function prepareChangedMerge(target: StopContinueFixture, review: string | null) {
  const comments = '// total helper\n// adds two numbers\n// two arguments\n';
  mkdirSync(join(target.projectDir, 'src'), { recursive: true });
  writeFileSync(
    join(target.projectDir, TOTAL_FILE),
    `export const total = (a, b) => a - b;\n${comments}// end\n`,
  );
  execFileSync('git', ['add', TOTAL_FILE], { cwd: target.projectDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'add the total module'], {
    cwd: target.projectDir,
  });
  const hold = join(target.tmpDir, 'hold');
  const release = join(target.tmpDir, 'release');
  const run = prepareRun(target, review, {
    source: `export const total = (a, b) => a + b;\n${comments}// end\n`,
    test: heldTotalTest(hold, release),
  });
  return {
    ...run,
    hold,
    release,
    checkoutSource: `export const total = (a, b) => a - b;\n${comments}// the end\n`,
  };
}

const REVIEW_MOVE = {
  none: { key: '\x1b[B', row: /▌ None/, saved: true },
  plan: { key: '\x1b[A', row: /▌ = PLAN/, saved: false },
} as const;

/** Moves REVIEW in Settings › Crew, waits for the saved config, and closes Settings. */
async function moveReview(
  { screen, until, write }: Pick<Tui, 'screen' | 'until' | 'write'>,
  target: StopContinueFixture,
  to: keyof typeof REVIEW_MOVE,
): Promise<void> {
  const configPath = join(target.projectDir, SPLITBRIEF_DIR, 'config.yaml');
  write('/crew');
  await until(() => expect(screen()).toContain('▌ /crew  Who fills each seat'), { timeout: 1_000 });
  write('\r');
  await until(() => expect(screen()).toMatch(/^\W*Settings\W*$/m), { timeout: 1_000 });
  await moveCursorTo(screen, write, '\x1b[B', /▌ REVIEW/);
  write('\r');
  await until(() => expect(screen()).toContain('REVIEW · tool, model, effort'), { timeout: 1_000 });
  await moveCursorTo(screen, write, REVIEW_MOVE[to].key, REVIEW_MOVE[to].row);
  write('\r');
  await vi.waitFor(
    () =>
      expect(/^reviewer: none$/m.test(readFileSync(configPath, 'utf8'))).toBe(
        REVIEW_MOVE[to].saved,
      ),
    { timeout: 10_000 },
  );
  await until(() => expect(screen()).not.toContain('REVIEW · tool, model, effort'), {
    timeout: 1_000,
  });
  write('\x1b');
}

/** Opens the TUI on the project, gives `watch` every painted screen, and closes the TUI after `drive`. */
async function inTui(
  target: StopContinueFixture,
  home: string,
  offlinePath: string,
  watch: (screen: string) => void,
  drive: (tui: Tui) => Promise<void>,
): Promise<void> {
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(home),
    XDG_STATE_HOME: target.stateHome,
  };
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config: loadConfig(target.projectDir).config,
    pathEnv: env.PATH ?? '',
  });
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        'tsx',
        '--import',
        offlinePath,
        'src/cli.ts',
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...VIEWPORT,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const exit = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      const display = ptyScreen(child, VIEWPORT);
      display.onFrame(watch);
      const exitListener = child.onExit((event) => {
        outcome = event;
        exit.resolve(event);
      });
      try {
        await drive({
          screen: display.screen,
          until: display.until,
          write: (keys) => child.write(keys),
          foregroundAt: (phrase, offset) =>
            readForegroundAtText(display.terminal.buffer.active, phrase, offset),
        });
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
        await reapOrphanRunners(target.projectDir);
        exitListener.dispose();
        display.dispose();
      }
    },
  );
}

it('e2e: REVIEW None runs the briefs and ends on one row, and Apply lands the result', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none');
  const hold = join(target.tmpDir, 'hold');
  const release = join(target.tmpDir, 'release');
  const { callsPath, offlinePath } = prepareRun(target, null, {
    source: TOTAL_SOURCE,
    test: heldTotalTest(hold, release),
  });
  let reviewPassedShown = false;
  try {
    await inTui(
      target,
      trustHome.home,
      offlinePath,
      (screen) => {
        if (/review passed/i.test(screen)) reviewPassedShown = true;
      },
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 1_000 });

        writeFileSync(hold, '');
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);

        await vi.waitFor(() => expect(readFileSync(callsPath, 'utf8')).toContain('implement'), {
          timeout: 120_000,
        });
        write('\x1b');
        await until(
          () =>
            expect(screen()).toMatch(
              /Pause after this brief {2,}finish T001 including checks; do not start another brief/,
            ),
          { timeout: 30_000 },
        );
        expect(screen()).not.toContain('including checks and review');
        write('\t');
        await until(() => expect(screen()).not.toContain('Pause after this brief'), {
          timeout: 1_000,
        });
        writeFileSync(release, '');

        await until(() => expect(screen()).toContain(NONE_ROW), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        await until(() => expect(screen()).toContain('▌ Apply'), { timeout: 30_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        write('\r');
        await expect
          .poll(() => readState(target, sessionId).closed?.as, { timeout: 60_000 })
          .toBe('applied');
      },
    );
    expect(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      'plan',
      `implement ${brief.title}`,
    ]);
    expect(existsSync(join(target.projectDir, TOTAL_FILE))).toBe(true);
    expect(reviewPassedShown).toBe(false);
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move to REVIEW None after a seat reviewed halts Apply on a text conflict and writes no conflict markers', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-apply');
  mkdirSync(join(target.projectDir, 'src'), { recursive: true });
  writeFileSync(join(target.projectDir, TOTAL_FILE), TOTAL_BASE_SOURCE);
  execFileSync('git', ['add', TOTAL_FILE], { cwd: target.projectDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'add the total module'], {
    cwd: target.projectDir,
  });
  const { callsPath, offlinePath } = prepareRun(target, REVIEW_REPLY);
  let markersShown = false;
  try {
    await inTui(
      target,
      trustHome.home,
      offlinePath,
      (screen) => {
        if (screen.includes('Apply wrote conflict markers')) markersShown = true;
      },
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);

        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('▌ Apply'), { timeout: 30_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        writeFileSync(join(target.projectDir, TOTAL_FILE), TOTAL_CHECKOUT_SOURCE);
        writeConfig(target.projectDir, {
          ...loadConfig(target.projectDir).config,
          reviewer: 'none',
        });
        write('\r');
        await expect
          .poll(
            () => {
              const state = readState(target, sessionId);
              return state.pendingRecovery?.reason ?? state.phase;
            },
            { timeout: 60_000 },
          )
          .toBe('apply-conflict');
        await until(() => expect(screen()).toContain('Apply found 1 conflicting file'), {
          timeout: 30_000,
        });
        const { workspace } = readState(target, sessionId);
        if (workspace === undefined || workspace.kind === 'checkout') {
          throw new Error('no run workspace');
        }
        expect(readFileSync(join(workspace.path, TOTAL_FILE), 'utf8')).toBe(TOTAL_SOURCE);
      },
    );
    expect(readFileSync(join(target.projectDir, TOTAL_FILE), 'utf8')).toBe(TOTAL_CHECKOUT_SOURCE);
    expect(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      'plan',
      `implement ${brief.title}`,
      'final-review',
    ]);
    expect(markersShown).toBe(false);
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: REVIEW None sends a changed merge back to its checks under Apply, and the recheck takes no words', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-recheck');
  const { callsPath, offlinePath, hold, release, checkoutSource } = prepareChangedMerge(
    target,
    null,
  );
  writeConfig(target.projectDir, { ...loadConfig(target.projectDir).config, reviewer: 'none' });
  const draft = 'also fix the typo';
  const refusal = 'Apply takes no message. Clear the input first.';
  try {
    await inTui(
      target,
      trustHome.home,
      offlinePath,
      () => {},
      async ({ screen, until, write, foregroundAt }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);

        await until(() => expect(screen()).toContain(NONE_ROW), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        await until(() => expect(screen()).toContain('▌ Apply'), { timeout: 30_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        const fixCycles = fixCyclesOf(readState(target, sessionId)).used;
        writeFileSync(join(target.projectDir, TOTAL_FILE), checkoutSource);
        write('/run accept');
        await until(() => expect(screen()).toContain('/run accept'), { timeout: 1_000 });
        write('\r');

        await until(() => expect(screen()).toContain('needs its checks again'), {
          timeout: 30_000,
        });
        await until(() => expect(screen()).toContain('○ Review → × Apply'), { timeout: 1_000 });
        await until(() => expect(screen()).toContain('Stopped at Apply · ⏎ to continue'), {
          timeout: 1_000,
        });
        await until(() => expect(screen()).toContain('/ for a command…'), { timeout: 1_000 });

        writeFileSync(hold, '');
        write('\r');
        await until(() => expect(screen()).toContain('Checking the merged result'), {
          timeout: 30_000,
        });
        await until(() => expect(screen()).toContain('○ Review → ● Apply'), { timeout: 1_000 });
        expect(screen()).not.toContain('Message REVIEW');
        expect(screen()).toContain('/ for a command…');
        expect(screen()).not.toContain('Describe a change…');

        write(draft);
        await until(() => expect(screen()).toContain(`› ${draft}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await until(
          () => {
            const shown = screen();
            expect(
              shown.split('\n').filter((row) => row.includes(refusal)).length === 1 &&
                shown.includes(`› ${draft}`),
            ).toBe(true);
          },
          { timeout: 1_000 },
        );
        const firstWord = foregroundAt(refusal, 0);
        expect(firstWord).toEqual(foregroundAt(refusal, 'Cannot '.length));
        expect(firstWord).toEqual({ mode: 'rgb', color: SCREEN_THEME.textDim });
        expect(screen()).toContain('Checking the merged result');
        expect(readState(target, sessionId).messageQueue).toEqual([]);

        writeFileSync(release, '');
        await expect
          .poll(
            () => {
              const state = readState(target, sessionId);
              return [state.phase, state.reviewStatus];
            },
            { timeout: 60_000 },
          )
          .toEqual(['complete', 'none']);
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        expect(screen()).toContain(NONE_ROW);
        expect(fixCyclesOf(readState(target, sessionId)).used).toBe(fixCycles);
      },
    );
    expect(readFileSync(join(target.projectDir, TOTAL_FILE), 'utf8')).toBe(checkoutSource);
    expect(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      'plan',
      `implement ${brief.title}`,
    ]);
  } finally {
    writeFileSync(release, '');
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move to REVIEW None at rest stops the run at Apply, refuses words, and runs no new review', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-move-to-none');
  const { callsPath, offlinePath, hold, release, checkoutSource } = prepareChangedMerge(
    target,
    REVIEW_REPLY,
  );
  const draft = 'also fix the typo';
  try {
    await inTui(
      target,
      trustHome.home,
      offlinePath,
      () => {},
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);

        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('▌ Apply'), { timeout: 30_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        writeFileSync(join(target.projectDir, TOTAL_FILE), checkoutSource);
        write('/run accept');
        await until(() => expect(screen()).toContain('/run accept'), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toContain('Stopped at the review · ⏎ to continue'), {
          timeout: 30_000,
        });

        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('Stopped at Apply · ⏎ to continue'), {
          timeout: 1_000,
        });
        await until(() => expect(screen()).toContain('/ for a command…'), { timeout: 1_000 });

        write(draft);
        await until(() => expect(screen()).toContain(`› ${draft}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await until(
          () => {
            const shown = screen();
            expect(
              shown.includes('Apply takes no message. Clear the input first.') &&
                shown.includes(`› ${draft}`),
            ).toBe(true);
          },
          { timeout: 1_000 },
        );

        for (let i = 0; i < draft.length; i++) write('\x7f');
        await until(() => expect(screen()).toContain('/ for a command…'), { timeout: 1_000 });

        writeFileSync(hold, '');
        write('\r');
        await until(() => expect(screen()).toContain('Checking the merged result'), {
          timeout: 30_000,
        });
        await until(() => expect(screen()).toContain('○ Review → ● Apply'), { timeout: 1_000 });
        writeFileSync(release, '');
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
      },
    );
    expect(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      'plan',
      `implement ${brief.title}`,
      'final-review',
    ]);
  } finally {
    writeFileSync(release, '');
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move from REVIEW None to a seat at rest stops the run at the review, and the seat reads the typed words', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-move-to-seat');
  const { callsPath, reviewPromptsPath, offlinePath, checkoutSource } = prepareChangedMerge(
    target,
    REVIEW_REPLY,
  );
  writeConfig(target.projectDir, { ...loadConfig(target.projectDir).config, reviewer: 'none' });
  const words = 'also look at negative totals';
  try {
    await inTui(
      target,
      trustHome.home,
      offlinePath,
      () => {},
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);

        await until(() => expect(screen()).toContain(NONE_ROW), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        await until(() => expect(screen()).toContain('▌ Apply'), { timeout: 30_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        writeFileSync(join(target.projectDir, TOTAL_FILE), checkoutSource);
        write('/run accept');
        await until(() => expect(screen()).toContain('/run accept'), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toContain('Stopped at Apply · ⏎ to continue'), {
          timeout: 30_000,
        });

        await moveReview({ screen, until, write }, target, 'plan');
        await until(() => expect(screen()).toContain('Stopped at the review · ⏎ to continue'), {
          timeout: 1_000,
        });
        await until(() => expect(screen()).toContain('Type a correction…'), { timeout: 1_000 });

        write(words);
        await until(() => expect(screen()).toContain(`› ${words}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => readFileSync(reviewPromptsPath, 'utf8'), { timeout: 60_000 })
          .toContain(words);
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
      },
    );
    expect(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean)).toEqual([
      'plan',
      `implement ${brief.title}`,
      'final-review',
    ]);
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

const NO_SEAT_ERROR = 'REVIEW is set to None, so no review seat exists.';
const MESSAGE_REVIEW = 'Message REVIEW';
const DOUBLE_FILE = 'src/double.mjs';
const DOUBLE_TEST_FILE = 'src/double.test.mjs';
const DOUBLE_SOURCE = 'export const double = (a) => a * 2;\n';
const DOUBLE_TEST_SOURCE = `import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { double } from './double.mjs';

test('double twice a number', () => {
  assert.equal(double(2), 4);
});
`;

const secondBrief = makeTaskSpec({
  id: 'T002',
  title: 'Add the double helper',
  intent: 'Return twice a number.',
  criteria: ['C2'],
  suggestedFiles: [DOUBLE_FILE, DOUBLE_TEST_FILE],
  checks: [{ id: 'T002-K1', kind: 'test', value: DOUBLE_TEST_FILE }],
});
const twoBriefPlan = makePlanProposal({
  summary: 'Add a total helper and a double helper.',
  decisions: [],
  criteria: [
    { id: 'C1', text: 'total returns the sum.', checkIds: ['T001-K1'] },
    { id: 'C2', text: 'double returns twice a number.', checkIds: ['T002-K1'] },
  ],
  tasks: [brief, secondBrief],
});

const repairBrief = makeTaskSpec({
  id: 'T003',
  title: 'Repair total',
  intent: 'Make total add its operands.',
  criteria: ['C1'],
  suggestedFiles: [TOTAL_FILE],
  checks: [{ id: 'T003-K1', kind: 'test', value: TOTAL_TEST_FILE }],
});

/** Every brief's title with the files it writes. */
const BRIEF_FILES = {
  [repairBrief.title]: { [TOTAL_FILE]: `${TOTAL_SOURCE}// repaired\n` },
  [brief.title]: { [TOTAL_FILE]: TOTAL_SOURCE, [TOTAL_TEST_FILE]: TOTAL_TEST_SOURCE },
  [secondBrief.title]: { [DOUBLE_FILE]: DOUBLE_SOURCE, [DOUBLE_TEST_FILE]: DOUBLE_TEST_SOURCE },
};

/** The planner answers the plan and holds every task review while `hold` exists. */
function heldTaskReviewPlanner(callsPath: string, hold: string, proposal: typeof plan): string {
  return `import { appendFileSync, existsSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const kind = prompt.includes('# Task Implementation Review')
  ? 'task-review'
  : prompt.includes('# Plan the change')
    ? 'plan'
    : 'other';
appendFileSync(${JSON.stringify(callsPath)}, kind + '\\n');
if (kind !== 'plan') {
  const deadline = Date.now() + 120000;
  while (existsSync(${JSON.stringify(hold)}) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  throw new Error('Unexpected call: ' + kind);
}
process.stdout.write(JSON.stringify(${JSON.stringify({ result: proposal })}));
`;
}

/** Every task review fails on F1 with the same fix brief, and the planner says it cannot help, so the run halts on the failed review. */
function rejectingTaskReviewPlanner(callsPath: string, proposal: typeof plan): string {
  const finding = {
    id: 'F1',
    kind: 'defect',
    severity: 'blocking',
    taskId: brief.id,
    criterionId: 'C1',
    file: TOTAL_FILE,
    line: null,
    text: 'total returns the wrong sum.',
    acceptance: null,
    checkIds: null,
  };
  return `import { appendFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const ids = (label) => {
  const value = prompt.match(new RegExp('^' + label + ' (.+)$', 'm'))?.[1].trim();
  return value === undefined || value === 'none' ? [] : value.split(',').map((id) => id.trim());
};
let kind;
let answer;
if (/^# (Task|Final) Implementation Review/m.test(prompt)) {
  kind = /^# Final Implementation Review/m.test(prompt) ? 'final-review' : 'task-review';
  answer = {
    tasks: ids('Task ids:').map((id) => ({ id, plan: 'met', note: '' })),
    criteria: ids('Criterion ids:').map((id) => ({ id, status: id === 'C1' ? 'fail' : 'pass', evidence: '' })),
    findings: [${JSON.stringify(finding)}],
    fixTasks: [{ ...${JSON.stringify(repairBrief)}, findingIds: ['F1'] }],
    rejected: [],
    ask: null,
  };
} else if (/^# Consult on a failing task$/m.test(prompt)) {
  kind = 'consult';
  answer = { answer: { diagnosis: 'No progress.', action: 'cannot', reason: 'It needs a decision.', next: null } };
} else {
  kind = 'plan';
  answer = ${JSON.stringify({ result: proposal })};
}
appendFileSync(${JSON.stringify(callsPath)}, kind + '\\n');
process.stdout.write(JSON.stringify(answer));
`;
}

function perBriefImplementer(callsPath: string): string {
  return `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const title = prompt.match(/^## Task: (.+)$/m)?.[1];
appendFileSync(${JSON.stringify(callsPath)}, 'implement ' + title + '\\n');
appendFileSync(${JSON.stringify(`${callsPath}.prompts`)}, prompt);
mkdirSync('src', { recursive: true });
for (const [file, source] of Object.entries(${JSON.stringify(BRIEF_FILES)}[title])) writeFileSync(file, source);
console.log('Implemented ' + title);
`;
}

/** A run under `workflow.review: task` with a seat, whose planner holds the task review. */
function prepareHeldTaskReview(target: StopContinueFixture, proposal: typeof plan) {
  const { callsPath, offlinePath } = prepareRun(target, null);
  const reviewHold = join(target.tmpDir, 'review-hold');
  writeFileSync(
    join(target.tmpDir, 'planner.mjs'),
    heldTaskReviewPlanner(callsPath, reviewHold, proposal),
  );
  writeFileSync(join(target.tmpDir, 'implementer.mjs'), perBriefImplementer(callsPath));
  const config = loadConfig(target.projectDir).config;
  writeConfig(target.projectDir, {
    ...config,
    workflow: { ...config.workflow, review: 'task' },
  });
  return {
    offlinePath,
    reviewHold,
    callsPath,
    calls: () => readFileSync(callsPath, 'utf8').split('\n').filter(Boolean),
    prompts: () => readFileSync(`${callsPath}.prompts`, 'utf8'),
  };
}

/** Starts the run, stops it during its first task review, and returns the session. `queued` is sent while that review runs. */
async function stopInTaskReview(
  { screen, until, write }: Pick<Tui, 'screen' | 'until' | 'write'>,
  target: StopContinueFixture,
  run: ReturnType<typeof prepareHeldTaskReview>,
  queued?: string,
): Promise<string> {
  await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
  writeFileSync(run.reviewHold, '');
  write('add a total helper');
  await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
  write(PTY_SUBMIT_INPUT);
  await vi.waitFor(() => expect(run.calls()).toContain('task-review'), { timeout: 120_000 });
  const sessionId = readActive(target.projectDir);
  if (sessionId === null) throw new Error('no active session');
  if (queued !== undefined) {
    write(queued);
    await until(() => expect(screen()).toContain(`› ${queued}`), { timeout: 1_000 });
    write(PTY_SUBMIT_INPUT);
    await vi.waitFor(() => expect(readState(target, sessionId).messageQueue).toHaveLength(1), {
      timeout: 30_000,
    });
  }
  write('\x1b');
  await until(() => expect(screen()).toContain('Stop now'), { timeout: 30_000 });
  await moveCursorTo(screen, write, '\x1b[B', /▌ Stop now/);
  write('\r');
  await vi.waitFor(
    () => {
      const state = readState(target, sessionId);
      expect(state.interruptedStep?.cut).toBe('mid-step');
      expect(state.pendingScheduledReview).toEqual({ afterTaskId: brief.id });
    },
    { timeout: 60_000 },
  );
  await until(() => expect(screen()).toContain('Session options'), { timeout: 30_000 });
  return sessionId;
}

it('e2e: a task review stopped after the last brief ends on a move to REVIEW None, and the run reaches Apply', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-task-review-last');
  const run = prepareHeldTaskReview(target, plan);
  let noSeatShown = false;
  let moved = false;
  let reviewNamed = false;
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      (shown) => {
        if (shown.includes(NO_SEAT_ERROR)) noSeatShown = true;
        if (moved && shown.includes(MESSAGE_REVIEW)) reviewNamed = true;
      },
      async ({ screen, until, write }) => {
        const sessionId = await stopInTaskReview({ screen, until, write }, target, run);
        await until(() => expect(screen()).toContain('Stopped at the review'), { timeout: 1_000 });

        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('○ Stopped at Apply'), { timeout: 1_000 });
        await until(() => expect(screen()).toContain('/ for a command…'), { timeout: 1_000 });
        moved = true;

        write('\r');
        await expect
          .poll(
            () => {
              const state = readState(target, sessionId);
              return state.lastFailure?.message ?? state.phase;
            },
            { timeout: 60_000 },
          )
          .toBe('complete');
        await until(() => expect(screen()).toContain(NONE_ROW), { timeout: 30_000 });
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        expect(readState(target, sessionId).pendingScheduledReview).toBeUndefined();
        expect(readState(target, sessionId).reviewStatus).toBe('none');
      },
    );
    expect(run.calls()).toEqual(['plan', `implement ${brief.title}`, 'task-review']);
    expect(noSeatShown).toBe(false);
    expect(reviewNamed).toBe(false);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a task review stopped before the next brief ends on a move to REVIEW None, and the next brief runs', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-task-review-next');
  const run = prepareHeldTaskReview(target, twoBriefPlan);
  let noSeatShown = false;
  let moved = false;
  let reviewNamed = false;
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      (shown) => {
        if (shown.includes(NO_SEAT_ERROR)) noSeatShown = true;
        if (moved && shown.includes(MESSAGE_REVIEW)) reviewNamed = true;
      },
      async ({ screen, until, write }) => {
        const sessionId = await stopInTaskReview({ screen, until, write }, target, run);

        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('○ Stopped at T002'), { timeout: 1_000 });
        moved = true;

        write('\r');
        await expect
          .poll(
            () => {
              const state = readState(target, sessionId);
              return state.lastFailure?.message ?? state.phase;
            },
            { timeout: 60_000 },
          )
          .toBe('complete');
        await until(() => expect(screen()).toContain(NONE_ROW), { timeout: 30_000 });
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        expect(readState(target, sessionId).pendingScheduledReview).toBeUndefined();
      },
    );
    expect(run.calls()).toEqual([
      'plan',
      `implement ${brief.title}`,
      'task-review',
      `implement ${secondBrief.title}`,
    ]);
    expect(noSeatShown).toBe(false);
    expect(reviewNamed).toBe(false);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a correction typed at rest after a cut task review and a move to REVIEW None reaches the next brief', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-task-review-words');
  const run = prepareHeldTaskReview(target, twoBriefPlan);
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell') throw new Error('the fixture plans with a shell seat');
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, idleWarnMs: 500, idleKillMs: 5_000 },
  });
  const words = 'also handle negative numbers';
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        writeFileSync(run.reviewHold, '');
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await vi.waitFor(() => expect(run.calls()).toContain('task-review'), { timeout: 120_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        await vi.waitFor(
          () => expect(readState(target, sessionId).interruptedStep?.step.kind).toBe('review'),
          { timeout: 60_000 },
        );
        await until(() => expect(screen()).toContain('Stopped at the review'), { timeout: 30_000 });

        write('\x1b');
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 1_000 });
        write('/sessions');
        await until(() => expect(screen()).toContain('▌ /sessions'), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toMatch(/Sessions · 1/), { timeout: 30_000 });
        await until(() => expect(screen()).toMatch(/▌/), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toContain('Stopped at T002 · type a correction'), {
          timeout: 30_000,
        });

        write(words);
        await until(() => expect(screen()).toContain(`› ${words}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
      },
    );
    expect(run.calls()).toEqual([
      'plan',
      `implement ${brief.title}`,
      'task-review',
      `implement ${secondBrief.title}`,
    ]);
    expect(run.prompts()).toContain(words);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a message queued in a task review names no seat after a move to REVIEW None with no brief left', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-task-review-queued');
  const run = prepareHeldTaskReview(target, plan);
  const words = 'also handle negative numbers';
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async ({ screen, until, write }) => {
        const sessionId = await stopInTaskReview({ screen, until, write }, target, run, words);

        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('○ Stopped at Apply'), { timeout: 1_000 });
        await until(() => expect(screen()).toContain('1 queued'), { timeout: 1_000 });
        expect(screen()).not.toContain('queued for BUILD');

        write('\r');
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
        expect(readState(target, sessionId).messageQueue.map((message) => message.text)).toEqual([
          words,
        ]);
      },
    );
    expect(run.calls()).toEqual(['plan', `implement ${brief.title}`, 'task-review']);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a correction typed on a failed task review after a move to REVIEW None reaches the next brief', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-failed-task-review');
  const run = prepareHeldTaskReview(target, twoBriefPlan);
  writeFileSync(
    join(target.tmpDir, 'planner.mjs'),
    rejectingTaskReviewPlanner(run.callsPath, twoBriefPlan),
  );
  const words = 'also handle negative numbers';
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async ({ screen, until, write }) => {
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await until(() => expect(screen()).toContain('Review again'), { timeout: 120_000 });
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');

        write('\x1b');
        await until(() => expect(screen()).toContain('Stop options'), { timeout: 1_000 });
        write('\x1b');
        await until(() => expect(screen()).toContain('Back to sessions'), { timeout: 1_000 });
        await moveCursorTo(screen, write, '\x1b[B', /▌ Back to sessions/);
        write('\r');
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        await moveReview({ screen, until, write }, target, 'none');
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 1_000 });
        write('/sessions');
        await until(() => expect(screen()).toContain('▌ /sessions'), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toMatch(/Sessions · 1/), { timeout: 30_000 });
        await until(() => expect(screen()).toMatch(/▌/), { timeout: 1_000 });
        write('\r');
        await until(() => expect(screen()).toContain('Type a correction'), { timeout: 30_000 });

        write(words);
        await until(() => expect(screen()).toContain(`› ${words}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await until(() => expect(screen()).toContain('Recovery  Continue'), { timeout: 30_000 });
        expect(screen()).not.toContain('Review again');
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
      },
    );
    expect(run.calls()).toEqual([
      'plan',
      `implement ${brief.title}`,
      'task-review',
      `implement ${repairBrief.title}`,
      'task-review',
      'consult',
      `implement ${secondBrief.title}`,
    ]);
    expect(run.prompts()).toContain(words);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

const NO_CORRECTION = 'This halt takes no typed correction. Choose an action.';
const CONTINUE_ROW = /Continue {2,}recommended/;
const NOTE_WORDS = 'mind the lockfile';

/** A run whose review fails with no progress, so it halts on the failed-review panel. */
function prepareFailedReview(
  target: StopContinueFixture,
  proposal: typeof plan,
  review: 'task' | 'end',
) {
  const run = prepareHeldTaskReview(target, proposal);
  writeFileSync(
    join(target.tmpDir, 'planner.mjs'),
    rejectingTaskReviewPlanner(run.callsPath, proposal),
  );
  const config = loadConfig(target.projectDir).config;
  writeConfig(target.projectDir, { ...config, workflow: { ...config.workflow, review } });
  return run;
}

/** Starts the run and waits for the failed-review panel. */
async function reachFailedReview(tui: Tui, target: StopContinueFixture): Promise<string> {
  const { screen, until, write } = tui;
  await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
  write('add a total helper');
  await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
  write(PTY_SUBMIT_INPUT);
  await until(() => expect(screen()).toContain('Review again'), { timeout: 120_000 });
  const sessionId = readActive(target.projectDir);
  if (sessionId === null) throw new Error('no active session');
  return sessionId;
}

/** Starts the run, waits for the failed-review panel, and moves REVIEW to None over it. */
async function moveToNoneOverFailedReview(tui: Tui, target: StopContinueFixture): Promise<string> {
  const sessionId = await reachFailedReview(tui, target);
  await moveReview(tui, target, 'none');
  await tui.until(() => expect(tui.screen()).not.toContain('Settings'), { timeout: 1_000 });
  return sessionId;
}

const NOTE_QUESTION = 'What should the fix change';

/**
 * Starts the run, picks Review again on the failed-review panel, and moves REVIEW to None while
 * the note question waits. The panel then asks again with the row that None gives. A new question
 * focuses its actions, so Tab hands the keys to the composer.
 */
async function moveToNoneAtNoteQuestion(tui: Tui, target: StopContinueFixture): Promise<string> {
  const { screen, until, write } = tui;
  const sessionId = await reachFailedReview(tui, target);
  write('\r');
  await until(() => expect(screen()).toContain(NOTE_QUESTION), { timeout: 30_000 });
  await moveReview(tui, target, 'none');
  await until(() => expect(screen()).not.toContain('Settings'), { timeout: 1_000 });
  await until(() => expect(screen()).toMatch(CONTINUE_ROW), { timeout: 10_000 });
  expect(screen()).not.toContain(NOTE_QUESTION);
  write('\t');
  await until(() => expect(screen()).toContain('tab back to the actions'), { timeout: 1_000 });
  return sessionId;
}

/** Sends words on the waiting panel: the halt refuses them, keeps them, and the run stays on it. */
async function expectWordsRefused(
  { screen, until, write }: Tui,
  target: StopContinueFixture,
  sessionId: string,
  run: ReturnType<typeof prepareFailedReview>,
): Promise<void> {
  const calls = run.calls();
  const halt = readState(target, sessionId).pendingRecovery;
  write(NOTE_WORDS);
  await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
  write(PTY_SUBMIT_INPUT);
  const shown = await until(
    () => {
      const frame = screen();
      expect(frame).toContain(NO_CORRECTION);
      return frame;
    },
    { timeout: 30_000 },
  );
  const refusalRow = shown.split('\n').find((row) => row.includes(NO_CORRECTION));
  if (refusalRow === undefined) throw new Error('the refusal is not on screen');
  expect(refusalRow).not.toContain(`✗ ${NO_CORRECTION}`);
  expect(refusalRow).not.toContain(`x ${NO_CORRECTION}`);
  await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
  expect(readState(target, sessionId).pendingRecovery).toEqual(halt);
  expect(run.calls()).toEqual(calls);
}

it.each(['task', 'end'] as const)(
  'e2e: a move to REVIEW None over a failed %s review with no brief left turns the row to Continue and refuses words',
  async (review) => {
    const target = createStopContinueFixture(() => '');
    const trustHome = useTrustHome(`review-none-panel-${review}`);
    const run = prepareFailedReview(target, plan, review);
    try {
      await inTui(
        target,
        trustHome.home,
        run.offlinePath,
        () => {},
        async (tui) => {
          const sessionId = await moveToNoneOverFailedReview(tui, target);
          await tui.until(() => expect(tui.screen()).toMatch(CONTINUE_ROW), { timeout: 10_000 });
          expect(tui.screen()).not.toContain('Review again');
          await expectWordsRefused(tui, target, sessionId, run);
        },
      );
    } finally {
      rmSync(run.reviewHold, { force: true });
      trustHome.restore();
      cleanupTempDir(target.tmpDir);
    }
  },
);

it('e2e: a failed review refuses Accept as is while the composer holds words, keeps them, and hands the keys to the composer', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-accept-refused');
  const run = prepareFailedReview(target, plan, 'end');
  const refusal = 'Accept as is takes no message. Clear the input first.';
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const { screen, until, write } = tui;
        const sessionId = await reachFailedReview(tui, target);
        await until(() => expect(screen()).toContain('Accept as is'), { timeout: 10_000 });
        write('\t');
        await until(() => expect(screen()).toContain('tab back to the actions'), {
          timeout: 10_000,
        });
        write(NOTE_WORDS);
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        write('\t');
        await until(() => expect(screen()).not.toContain('tab back to the actions'), {
          timeout: 10_000,
        });
        const halt = readState(target, sessionId).pendingRecovery;
        const calls = run.calls();

        await moveCursorTo(screen, write, '\x1b[B', /▌.*Accept as is/);
        write('\r');
        const shown = await until(
          () => {
            const frame = screen();
            expect(frame).toContain(refusal);
            return frame;
          },
          { timeout: 30_000 },
        );
        const refusalRow = shown.split('\n').find((row) => row.includes(refusal));
        if (refusalRow === undefined) throw new Error('the refusal is not on screen');
        expect(refusalRow).not.toContain(`✗ ${refusal}`);
        expect(refusalRow).not.toContain(`x ${refusal}`);
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        await until(() => expect(screen()).toContain('tab back to the actions'), {
          timeout: 10_000,
        });
        expect(readState(target, sessionId).pendingRecovery).toEqual(halt);
        expect(run.calls()).toEqual(calls);

        write(' now');
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS} now`), { timeout: 1_000 });
      },
    );
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move to REVIEW None over a failed task review with a brief left sends the words to the next brief', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-panel-brief-left');
  const run = prepareFailedReview(target, twoBriefPlan, 'task');
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const { screen, until, write } = tui;
        const sessionId = await moveToNoneOverFailedReview(tui, target);
        await until(() => expect(screen()).toMatch(CONTINUE_ROW), { timeout: 10_000 });
        expect(screen()).not.toContain('Review again');

        write(NOTE_WORDS);
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
      },
    );
    expect(run.calls()).toEqual([
      'plan',
      `implement ${brief.title}`,
      'task-review',
      `implement ${repairBrief.title}`,
      'task-review',
      'consult',
      `implement ${secondBrief.title}`,
    ]);
    expect(run.prompts()).toContain(NOTE_WORDS);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move to REVIEW None at the note question with no brief left shows the panel again and refuses words', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-note-question');
  const run = prepareFailedReview(target, plan, 'task');
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const sessionId = await moveToNoneAtNoteQuestion(tui, target);
        expect(readState(target, sessionId).pendingRecovery?.status).toBe('awaiting-user');
        await expectWordsRefused(tui, target, sessionId, run);
      },
    );
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a move to REVIEW None at the note question with a brief left sends the words to the next brief', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-note-question-brief-left');
  const run = prepareFailedReview(target, twoBriefPlan, 'task');
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const { screen, until, write } = tui;
        const sessionId = await moveToNoneAtNoteQuestion(tui, target);

        write(NOTE_WORDS);
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await expect
          .poll(() => readState(target, sessionId).phase, { timeout: 60_000 })
          .toBe('complete');
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 30_000 });
      },
    );
    expect(run.calls()).toEqual([
      'plan',
      `implement ${brief.title}`,
      'task-review',
      `implement ${repairBrief.title}`,
      'task-review',
      'consult',
      `implement ${secondBrief.title}`,
    ]);
    expect(run.prompts()).toContain(NOTE_WORDS);
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: a config file that does not load refuses words on the failed-review panel and keeps them, and End run still ends the run', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-bad-config');
  const run = prepareFailedReview(target, plan, 'task');
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const { screen, until, write } = tui;
        const sessionId = await reachFailedReview(tui, target);
        const calls = run.calls();
        const halt = readState(target, sessionId).pendingRecovery;
        writeFileSync(join(target.projectDir, SPLITBRIEF_DIR, 'config.yaml'), 'reviewer: [\n');

        write('\t');
        await until(() => expect(screen()).toContain('Type a correction'), { timeout: 1_000 });
        write(NOTE_WORDS);
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await until(() => expect(screen()).toContain('Malformed YAML in .splitbrief/config.yaml'), {
          timeout: 30_000,
        });
        await until(() => expect(screen()).toContain(`› ${NOTE_WORDS}`), { timeout: 1_000 });
        expect(readState(target, sessionId).pendingRecovery).toEqual(halt);
        expect(run.calls()).toEqual(calls);

        await until(() => expect(screen()).toContain('tab back to the actions'), {
          timeout: 1_000,
        });
        write('\t');
        await until(() => expect(screen()).toContain('▌'), { timeout: 1_000 });
        await moveCursorTo(screen, write, '\x1b[B', /▌.*End run/);
        write('\r');
        await expect
          .poll(() => readState(target, sessionId).closed?.as, { timeout: 60_000 })
          .toBe('ended');
        await until(() => expect(screen()).toContain('Run ended.'), { timeout: 1_000 });
        expect(run.calls()).toEqual(calls);
      },
    );
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it('e2e: continue --plain after a move to REVIEW None over a failed review names Continue', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-none-continue-line');
  const run = prepareFailedReview(target, plan, 'task');
  try {
    let sessionId = '';
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        sessionId = await moveToNoneOverFailedReview(tui, target);
      },
    );
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        run.offlinePath,
        'src/cli.ts',
        'continue',
        sessionId,
        '--plain',
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      {
        cwd: resolve(import.meta.dirname, '../../..'),
        env: { ...safeChildEnvironment(trustHome.home), XDG_STATE_HOME: target.stateHome },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain(
      `Continue with: splitbrief continue ${sessionId} --project ${target.projectDir}\nIn the terminal, choose Continue in the recovery panel.`,
    );
    expect(`${result.stdout}${result.stderr}`).not.toContain('Review again');
  } finally {
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});

/** The rejecting planner, holding its second task review until `release` exists. */
function secondReviewHeldPlanner(
  callsPath: string,
  release: string,
  proposal: typeof plan,
): string {
  return rejectingTaskReviewPlanner(callsPath, proposal)
    .replace(
      "import { appendFileSync } from 'node:fs';",
      "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
    )
    .replace(
      'process.stdout.write(JSON.stringify(answer));',
      `const reviews = readFileSync(${JSON.stringify(callsPath)}, 'utf8').split('\\n').filter((line) => line === 'task-review').length;
if (kind === 'task-review' && reviews === 2) {
  const deadline = Date.now() + 120000;
  while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}
process.stdout.write(JSON.stringify(answer));`,
    );
}

it('a message queued in a failed task review names BUILD on the next brief after a move to REVIEW None over its panel', async () => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('rr-fxpr-b-f1');
  const run = prepareFailedReview(target, twoBriefPlan, 'task');
  const release = join(target.tmpDir, 'review-release');
  writeFileSync(
    join(target.tmpDir, 'planner.mjs'),
    secondReviewHeldPlanner(run.callsPath, release, twoBriefPlan),
  );
  const words = 'also handle negative numbers';
  try {
    await inTui(
      target,
      trustHome.home,
      run.offlinePath,
      () => {},
      async (tui) => {
        const { screen, until, write } = tui;
        await until(() => expect(screen()).toContain('Describe your feature'), { timeout: 60_000 });
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await vi.waitFor(
          () => expect(run.calls().filter((call) => call === 'task-review')).toHaveLength(2),
          { timeout: 120_000 },
        );
        const sessionId = readActive(target.projectDir);
        if (sessionId === null) throw new Error('no active session');
        write(words);
        await until(() => expect(screen()).toContain(`› ${words}`), { timeout: 1_000 });
        write(PTY_SUBMIT_INPUT);
        await vi.waitFor(() => expect(readState(target, sessionId).messageQueue).toHaveLength(1), {
          timeout: 30_000,
        });
        writeFileSync(release, '');
        await until(() => expect(screen()).toContain('Review again'), { timeout: 120_000 });
        await until(() => expect(screen()).toContain('1 queued for REVIEW'), { timeout: 1_000 });

        await moveReview(tui, target, 'none');
        await until(() => expect(screen()).not.toContain('Settings'), { timeout: 1_000 });
        await until(() => expect(screen()).toMatch(CONTINUE_ROW), { timeout: 10_000 });
        await until(() => expect(screen()).toContain('1 queued for BUILD on T002'), {
          timeout: 10_000,
        });
      },
    );
  } finally {
    rmSync(release, { force: true });
    rmSync(run.reviewHold, { force: true });
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});
