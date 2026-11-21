import { compactSeatModelName, formatSeatIdentity } from '../../../core/crew/identity.js';
import { idsOf, type SeatIds } from '../../../core/crew/seat-ids.js';
import { resolveCliModel } from '../../../core/providers/automatic-model.js';
import type { RunnerModelEvent } from '../../../core/run-view/events.js';
import type { ActiveRunnerRole } from '../../../core/runners/seat-roles.js';
import {
  recordedSeatIdentityInput as buildRecordedSeatIdentityInput,
  recordedSeatTool,
  resolveModelDisplayName,
  resolveSeatChangeIdentities,
} from '../../../engine/providers/model/display-names.js';
import { modelCacheStore } from '../../../stores/discovery/model-cache/state.js';

type ModelReport = Pick<RunnerModelEvent, 'runnerName' | 'model' | 'backendKind' | 'resolvedModel'>;
type SeatLabel = Parameters<typeof formatSeatIdentity>[0];

export function recordedSeatIdentityInput(
  input: Readonly<{
    runnerName?: SeatIds['tool'] | undefined;
    model?: SeatIds['model'];
    axes?: SeatIds['axes'];
    backendKind?: SeatIds['kind'];
    role: ActiveRunnerRole;
  }>,
): SeatLabel | null {
  if (input.runnerName === undefined) return null;
  return buildRecordedSeatIdentityInput({
    seat: {
      tool: input.runnerName,
      model: input.model,
      axes: input.axes ?? [],
      kind: input.backendKind,
    },
    role: input.role,
    cache: modelCacheStore,
  });
}

export function formatRecordedSeatIdentity(
  input: Parameters<typeof recordedSeatIdentityInput>[0],
  report?: ModelReport | undefined,
): string | null {
  const identity = resolveRunningSeatLabel({
    active: recordedSeatIdentityInput(input) ?? undefined,
    role: input.role,
    report,
  });
  return identity === undefined ? null : formatSeatIdentity(identity);
}

export function resolveRunningSeatLabel({
  configured,
  active,
  role,
  report,
}: {
  configured?: SeatLabel | undefined;
  active?: SeatLabel | undefined;
  role: ActiveRunnerRole;
  report?: ModelReport | undefined;
}): SeatLabel | undefined {
  const identity = active ?? configured;
  if (
    identity === undefined ||
    report?.runnerName === undefined ||
    report.resolvedModel === undefined
  ) {
    return identity;
  }
  const { tool, model, kind } = idsOf(identity.seat);
  const shownKind = identity.kind ?? kind;
  if (
    (shownKind !== undefined && shownKind !== report.backendKind) ||
    recordedSeatTool({ tool: report.runnerName, kind: report.backendKind }) !== tool ||
    resolveCliModel(report.model, tool) !== resolveCliModel(model, tool)
  ) {
    return identity;
  }
  const resolvedModel = report.resolvedModel;
  const displayName = resolveModelDisplayName({
    providerId: tool,
    model: resolvedModel,
    role,
    kind: shownKind,
    cache: modelCacheStore,
  });
  return displayName === undefined
    ? identity
    : { ...identity, resolvedModel, displayName: compactSeatModelName(displayName) };
}

export function formatRecordedSeatChangeIdentities(
  from: Parameters<typeof resolveSeatChangeIdentities>[0]['from'],
  to: Parameters<typeof resolveSeatChangeIdentities>[0]['to'],
  role: ActiveRunnerRole,
): Readonly<{ from: string; to: string }> {
  return resolveSeatChangeIdentities({ from, to, role, cache: modelCacheStore });
}
