import { afterEach, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { listVisualScenarios } from '#testing/visual/catalog.js';
import type { CliToolDetection } from '../../../core/discovery/detection/tool.js';
import { detectionStore } from '../../../stores/discovery/detection.js';
import { configStore } from '../../../stores/project/config.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { CrewStep } from './crew-step.js';

const HOME = '\u001B[H';
const NO_CONFIG_NOTE = 'No config.';
const REMEMBERED_NOTE = 'Refresh failed · remembered results';
const LIST_ENDS = ['PLAN', 'BUILD', 'REVIEW', 'Continue'];

const TOOLS = {
  ready: [
    cliDetectionFor('ready', 'claude-code'),
    cliDetectionFor('ready', 'codex'),
    cliDetectionFor('ready', 'opencode'),
  ],
  'signed-out': [
    cliDetectionFor('unauthenticated', 'claude-code'),
    cliDetectionFor('unauthenticated', 'codex'),
    cliDetectionFor('ready', 'opencode'),
  ],
  missing: [
    cliDetectionFor('unavailable', 'claude-code'),
    cliDetectionFor('unavailable', 'codex'),
    cliDetectionFor('ready', 'opencode'),
  ],
} satisfies Record<string, CliToolDetection[]>;

interface StepState {
  readonly cols: number;
  readonly rows: number;
  readonly tools: CliToolDetection[];
  readonly noConfig: boolean;
  readonly note?: string | undefined;
  readonly focusCrew?: boolean;
}

/** The frame of the crew step, with its cursor on PLAN or, with `focusCrew`, on the first crew. */
async function frameOf({ cols, rows, tools, noConfig, note, focusCrew = false }: StepState) {
  return withTempDir('crew-step', async (projectDir) => {
    resetAllStores();
    if (!noConfig) writeConfig(projectDir, makeConfig());
    configStore.load(projectDir);
    terminalSizeStore.__testReset({ cols, rows });
    detectionStore.setDetection({ providers: [], cliTools: tools });
    const ui = renderFeature(
      <CrewStep noConfig={noConfig} note={note} onContinue={() => {}} onExit={() => {}} />,
      { cols, rows },
    );
    try {
      await flushEffects();
      if (focusCrew) {
        ui.stdin.write(HOME);
        await flushEffects();
      }
      return stripAnsiStyles(ui.lastFrame() ?? '');
    } finally {
      ui.unmount();
    }
  });
}

const inView = (frame: string, word: string) =>
  frame.split('\n').some((row) => new RegExp(`(^|\\s)${word}(\\s|$)`, 'u').test(row));
const scrolls = (frame: string) => /[↑↓] (\d+ )?more/u.test(frame);
/** The panel row above the hint: blank, unless the rows above it overflow the panel. */
const aboveHint = (frame: string) => {
  const shown = frame.split('\n');
  return shown[shown.findIndex((row) => row.includes('↑↓ select')) - 1]?.trim();
};
const BLANK_PANEL_ROW = /^[|│] +[|│]$/u;

/** The sizes the visual catalog renders, each once. */
const CATALOG_SIZES = [
  ...new Map(
    listVisualScenarios()
      .flatMap(({ viewports }) => viewports)
      .map(({ cols, rows }) => [`${cols}x${rows}`, { cols, rows }]),
  ).values(),
];
/** The sizes the catalog renders Setup at. */
const SETUP_SIZES = new Set(
  listVisualScenarios()
    .filter(({ surface }) => surface.kind === 'screen' && surface.screen === 'setup')
    .flatMap(({ viewports }) => viewports.map(({ cols, rows }) => `${cols}x${rows}`)),
);

afterEach(resetAllStores);

describe('crew step', () => {
  it('keeps the 3 seats and Continue in view on a first run with signed-out tools at 60x18', async () => {
    const frame = await frameOf({
      cols: 60,
      rows: 18,
      tools: TOOLS['signed-out'],
      noConfig: true,
    });

    expect(
      LIST_ENDS.filter((word) => !inView(frame, word)),
      frame,
    ).toEqual([]);
    expect(frame).toContain('Sign in to');
    expect(frame).not.toContain(NO_CONFIG_NOTE);
  });

  it('counts each line of a wrapped No config note at 50x24', async () => {
    const frame = await frameOf({ cols: 50, rows: 24, tools: TOOLS.ready, noConfig: true });

    expect(frame).toMatch(/No config\. Setup saves +[|│]\n +[|│] +\.splitbrief\/config\.yaml\./u);
    expect(aboveHint(frame), frame).toMatch(BLANK_PANEL_ROW);
  });

  it.each(CATALOG_SIZES)(
    'shows a standing note only while the whole list fits under it at $cols x $rows',
    async ({ cols, rows }) => {
      const problems: string[] = [];
      for (const [tools, detections] of Object.entries(TOOLS)) {
        for (const noConfig of [true, false]) {
          for (const note of [undefined, REMEMBERED_NOTE]) {
            for (const focusCrew of [false, true]) {
              const frame = await frameOf({
                cols,
                rows,
                tools: detections,
                noConfig,
                note,
                focusCrew,
              });
              const hidden = LIST_ENDS.filter((word) => !inView(frame, word));
              const notes = [NO_CONFIG_NOTE, REMEMBERED_NOTE].filter((text) =>
                frame.includes(text),
              );
              const state = `${tools}${noConfig ? ', no config' : ''}${note ? ', remembered' : ''}${focusCrew ? ', crew focused' : ''}`;
              if (scrolls(frame) && notes.length > 0) {
                problems.push(`${notes.join(' + ')} over a scrolled list: ${state}`);
              }
              if (notes.length > 0 && !BLANK_PANEL_ROW.test(aboveHint(frame) ?? '')) {
                problems.push(`${notes.join(' + ')} pushes the hint up: ${state}`);
              }
              if (SETUP_SIZES.has(`${cols}x${rows}`) && hidden.length > 0) {
                problems.push(`hidden ${hidden.join(', ')}: ${state}`);
              }
            }
          }
        }
      }

      expect(problems).toEqual([]);
    },
  );
});
