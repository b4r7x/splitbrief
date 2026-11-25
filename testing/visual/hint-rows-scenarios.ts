import { describe, expect, it } from 'vitest';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { listVisualScenarios } from './catalog.js';
import type { ScenarioDefinition } from './contracts/catalog.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { findCutHintSegments, formatCutHintSegment, type HintFrame } from './hint-rows.js';
import { SCENARIO_LOCATOR_SHARDS, scenarioLocatorShard } from './locators/scenario-locators.js';

async function cutHintSegments(scenario: ScenarioDefinition): Promise<string[]> {
  const found: string[] = [];
  for (const checkpoint of scenario.checkpoints) {
    const frames: HintFrame[] = [];
    for (const viewport of scenario.viewports) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = await handle.waitForCheckpoint();
        frames.push({ viewport, text: stripTerminalControls(frame, { preserveLineBreaks: true }) });
      } finally {
        await handle.unmount();
      }
    }
    const label = `${scenario.id}/${checkpoint.id}`;
    found.push(...findCutHintSegments(frames).map((cut) => formatCutHintSegment(label, cut)));
  }
  return found;
}

/**
 * Renders every checkpoint of every scenario in `shard` at every viewport the scenario declares,
 * and checks each hint line, key legend and byline against the whole-segment rule.
 */
export function describeHintRowScenarios(shard: number): void {
  const scenarios = listVisualScenarios().filter(
    (_, index) => scenarioLocatorShard(index) === shard,
  );
  describe(`hint rows drop whole segments · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, {
    timeout: 90_000,
  }, () => {
    for (const scenario of scenarios) {
      it(`${scenario.id} shows no cut hint segment`, async () => {
        expect(await cutHintSegments(scenario)).toEqual([]);
      });
    }
  });
}
