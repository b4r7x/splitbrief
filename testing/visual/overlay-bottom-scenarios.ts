import { describe, expect, it } from 'vitest';
import { listVisualScenarios } from './catalog.js';
import type { ScenarioDefinition } from './contracts/catalog.js';
import { formatViewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import {
  createFrameGrid,
  SCENARIO_LOCATOR_SHARDS,
  scenarioLocatorShard,
} from './locators/scenario-locators.js';
import { checkOverlayBottom } from './overlay-bottom-rule.js';

/** Scenarios that open a full-height overlay, so a sweep that reads no panel fails. */
const OVERLAYS = new Set([
  'home-preparation-runner-trust',
  'overlay-command-palette',
  'overlay-help',
  'overlay-sessions',
  'overlay-skills-list',
  'overlay-skills-long',
  'setup-initial',
]);
/** Scenarios whose overlay shows a detail block, so a sweep that reads no block fails. */
const DETAIL_BLOCKS = new Set([
  'overlay-settings',
  'overlay-settings-end-checks',
  'overlay-skills-list',
  'overlay-skills-long',
]);

async function overlayBottoms(scenario: ScenarioDefinition) {
  const failures: string[] = [];
  let overlays = 0;
  let details = 0;
  for (const checkpoint of scenario.checkpoints) {
    for (const viewport of scenario.viewports) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const grid = await createFrameGrid(scenario, viewport, await handle.waitForCheckpoint());
        const result = checkOverlayBottom(grid.cells);
        if (result.overlay) overlays += 1;
        if (result.detail) details += 1;
        const label = `${checkpoint.id} ${formatViewport(viewport)}`;
        failures.push(...result.failures.map((failure) => `${label} ${failure}`));
      } finally {
        await handle.unmount();
      }
    }
  }
  return { failures, overlays, details };
}

/**
 * Renders every checkpoint of every scenario in `shard` at every viewport the scenario declares,
 * and checks each full-height overlay against the rule: the legend on the last content row, the
 * detail block right above it, and blank rows between the list and the block.
 */
export function describeOverlayBottomScenarios(shard: number): void {
  const scenarios = listVisualScenarios().filter(
    (_, index) => scenarioLocatorShard(index) === shard,
  );
  describe(`full-height overlays pin the detail block and the legend to the bottom · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, {
    timeout: 90_000,
  }, () => {
    for (const scenario of scenarios) {
      it(`${scenario.id} pins its overlay's detail block and legend to the bottom`, async () => {
        const { failures, overlays, details } = await overlayBottoms(scenario);
        expect(failures).toEqual([]);
        if (OVERLAYS.has(scenario.id)) expect(overlays).toBeGreaterThan(0);
        if (DETAIL_BLOCKS.has(scenario.id)) expect(details).toBeGreaterThan(0);
      });
    }
  });
}
