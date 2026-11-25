import { afterAll, describe, expect, it, vi } from 'vitest';

// The fixtures read the clock and the zone when they load, so both are pinned to the capture's
// before any fixture module loads: a halt's reset then reads the same on every day and machine.
const realClock = await vi.hoisted(async () => {
  const { FIXED_CLOCK } = await import('./gallery/environment.js');
  const saved = { now: Date.now, tz: process.env.TZ };
  const pinned = Date.parse(FIXED_CLOCK);
  process.env.TZ = 'UTC';
  Date.now = () => pinned;
  return saved;
});

import { listVisualScenarios } from './catalog.js';
import type { CheckpointDefinition, ScenarioDefinition } from './contracts/catalog.js';
import { formatViewport, type Viewport, viewport } from './contracts/geometry.js';
import { fixtureHalt } from './fixtures/workflow/projections.js';
import { workflowFixtureProjectionFor } from './fixtures/workflow/registry.js';
import { checkFrame, checkLegendKeys, checkSelectedActions } from './panel-cut-rule.js';

afterAll(() => {
  Date.now = realClock.now;
  if (realClock.tz === undefined) delete process.env.TZ;
  else process.env.TZ = realClock.tz;
});

interface FrameCase {
  readonly id: string;
  readonly scenario: ScenarioDefinition;
  readonly checkpoint: CheckpointDefinition;
}

const WORKFLOW_CASES: readonly FrameCase[] = listVisualScenarios()
  .filter(
    (scenario) =>
      (scenario.surface.kind === 'screen' && scenario.surface.screen === 'workflow') ||
      scenario.id === 'workflow-stop-sheet-short',
  )
  .flatMap((scenario) =>
    scenario.checkpoints.map((checkpoint) => ({
      id: `${scenario.id} › ${checkpoint.id}`,
      scenario,
      checkpoint,
    })),
  );

function opensRecoveryPanel({ scenario, checkpoint }: FrameCase): boolean {
  const projection = workflowFixtureProjectionFor(scenario.id, checkpoint.id);
  return (
    projection !== undefined &&
    projection.inputMode === 'question' &&
    fixtureHalt(projection) !== undefined
  );
}

const PANEL_CASES = WORKFLOW_CASES.filter(opensRecoveryPanel);
const NOTICE_CASES = WORKFLOW_CASES.filter((frameCase) => !opensRecoveryPanel(frameCase));
const REQUIRED_SIZES = [
  viewport({ cols: 60, rows: 18 }),
  viewport({ cols: 80, rows: 24 }),
  viewport({ cols: 120, rows: 40 }),
];

/**
 * Checkpoints that never come at 60x18: two wait for a whole transcript row that only a wide screen
 * holds, and one clicks the rail, which a narrow screen does not show. They keep their own sizes.
 */
const WIDE_ONLY_CHECKPOINTS = new Set([
  'workflow-base-rerun-long-command',
  'workflow-check-timed-out',
  'workflow-rail-click-first-build',
]);

/** The sizes a scenario declares, then each required size it does not declare. */
function sizesOf(scenario: ScenarioDefinition): Viewport[] {
  if (WIDE_ONLY_CHECKPOINTS.has(scenario.id)) return [...scenario.viewports];
  const declared = (size: Viewport) =>
    scenario.viewports.some(({ cols, rows }) => cols === size.cols && rows === size.rows);
  return [...scenario.viewports, ...REQUIRED_SIZES.filter((size) => !declared(size))];
}

function checkCases(cases: readonly FrameCase[], panel: boolean) {
  describe.each(cases)('$id', ({ scenario, checkpoint }) => {
    const viewports = sizesOf(scenario);
    const sized = { ...scenario, viewports };
    // Each mount has its own timeout. Short panels have ten separate viewport renders.
    it.each(viewports.map((size) => ({ size, label: formatViewport(size) })))(
      '$label',
      async ({ size }) => {
        expect(await checkFrame(sized, checkpoint, size, { panel })).toEqual([]);
      },
    );
  });
}

describe('a recovery panel never hides a word without a mark and a key', () => {
  checkCases(PANEL_CASES, true);
});

describe('a notice or a menu under the transcript never cuts its words without a key', () => {
  checkCases(NOTICE_CASES, false);
});

function checkPanelCases(check: typeof checkLegendKeys, cases = PANEL_CASES) {
  describe.each(cases)('$id', ({ scenario, checkpoint }) => {
    const viewports = sizesOf(scenario);
    const sized = { ...scenario, viewports };
    it.each(viewports.map((size) => ({ size, label: formatViewport(size) })))(
      '$label',
      async ({ size }) => {
        expect(await check(sized, checkpoint, size)).toEqual([]);
      },
      30_000,
    );
  });
}

describe('an inline menu legend names only keys that change the panel', () => {
  checkPanelCases(checkLegendKeys, [
    ...PANEL_CASES,
    ...WORKFLOW_CASES.filter(({ scenario }) =>
      ['workflow-ready-empty-diff', 'workflow-ready-to-apply'].includes(scenario.id),
    ),
  ]);
});

describe('a recovery panel shows the selected action whole', () => {
  checkPanelCases(checkSelectedActions);
});
