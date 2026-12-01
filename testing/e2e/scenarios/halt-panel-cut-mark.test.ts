import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { join } from 'node:path';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/retry.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { taskId } from '../../../src/core/schemas/task.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { buildReviewFailedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/review-failed.js';
import { conversationScrollStore } from '../../../src/stores/workflow/conversation-scroll.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { ruleRows } from '#testing/helpers/rule-rows.js';
import { flushEffects, type renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { openHaltedRun } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;

/**
 * The planner's reason on the task-review no-progress halt the visual fixture renders, long enough
 * to outrun every summary budget a short panel holds.
 */
const PLANNER_REASON = `The type test needs a decision on what alpha exports. ${'word '.repeat(70)}alpha-reason-end`;

/** Writes nothing and reports itself blocked on a long question, on every attempt. */
function blockedImplementerScript(): string {
  return `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ status: 'blocked', question: QUESTION, filesNeeded: [] }))});
`;
}

const ASK_USER = JSON.stringify({
  answer: {
    diagnosis: 'The implementer is blocked on the locale source.',
    action: 'ask-user',
    question: QUESTION,
    whyOnlyUserCanAnswer: 'Only you know which file holds the locales.',
    choices: null,
    default: null,
  },
});

/** The headless run halts when the planner asks a question without a default. */
function askingConsult(): string {
  return `(prompt) => {
  const heading = prompt.split('\\n').find((line) => line.startsWith('# '));
  return heading === '# Consult on a failing task' || heading === '# Consult continued'
    ? ${JSON.stringify(ASK_USER)}
    : undefined;
}`;
}

const REASON = 'No locale service exists in this repository.';

const CANNOT = JSON.stringify({
  answer: {
    diagnosis: 'The greeting needs a locale service.',
    action: 'cannot',
    reason: REASON,
    next: 'skip-brief',
  },
});

/** The planner answers the consult that the brief cannot be done. */
function cannotConsult(): string {
  return `(prompt) => {
  const heading = prompt.split('\\n').find((line) => line.startsWith('# '));
  return heading === '# Consult on a failing task' || heading === '# Consult continued'
    ? ${JSON.stringify(CANNOT)}
    : undefined;
}`;
}

let fixture: StopContinueFixture | undefined;
let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

/** Runs the fixture until nobody answers the planner's question and opens the halt on the run screen. */
async function openConsultHalt() {
  fixture = createStopContinueFixture(blockedImplementerScript, {
    consult: askingConsult,
  });
  const halted = await cli(fixture, ['start', 'smoke']);
  expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);

  const opened = await openHaltedRun(fixture, { heading: 'Needs you' });
  ui = opened.screen;
  return opened;
}

/**
 * The task-review no-progress halt of `workflow-recovery-task-review-no-progress` on a run the CLI
 * left halted. Its only fact is the planner's reason, so the blank row under the headline is the
 * one row the summary can spend on the reason itself.
 */
async function openNoProgressHalt() {
  fixture = createStopContinueFixture(blockedImplementerScript, { consult: askingConsult });
  const halted = await cli(fixture, ['start', 'smoke']);
  expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);

  const projectDir = await canonicalizeProjectDir({ project: fixture.projectDir });
  const sessionId = readActive(projectDir);
  if (sessionId === null) throw new Error('The halted run saved no session');
  const ref = { projectDir, sessionId };
  const state = loadState(ref);
  if (state === null) throw new Error('The halted run saved no state');
  saveState(ref, {
    ...state,
    pendingRecovery: buildReviewFailedRecoveryIssue({
      id: 'rec_no_progress_replay',
      blocking: 1,
      noProgress: ['F1'],
      fixCycle: 2,
      cannot: PLANNER_REASON,
      phase: 'implementing',
      scope: 'task',
      afterTaskId: taskId('T002'),
      createdAt: '2026-09-24T00:00:00.000Z',
    }),
  });

  const opened = await openHaltedRun(fixture, { heading: 'Needs you' });
  ui = opened.screen;
  return opened;
}

/** Reopens a saved question with the CLI state reader and the workflow screen. */
async function openSavedConsultHalt() {
  const projectDir = createTempDir('halt-question-replay');
  onTestFinished(() => cleanupTempDir(projectDir));
  const ref = { projectDir, sessionId: 'saved-halt' };
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  const issue = buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task,
    phase: 'implementing',
    attempts: 3,
    question: QUESTION,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  });
  writeConfig(projectDir, makeConfig());
  saveState(ref, {
    ...createInitialState(task.title),
    phase: 'implementing',
    tasks: [task],
    pendingRecovery: issue,
  });
  writeActive(ref);
  const target = { projectDir, stateHome: join(projectDir, 'state') };
  const status = await cli(target, ['status']);
  expect(status.exitCode, status.stderr).toBe(0);
  const opened = await openHaltedRun(target, { heading: 'Needs you' });
  ui = opened.screen;
  return opened;
}

describe('e2e: a halt panel too short for its text', () => {
  it('shows the whole question, marks the cut lines at 80x24, and keeps the actions and the legend', async () => {
    const opened = await openConsultHalt();
    expect(opened.state.pendingRecovery).toMatchObject({
      reason: 'retry-exhausted',
      details: expect.arrayContaining([`Question: ${QUESTION}`]),
    });

    const wide = stripAnsiStyles(opened.screen.lastFrame());
    expect(wide).toContain('Which file holds the locales?');
    expect(wide).not.toContain('...');

    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    await flushEffects();
    const frame = stripAnsiStyles(opened.screen.lastFrame());

    expect(frame).toMatch(/… \d+ more lines/);
    expect(frame).toContain('Skip brief');
    expect(frame).toContain('End run');
    expect(frame).toContain('↑↓ select · ⏎ confirm');
  });

  it.each([
    [60, 18],
    [80, 24],
    [100, 20],
    [140, 16],
    [140, 17],
    [80, 16],
  ])('reopens the saved halt with readable actions and question at %dx%d', async (cols, rows) => {
    const opened = await openSavedConsultHalt();
    terminalSizeStore.__testReset({ cols, rows, isSmall: true });
    await flushEffects();
    const actions = [
      ['r', 'Try again', ''],
      ['d', 'Decide for me', 'lets the implementer decide'],
      ['s', 'Skip brief', 'undoes brief file changes and ends with nothing built'],
      ['a', 'End run', ''],
    ];
    for (const [key, action, consequence] of actions) {
      const frame = stripAnsiStyles(opened.screen.lastFrame());
      const text = frame.replace(/[│|\s]/gu, '');
      expect(frame).toContain(`${glyph('liveBar')} ${key}  ${action}`);
      expect(text).toContain(`${action}${consequence}`.replace(/\s/gu, ''));
      if (cols === 60 && rows === 18) {
        const lines = frame.split('\n');
        const composer = lines.findIndex((line) => /^\s*[+╭]/u.test(line));
        expect(ruleRows(lines, 60), frame).toHaveLength(1);
        expect(lines[composer - 1], frame).toMatch(/↑↓ select/u);
        expect(frame).toContain('Needs you · T001 needs your answer');
        expect(frame).toContain('the brief names no locale source. Which file holds');
      }
      if (!text.includes(QUESTION.replace(/\s/gu, ''))) {
        expect(frame).toContain('Needs you · T001 needs your answer');
        expect(frame).toContain('Question: greet.ts needs a locale table,');
        expect(frame).toMatch(/… \d+ more lines/u);
        expect(frame).toMatch(/\bpgdn\b/u);

        opened.screen.stdin.write('\u001b[6~');
        await flushEffects();
        const next = stripAnsiStyles(opened.screen.lastFrame()).replace(/[│|\s]/gu, '');
        expect(next).toContain('Whichfileholdsthelocales?');
        opened.screen.stdin.write('\u001b[5~');
        await flushEffects();
      }
      opened.screen.stdin.write('\u001b[B');
      await flushEffects();
    }
  });

  it('keeps the task and its files under the long question at 80x24', async () => {
    const opened = await openConsultHalt();

    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    await flushEffects();
    const frame = stripAnsiStyles(opened.screen.lastFrame());

    const question = frame.indexOf('Question: greet.ts needs');
    expect(question).toBeGreaterThan(-1);
    expect(question).toBeLessThan(frame.indexOf('Brief T001'));
    expect(frame).toContain('Files src/greet.ts');
  });

  it('keeps the cut planner reason above the task review actions at 60x18', async () => {
    const opened = await openNoProgressHalt();
    expect(opened.state.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      details: [`Planner said: ${PLANNER_REASON}`],
    });

    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    await flushEffects();
    const rows = stripAnsiStyles(opened.screen.lastFrame()).split('\n');

    const headline = rows.findLastIndex((row) =>
      row.includes('Needs you · Review T002 made no progress on F1'),
    );
    expect(headline, rows.join('\n')).toBeGreaterThan(-1);
    const actions = rows.findIndex(
      (row, index) => index > headline && row.includes('Review again'),
    );
    const reasonStart = rows.findIndex((row) => row.includes('Planner said: The type test'));
    expect(reasonStart, rows.join('\n')).toBeGreaterThan(headline);
    expect(actions, rows.join('\n')).toBeGreaterThan(reasonStart);
    const reason = rows.slice(reasonStart, actions).map(panelRow);
    expect(reason.length, rows.join('\n')).toBeGreaterThanOrEqual(2);
    for (const reasonRow of reason) expect(reasonRow, rows.join('\n')).not.toBe('');
    expect(reason[0]).toContain('Planner said: The type test');
    expect(reason.at(-1), rows.join('\n')).toMatch(/…$/);
    expect(rows.join('\n')).toContain('End run');
    expect(rows.join('\n')).toContain('↑↓ select · ⏎ confirm');
  });

  it.each([
    [60, 18, 'wraps'],
    [100, 20, 'fits'],
  ])('keeps the row of a cannot answer on a %dx%d panel, where it %s', async (cols, rows) => {
    fixture = createStopContinueFixture(blockedImplementerScript, { consult: cannotConsult });
    const halted = await cli(fixture, ['start', 'smoke']);
    expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
    const opened = await openHaltedRun(fixture, { heading: 'Needs you' });
    ui = opened.screen;

    terminalSizeStore.__testReset({ cols, rows, isSmall: true });
    await flushEffects();
    const frame = stripAnsiStyles(opened.screen.lastFrame());

    expect(frame).toContain('T001: the planner says it cannot be done');
    expect(frame).toContain('Planner said: No locale service exists');
    expect(frame).not.toContain('Decide for me');
    expect(frame).toContain('End run');
    expect(frame).toContain('↑↓ select · ⏎ confirm');
  });

  it('pages a saved question without moving the transcript behind the menu', async () => {
    const { screen } = await openSavedConsultHalt();
    terminalSizeStore.__testReset({ cols: 60, rows: 12, isSmall: true });
    await flushEffects();
    const frame = () => stripAnsiStyles(screen.lastFrame());
    const first = frame();
    expect(first).toContain('pgdn question');
    expect(first).not.toContain('pgup');
    const position = conversationScrollStore.get().scrollOffset;

    screen.stdin.write('\u001b[6~');
    await flushEffects();
    expect(frame()).not.toBe(first);
    expect(frame()).toContain('pgup');
    expect(conversationScrollStore.get().scrollOffset).toBe(position);

    screen.stdin.write('\u001b[5~');
    await flushEffects();
    expect(frame()).toBe(first);
    expect(conversationScrollStore.get().scrollOffset).toBe(position);
  });

  it('shows the paging key and reads the rest of a saved question from the composer', async () => {
    const { screen } = await openSavedConsultHalt();
    terminalSizeStore.__testReset({ cols: 60, rows: 12, isSmall: true });
    await flushEffects();
    screen.stdin.write('\t');
    await flushEffects();

    const before = stripAnsiStyles(screen.lastFrame());
    expect(before).toMatch(/… \d+ more lines pgdn\b/u);
    expect(before).not.toContain('locales?');
    const transcriptOffset = conversationScrollStore.get().scrollOffset;

    for (let page = 0; page < 8; page++) {
      if (stripAnsiStyles(screen.lastFrame()).includes('locales?')) break;
      screen.stdin.write('\u001b[6~');
      await flushEffects();
    }
    expect(stripAnsiStyles(screen.lastFrame())).toContain('locales?');
    screen.stdin.write('\u001b[5~');
    await flushEffects();
    expect(stripAnsiStyles(screen.lastFrame())).not.toContain('locales?');
    expect(conversationScrollStore.get().scrollOffset).toBe(transcriptOffset);
  });

  it('keeps the chosen action while the terminal shrinks to 12 rows', async () => {
    const { screen } = await openSavedConsultHalt();
    screen.stdin.write('\u001b[B');
    await flushEffects();
    for (const rows of [16, 15, 14, 13, 12]) {
      terminalSizeStore.__testReset({ cols: 140, rows, isSmall: true });
      await flushEffects();
      const frame = stripAnsiStyles(screen.lastFrame());
      expect(frame).toMatch(/d\s+Decide for me/);
      expect(frame).toContain('Question: greet.ts needs');
      if (!frame.includes('Which file holds the locales?')) {
        screen.stdin.write('\u001b[6~');
        await flushEffects();
        expect(stripAnsiStyles(screen.lastFrame())).toContain('Which file holds the locales?');
        screen.stdin.write('\u001b[5~');
        await flushEffects();
      }
    }
  });
});

/** The words of a panel row, inside its border and its padding. */
function panelRow(row: string | undefined): string {
  return ((row ?? '').split(/[│|]/u)[1] ?? '').trim();
}
