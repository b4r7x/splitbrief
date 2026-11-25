import { afterEach, beforeEach, expect, it, onTestFinished } from 'vitest';
import { join } from 'node:path';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, type renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../src/engine/orchestrator/recovery/builders/retry.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { openHaltedRun } from '../helpers/halted-run-screen.js';
import { cli } from '../helpers/stop-continue-fixture.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;

let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
});

/** Reopens a saved question with the CLI state reader and the workflow screen. */
async function openSavedConsultHalt() {
  const projectDir = createTempDir('halt-review-rr-green8');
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

it('review F1: Skip brief chosen after paging the saved question at 60x9 shows the whole action', async () => {
  const { screen } = await openSavedConsultHalt();
  terminalSizeStore.__testReset({ cols: 60, rows: 9, isSmall: true });
  await flushEffects();
  const press = async (key: string) => {
    screen.stdin.write(key);
    await flushEffects();
  };
  const frame = () => stripAnsiStyles(screen.lastFrame());
  await press('\u001b[6~');
  expect(frame()).toMatch(/[▌|] r {2}Try again/u);
  await press('\u001b[B');
  await press('\u001b[B');

  expect(frame(), frame()).toMatch(/[▌|] s {2}Skip brief/u);
  expect(frame()).toMatch(/ends\s+with nothing built/u);
});

it('review F2: Decide for me at 40x12 points to the hidden actions above and below', async () => {
  const { screen } = await openSavedConsultHalt();
  terminalSizeStore.__testReset({ cols: 40, rows: 12, isSmall: true });
  await flushEffects();
  screen.stdin.write('\u001b[B');
  await flushEffects();
  const frame = stripAnsiStyles(screen.lastFrame());
  expect(frame).toMatch(/[▌|] d {2}Decide for me/u);
  expect(frame).not.toContain('Try again');
  expect(frame).not.toContain('Skip brief');

  expect(frame, frame).toMatch(/↑↓/u);
});
