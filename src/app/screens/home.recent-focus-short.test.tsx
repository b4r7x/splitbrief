import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { saveSummary } from '../../core/sessions/io.js';
import { loadOwnerWorkflowState } from '../../core/state/resume-hydration.js';
import { sessionsStore } from '../../stores/project/sessions.js';
import { configStore } from '../../stores/project/config.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { HomeScreen, type HomeScreenDeps } from './home.js';

vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

const CTRL_R = '\x12';
const ESC = '\u001b';
const ROW_KEYS = /↑↓ select|⏎ open|y copy/u;

const DEPS: HomeScreenDeps = {
  prepareExecution: vi.fn<HomeScreenDeps['prepareExecution']>(),
  sessionSelect: {
    applying: () => false,
    loadResumeState: loadOwnerWorkflowState,
    prepareResume: vi.fn<HomeScreenDeps['sessionSelect']['prepareResume']>(),
    hydrateRun: async () => {},
  },
};

let projectDir = '';

function renderShortHome(cols: number, rows: number) {
  terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 100 });
  for (const index of [0, 1]) {
    saveSummary(
      { projectDir, sessionId: `short-home-${index}` },
      makeSession({
        id: `short-home-${index}`,
        feature: `short home feature ${index}`,
        status: 'open',
        summary: null,
        startedAt: 1_700_000_000 + index,
      }),
    );
  }
  sessionsStore.load(projectDir);
  return renderFeature(<HomeScreen commands={[]} onRuntimeCommand={() => {}} deps={DEPS} />, {
    cols,
    rows,
  });
}

describe('Ctrl+R on a short Home with a saved crew and two runs', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    projectDir = createTempDir('home-recent-focus-short');
    writeConfigYaml(projectDir, { planner: { kind: 'cli', tool: 'claude-code' } });
    configStore.load(projectDir);
  });

  afterEach(() => {
    resetAllStores();
    cleanupTempDir(projectDir);
    projectDir = '';
  });

  it.each([
    [60, 16],
    [80, 16],
    [120, 17],
  ])('names a row key only above a session row that shows, at %ix%i', async (cols, rows) => {
    const ui = renderShortHome(cols, rows);
    try {
      await flushEffects();
      ui.stdin.write(CTRL_R);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      const legend = frame.split('\n').find((line) => line.includes('esc back')) ?? '';
      const rowKeys = legend.match(new RegExp(ROW_KEYS, 'gu')) ?? [];
      const shownRows = frame.split('\n').filter((line) => line.includes('short home feature'));
      expect(
        rowKeys.length === 0 || shownRows.length > 0,
        `${rowKeys.join(', ')} with no session row\n${frame}`,
      ).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it.each([
    [60, 16],
    [80, 16],
    [120, 17],
  ])('leaves the recent sessions focus on esc after Ctrl+R, at %ix%i', async (cols, rows) => {
    const ui = renderShortHome(cols, rows);
    try {
      await flushEffects();
      ui.stdin.write(CTRL_R);
      await flushEffects();
      ui.stdin.write(ESC);
      await vi.waitFor(() => {
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).not.toContain('esc back');
        expect(frame).toContain('ctrl+p commands');
      });
    } finally {
      ui.unmount();
    }
  });
});
