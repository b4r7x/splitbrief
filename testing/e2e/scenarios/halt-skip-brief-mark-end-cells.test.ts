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
async function openHalt(cols: number, rows: number) {
  const projectDir = createTempDir('halt-skip-brief-mark-end-cells');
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
    heading: 'Try again',
    viewport: { cols, rows, isSmall: true },
  });
  ui = opened.screen;
  return opened.screen;
}

describe('e2e: the list mark beside a cut Skip brief on a two-row halt panel', () => {
  it.each([
    [43, 12, 's  Skip brief  undoes brief file changes and ends'],
    [44, 11, 's  Skip brief  undoes brief file changes and ends wit'],
    [49, 11, 's  Skip brief  undoes brief file changes and ends with nothing'],
  ])('keeps the list mark and the words of Skip brief at %ix%i: %s', async (cols, rows, words) => {
    const screen = await openHalt(cols, rows);
    screen.stdin.write(DOWN);
    await flushEffects();
    screen.stdin.write(DOWN);
    await flushEffects();
    const frame = stripAnsiStyles(screen.lastFrame());
    const lines = frame.split('\n');
    const at = lines.findIndex((line) => line.includes('Skip brief'));
    const end = lines.findIndex((line, index) => index > at && /[─-]{10}/u.test(line));
    expect(at, frame).toBeGreaterThan(0);
    expect(end - at, frame).toBe(2);
    const panel = lines.slice(at, end);
    expect(panel.join('\n'), frame).toMatch(/ ↑↓ *$/mu);
    const shown = panel
      .map((line) =>
        line
          .trimEnd()
          .replace(/ +[↑↓]+(?: more)?$/u, '')
          .replace(/…$/u, ''),
      )
      .join('');
    expect(solid(shown), frame).toContain(solid(words));
  });
});
