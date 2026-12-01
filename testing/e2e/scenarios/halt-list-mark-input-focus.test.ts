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
const LIST_MARK = / ([↑↓]+)( more)?( · tab)?(?= {2}… |$)/u;

let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
});

/** A saved halt the CLI reads back at the requested size. */
async function openHalt(halt: 'question' | 'dependency', cols: number, rows: number) {
  const projectDir = createTempDir('halt-list-mark-input-focus');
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
    heading: halt === 'dependency' ? 'Skip brief' : 'Try again',
    viewport: { cols, rows, isSmall: true },
  });
  ui = opened.screen;
  return opened.screen;
}

describe('e2e: the list mark of a short recovery panel while the input has focus', () => {
  it.each([
    { halt: 'question' as const, action: 'Decide for me', cols: 67, rows: 8, downs: 1 },
    { halt: 'dependency' as const, action: 'Skip brief', cols: 58, rows: 8, downs: 0 },
  ])(
    'shows the longest list mark its row holds beside $action on the 2-row panel of the $halt halt at $cols x $rows',
    async ({ halt, action, cols, rows, downs }) => {
      const screen = await openHalt(halt, cols, rows);
      for (let step = 0; step < downs; step++) {
        screen.stdin.write(DOWN);
        await flushEffects();
      }
      screen.stdin.write('\t');
      await flushEffects();
      const frame = stripAnsiStyles(screen.lastFrame());
      const lines = frame.split('\n').map((line) => line.trimEnd());
      const at = lines.findIndex((line) => line.includes(action));
      const top = lines.findLastIndex((line, index) => index < at && /[─-]{10}/u.test(line));
      const end = lines.findIndex((line, index) => index > at && /[─-]{10}/u.test(line));
      expect(at, frame).toBeGreaterThan(0);
      expect(end - top - 1, frame).toBe(2);
      const marks = lines.slice(top + 1, end).flatMap((row) => {
        const match = LIST_MARK.exec(row);
        if (match === null) return [];
        const [, arrows = '', more = '', tab = ''] = match;
        const shown = arrows + more + tab;
        const before = row.slice(0, match.index + 1);
        const room = before.length - before.trimEnd().length - 1 + getTerminalCellWidth(shown);
        const longest = [`${arrows} more · tab`, `${arrows} more`, arrows].find(
          (mark) => getTerminalCellWidth(mark) <= room,
        );
        return [{ shown, longest }];
      });
      expect(marks, frame).toHaveLength(1);
      expect(
        marks.map(({ shown }) => shown),
        frame,
      ).toEqual(marks.map(({ longest }) => longest));
    },
  );
});
