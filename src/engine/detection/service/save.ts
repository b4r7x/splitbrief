import { mergeCatalogRead } from '../../../core/discovery/catalog-read-merge.js';
import { cloneDetectedModel } from '../../../core/discovery/clone-model.js';
import type { RememberedCliCatalog } from '../cache/schema.js';
import { loadRememberedCatalogs, saveRememberedCatalogs } from '../cache/store.js';
import type { CliModelSnapshot, DetectionSourceOutcome } from '../types.js';
import type { DetectionServiceState } from './types.js';

function probedCliCatalogs(
  outcome: DetectionSourceOutcome<CliModelSnapshot>,
): RememberedCliCatalog[] {
  if (outcome.kind !== 'fresh' || outcome.origin !== 'request') return [];
  const probedAt = outcome.snapshot.fetchedAt;
  return outcome.snapshot.value.flatMap((attempt) =>
    attempt.outcome.kind === 'success'
      ? [
          {
            tool: attempt.connection.tool,
            models: attempt.outcome.value.map(cloneDetectedModel),
            ...(attempt.namesProject === true ? { namesProject: true } : {}),
            probedAt,
          },
        ]
      : [],
  );
}

function rememberedCliCatalogs(
  probed: readonly RememberedCliCatalog[],
  previous: readonly RememberedCliCatalog[],
): RememberedCliCatalog[] {
  const probedTools = new Set(probed.map((catalog) => catalog.tool));
  const merged = probed.map((catalog): RememberedCliCatalog => {
    const remembered = previous.find((entry) => entry.tool === catalog.tool);
    const read = mergeCatalogRead({
      cachedModels: remembered?.models,
      missingOnce: remembered?.missingOnce,
      readModels: catalog.models,
    });
    return {
      tool: catalog.tool,
      models: read.models,
      ...(read.missingOnce.length === 0 ? {} : { missingOnce: read.missingOnce }),
      ...(catalog.namesProject === true ? { namesProject: true } : {}),
      probedAt: read.complete ? catalog.probedAt : (remembered?.probedAt ?? 0),
    };
  });
  return [...merged, ...previous.filter((catalog) => !probedTools.has(catalog.tool))];
}

export function queueSave(
  state: DetectionServiceState,
  input: Readonly<{
    projectDir: string | undefined;
    outcome: DetectionSourceOutcome<CliModelSnapshot>;
  }>,
): void {
  const { projectDir, outcome } = input;
  if (!state.acceptingSaves || projectDir === undefined) return;
  if (outcome.kind !== 'fresh' || outcome.origin !== 'request') return;
  const requestId = outcome.snapshot.requestId;
  if (state.persistedRequestIds.has(requestId)) return;

  const probed = probedCliCatalogs(outcome);
  if (probed.length === 0) return;
  state.persistedRequestIds.add(requestId);
  state.pendingSave = state.pendingSave.then(async () => {
    const previous = await loadRememberedCatalogs(projectDir);
    await saveRememberedCatalogs(projectDir, rememberedCliCatalogs(probed, previous));
  });
}
