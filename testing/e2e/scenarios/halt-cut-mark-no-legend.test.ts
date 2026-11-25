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
  const projectDir = createTempDir('halt-cut-mark-review');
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

it('review F1: Try again at 60x10 names the page key while the saved question is cut', async () => {
  const { screen } = await openSavedConsultHalt();
  terminalSizeStore.__testReset({ cols: 60, rows: 10, isSmall: true });
  await flushEffects();

  const before = stripAnsiStyles(screen.lastFrame());
  expect(before).toMatch(/[▌|] r {2}Try again/u);
  expect(before).toContain('Question: greet.ts needs a locale table');
  screen.stdin.write('\u001b[6~');
  await flushEffects();
  expect(stripAnsiStyles(screen.lastFrame())).not.toBe(before);
  expect(before, before).toContain('pgdn');
});

it('opens the summary from the whole Skip brief action at 60x9 and returns to it', async () => {
  const { screen } = await openSavedConsultHalt();
  terminalSizeStore.__testReset({ cols: 60, rows: 9, isSmall: true });
  await flushEffects();
  const press = async (key: string) => {
    screen.stdin.write(key);
    await flushEffects();
  };
  await press('\u001b[B');
  await press('\u001b[B');

  const frame = () => stripAnsiStyles(screen.lastFrame());
  const before = frame();
  expect(before).toMatch(/[▌|] s {2}Skip brief/u);
  expect(before).toMatch(/ends\s+with nothing built/u);
  await press('\u001b[6~');
  expect.soft(frame()).toContain('Needs you');
  expect.soft(frame()).not.toBe(before);
  expect.soft(before).toContain('pgdn');
  await press('\u001b[5~');
  expect(frame()).toBe(before);
});

it('points up from End run while the composer has focus', async () => {
  const { screen } = await openSavedConsultHalt();
  terminalSizeStore.__testReset({ cols: 60, rows: 10, isSmall: true });
  await flushEffects();
  for (const key of ['\u001b[B', '\u001b[B', '\u001b[B', '\t']) {
    screen.stdin.write(key);
    await flushEffects();
  }

  const frame = stripAnsiStyles(screen.lastFrame());
  expect(frame).toContain('End run');
  expect(frame).toContain('↑ more');
  expect(frame).not.toContain('↓ more');
});
