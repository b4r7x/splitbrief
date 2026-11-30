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
import { buildDependencyBlockedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/brief-blocked.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/retry.js';
import { getTerminalCellWidth } from '../../../src/utils/display-text/width.js';
import { openHaltedRun } from '../helpers/halted-run-screen.js';
import { cli } from '../helpers/stop-continue-fixture.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const DOWN = '\u001b[B';
const LIST_MARK = /[↑↓]+(?: more)?$/u;
const PAGE_KEY = /\b(?:pgup\/pgdn|pgup|pgdn)$/u;

let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
});

/** A saved halt the CLI reads back at the requested size. */
async function openHalt(
  halt: 'question' | 'short question' | 'dependency',
  cols: number,
  rows: number,
) {
  const projectDir = createTempDir('halt-skip-brief-mark-right-edge');
  onTestFinished(() => cleanupTempDir(projectDir));
  const ref = { projectDir, sessionId: 'saved-halt' };
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  const blocker = makeTask({ id: 'T002', title: 'Prepare the locale source', status: 'skipped' });
  writeConfig(projectDir, makeConfig());
  saveState(ref, {
    ...createInitialState(task.title),
    phase: 'implementing',
    tasks: halt === 'dependency' ? [blocker, task] : [task],
    pendingRecovery:
      halt === 'dependency'
        ? buildDependencyBlockedRecoveryIssue({
            id: 'rec-dependency',
            task,
            blockedByTasks: [blocker],
            createdAt: '2026-10-11T00:00:00.000Z',
          })
        : buildRetryExhaustedRecoveryIssue({
            id: 'rec-question',
            task,
            phase: 'implementing',
            attempts: 3,
            question: halt === 'question' ? QUESTION : 'Which file holds the locales?',
            allowRetryOverride: true,
            createdAt: '2026-10-11T00:00:00.000Z',
          }),
  });
  writeActive(ref);
  const target = { projectDir, stateHome: join(projectDir, 'state') };
  const status = await cli(target, ['status']);
  expect(status.exitCode, status.stderr).toBe(0);
  const opened = await openHaltedRun(target, {
    heading: halt === 'dependency' ? 'Skip brief' : 'Try again',
    viewport: { cols, rows, isSmall: true },
  });
  ui = opened.screen;
  return opened.screen;
}

describe('e2e: the marks beside a cut Skip brief end in one column', () => {
  it.each([
    { halt: 'question' as const, cols: 46, rows: 12, downs: 2, panelRows: 3, mark: '↑↓ more' },
    { halt: 'dependency' as const, cols: 44, rows: 10, downs: 0, panelRows: 2, mark: '↓' },
    { halt: 'dependency' as const, cols: 42, rows: 12, downs: 0, panelRows: 3, mark: '↓ more' },
    {
      halt: 'short question' as const,
      cols: 42,
      rows: 15,
      downs: 2,
      panelRows: 5,
      mark: '↑↓ more',
    },
  ])(
    'ends the list mark $mark and the page key in one column on the $panelRows-row panel of the $halt halt at $cols x $rows',
    async ({ halt, cols, rows, downs, panelRows, mark }) => {
      const screen = await openHalt(halt, cols, rows);
      for (let step = 0; step < downs; step++) {
        screen.stdin.write(DOWN);
        await flushEffects();
      }
      const frame = stripAnsiStyles(screen.lastFrame());
      const lines = frame.split('\n').map((line) => line.trimEnd());
      const at = lines.findIndex((line) => line.includes('Skip brief'));
      const top = lines.findLastIndex((line, index) => index < at && /[─-]{10}/u.test(line));
      const end = lines.findIndex((line, index) => index > at && /[─-]{10}/u.test(line));
      expect(at, frame).toBeGreaterThan(0);
      expect(end - top - 1, frame).toBe(panelRows);
      const panel = lines.slice(top + 1, end);
      const listMarkRows = panel.filter((line) => LIST_MARK.test(line));
      const pageKeyRows = panel.filter((line) => PAGE_KEY.test(line));
      expect(
        listMarkRows.map((line) => LIST_MARK.exec(line)?.[0]),
        frame,
      ).toEqual([mark]);
      expect(pageKeyRows, frame).not.toHaveLength(0);
      const ends = new Set([...listMarkRows, ...pageKeyRows].map(getTerminalCellWidth));
      expect([...ends], frame).toHaveLength(1);
    },
  );
});
