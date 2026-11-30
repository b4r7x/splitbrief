import { describe, expect, it } from 'vitest';
import { listVisualScenarios } from './catalog.js';
import { frameArtifactKey } from './contracts/artifact-identity.js';
import type { ScenarioDefinition } from './contracts/catalog.js';
import { formatViewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { checkListRowEnds } from './list-row-end-rule.js';
import { SCENARIO_LOCATOR_SHARDS, scenarioLocatorShard } from './locators/scenario-locators.js';
import { parseTerminalFrame } from './terminal/parse.js';

/** Scenarios whose lists hold right-side values, so a sweep that reads no highlight fails. */
const LISTS_WITH_VALUES = new Set([
  'home-recent-sessions',
  'home-skills-completion',
  'overlay-command-palette',
  'overlay-command-palette-attached-skill',
  'overlay-planner-picker',
  'overlay-sessions',
  'overlay-settings',
  'overlay-settings-end-checks',
  'overlay-skills-list',
  'overlay-skills-long',
  'setup-signed-out-tools',
  'setup-first-run-signed-out',
  'setup-crew-reason-states',
  'workflow-approval-confirm-short',
  'workflow-question-overflow',
  'workflow-recovery-apply-conflict',
]);

async function listRowEnds(scenario: ScenarioDefinition) {
  const failures: string[] = [];
  let values = 0;
  for (const checkpoint of scenario.checkpoints) {
    for (const viewport of scenario.viewports) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const ansi = await handle.waitForCheckpoint();
        const provenance = {
          scenarioId: scenario.id,
          scenarioTitle: scenario.title,
          fixtureVersion: scenario.fixtureVersion,
          checkpointId: checkpoint.id,
          viewport,
        };
        const grid = await parseTerminalFrame({
          ansi,
          identity: {
            kind: 'frame',
            key: frameArtifactKey(provenance),
            provenance,
            elementId: null,
            parentFrameKey: null,
          },
          projectRoot: handle.projectRoot ?? process.cwd(),
        });
        const result = checkListRowEnds(grid.cells);
        values += result.values;
        const label = `${checkpoint.id} ${formatViewport(viewport)}`;
        failures.push(...result.failures.map((failure) => `${label} ${failure}`));
      } finally {
        await handle.unmount();
      }
    }
  }
  return { failures, values };
}

/**
 * Renders every checkpoint of every scenario in `shard` at every viewport the scenario declares,
 * and checks the right side of each list that draws a highlighted row against the end rule.
 */
export function describeListRowEndScenarios(shard: number): void {
  const scenarios = listVisualScenarios().filter(
    (_, index) => scenarioLocatorShard(index) === shard,
  );
  describe(`list values end two cells before the highlight edge · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, {
    timeout: 90_000,
  }, () => {
    for (const scenario of scenarios) {
      it(`${scenario.id} ends every list value two cells before its highlight edge`, async () => {
        const { failures, values } = await listRowEnds(scenario);
        expect(failures).toEqual([]);
        if (LISTS_WITH_VALUES.has(scenario.id)) expect(values).toBeGreaterThan(0);
      });
    }
  });
}
