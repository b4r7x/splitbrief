import { describe, expect, it } from 'vitest';
import { skillsStore } from '../../src/stores/project/skills.js';
import { listVisualScenarios } from './catalog.js';
import type { ScenarioDefinition } from './contracts/catalog.js';
import { formatViewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import {
  createFrameGrid,
  SCENARIO_LOCATOR_SHARDS,
  scenarioLocatorShard,
} from './locators/scenario-locators.js';
import { checkSkillRows } from './skill-row-rule.js';

/** Scenarios that show a list of skills, so a sweep that reads no skill row fails. */
const SKILL_LISTS = new Set([
  'home-skills-completion',
  'overlay-command-palette-attached-skill',
  'overlay-command-palette-typed-skill',
  'overlay-skills-list',
  'overlay-skills-long',
]);

async function skillRows(scenario: ScenarioDefinition) {
  const failures: string[] = [];
  let rows = 0;
  for (const checkpoint of scenario.checkpoints) {
    for (const viewport of scenario.viewports) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const grid = await createFrameGrid(scenario, viewport, await handle.waitForCheckpoint());
        const result = checkSkillRows(grid.cells, skillsStore.get().available);
        rows += result.rows;
        const label = `${checkpoint.id} ${formatViewport(viewport)}`;
        failures.push(...result.failures.map((failure) => `${label} ${failure}`));
      } finally {
        await handle.unmount();
      }
    }
  }
  return { failures, rows };
}

/**
 * Renders every checkpoint of every scenario in `shard` at every viewport the scenario declares,
 * and checks that each skill a list shows takes one row, its description whole or cut with `…`.
 */
export function describeSkillRowScenarios(shard: number): void {
  const scenarios = listVisualScenarios().filter(
    (_, index) => scenarioLocatorShard(index) === shard,
  );
  describe(`every skill in a list takes one row · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, () => {
    for (const scenario of scenarios) {
      it(`${scenario.id} shows each skill of a list on one row`, async () => {
        const { failures, rows } = await skillRows(scenario);
        expect(failures).toEqual([]);
        if (SKILL_LISTS.has(scenario.id)) expect(rows).toBeGreaterThan(0);
      });
    }
  });
}
