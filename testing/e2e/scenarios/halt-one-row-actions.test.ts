import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { flushEffects, type renderFeature } from '#testing/helpers/ink.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/retry.js';
import { openHaltedRun } from '../helpers/halted-run-screen.js';
import { cli } from '../helpers/stop-continue-fixture.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const DOWN = '\u001b[B';

let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
});

const solid = (value: string): string => value.replace(/[\s│▌|]+/gu, '');

/** A saved question halt the CLI reads back at the requested size. */
async function openHalt(compactRows?: number) {
  const projectDir = createTempDir('halt-one-row-actions');
  onTestFinished(() => cleanupTempDir(projectDir));
  const ref = { projectDir, sessionId: 'saved-halt' };
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  writeConfig(projectDir, makeConfig());
  saveState(ref, {
    ...createInitialState(task.title),
    phase: 'implementing',
    tasks: [task],
    pendingRecovery: buildRetryExhaustedRecoveryIssue({
      id: 'rec-question',
      task,
      phase: 'implementing',
      attempts: 3,
      question: QUESTION,
      allowRetryOverride: true,
      createdAt: '2026-10-11T00:00:00.000Z',
    }),
  });
  writeActive(ref);
  const target = { projectDir, stateHome: join(projectDir, 'state') };
  const status = await cli(target, ['status']);
  expect(status.exitCode, status.stderr).toBe(0);
  const opened = await openHaltedRun(target, {
    heading: compactRows === undefined ? 'Needs you' : 'Question:',
    draft: compactRows === undefined ? 'Read the locales from src/locales.ts' : undefined,
    viewport:
      compactRows === undefined
        ? { cols: 60, rows: 18, isSmall: true }
        : { cols: 80, rows: compactRows, isSmall: true },
  });
  ui = opened.screen;
  return opened.screen;
}

describe('e2e: a halt panel with one action row', () => {
  it('names ↑↓ select under a typed correction only when ↓ moves the action row', async () => {
    const screen = await openHalt();
    const frame = stripAnsiStyles(screen.lastFrame());
    const legend = frame.split('\n').find((row) => row.includes('tab back to the actions')) ?? '';
    expect(legend, frame).not.toBe('');
    expect(frame).toMatch(/Try again.*↓ more/u);
    screen.stdin.write(DOWN);
    await flushEffects();
    const moved = stripAnsiStyles(screen.lastFrame()).includes('Decide for me');
    expect(
      legend.includes('↑↓ select') && !moved,
      `the legend "${legend.trim()}" names ↑↓ select, but ↓ left Try again as the only action row`,
    ).toBe(false);
  });

  it('shows a live page key beside the whole Skip brief consequence at 80x8', async () => {
    const screen = await openHalt(8);
    screen.stdin.write(DOWN);
    await flushEffects();
    screen.stdin.write(DOWN);
    await flushEffects();
    const before = stripAnsiStyles(screen.lastFrame());
    const row = before.split('\n').find((line) => line.includes('Skip brief')) ?? '';
    expect(row, before).toContain('undoes brief file changes and ends with nothing built');
    expect(row, before).toMatch(/pgdn/u);
    screen.stdin.write('\u001b[6~');
    await flushEffects();
    const after = stripAnsiStyles(screen.lastFrame());
    expect(after).toContain('Question: greet.ts needs a locale table');
    expect(after).toContain('pgup');
    screen.stdin.write('\u001b[5~');
    await flushEffects();
    expect(stripAnsiStyles(screen.lastFrame())).toContain(row.trim());
  });

  it('wraps the selected Skip brief to keep its whole consequence and its ↑↓ mark at 80x9', async () => {
    const screen = await openHalt(9);
    screen.stdin.write(DOWN);
    await flushEffects();
    screen.stdin.write(DOWN);
    await flushEffects();
    const frame = stripAnsiStyles(screen.lastFrame());
    const lines = frame.split('\n');
    const at = lines.findIndex((line) => line.includes('Skip brief'));
    const end = lines.findIndex((line, index) => index > at && /[─-]{10}/u.test(line));
    const block = lines.slice(at, end);
    const summaryMark = / {2}…[^│|]*?\bpgdn\b/u;
    expect(at, frame).toBeGreaterThan(0);
    expect(frame).toMatch(summaryMark);
    expect(solid(block.map((line) => line.replace(summaryMark, '')).join('')), frame).toContain(
      solid('undoes brief file changes and ends with nothing built'),
    );
    expect(block.at(-1), frame).toMatch(/built\b.*↑↓/u);
  });

  it('shows the whole consequence of Decide for me in a one-row action window', async () => {
    const screen = await openHalt();
    screen.stdin.write('\t');
    await flushEffects();
    screen.stdin.write(DOWN);
    await flushEffects();
    const frame = stripAnsiStyles(screen.lastFrame());
    const row = frame.split('\n').find((line) => line.includes('Decide for me')) ?? '';
    expect(row, frame).not.toBe('');
    expect(solid(frame), `the action row reads "${row.trim()}"`).toContain(
      solid('lets the implementer decide'),
    );
  });
});
