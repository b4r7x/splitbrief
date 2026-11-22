import { isDeepStrictEqual } from 'node:util';
import { readActiveRunner } from '../../../../core/config/accessors/active-runner.js';
import {
  pickDefaultProfileName,
  readImplementerProfileConfig,
  resolveImplementerProfiles,
} from '../../../../core/config/accessors/implementer-profiles.js';
import { resolveReviewerRunner } from '../../../../core/config/accessors/reviewer-runner.js';
import type { RunnerConfig } from '../../../../core/config/accessors/runner-config.js';
import { loadConfig, type ConfigLoaderDiagnostic } from '../../../../core/config/load/io.js';
import type { CrewSeatId } from '../../../../core/crew/identity.js';
import { CREW_SEAT_ROLES } from '../../../../core/crew/seats.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { RecoverySeatIdentity } from '../../../../core/schemas/recovery/schemas.js';

type RecoverySeat = Readonly<{ identity: RecoverySeatIdentity; runner: RunnerConfig }>;

export function resolveRecoverySeat(
  config: Config,
  seat: CrewSeatId,
  profile: string | undefined,
): RecoverySeat | undefined {
  switch (seat) {
    case 'plan':
      return { identity: { kind: 'plan' }, runner: config.planner };
    case 'review': {
      const reviewer = resolveReviewerRunner(config);
      if (reviewer.source === 'none') return undefined;
      const kind = reviewer.source === 'configured' ? 'review' : 'review-from-plan';
      return { identity: { kind }, runner: reviewer.runner };
    }
    case 'build': {
      const table = config.implementerProfiles;
      if (table === undefined) {
        if (
          profile !== undefined &&
          profile !== resolveImplementerProfiles(config).defaultProfile.name
        ) {
          return undefined;
        }
        return { identity: { kind: 'build' }, runner: config.implementer };
      }
      const name = profile ?? pickDefaultProfileName(table);
      if (name === undefined) return undefined;
      const runner = readImplementerProfileConfig(config, name);
      if (runner === undefined) return undefined;
      return { identity: { kind: 'build-profile', profile: name }, runner };
    }
  }
}

export function matchesSavedRecoverySeat(
  saved: RecoverySeatIdentity,
  recorded: RecoverySeatIdentity,
): boolean {
  // Switching an inherited REVIEW writes its own reviewer block.
  if (saved.kind === 'review-from-plan' && recorded.kind === 'review') return true;
  return isDeepStrictEqual(saved, recorded);
}

type SeatOfRecordReadResult =
  | Readonly<{
      kind: 'read';
      seat: RunnerConfig | undefined;
      config: Config;
      loaderDiagnostics: ConfigLoaderDiagnostic[];
      configRevision: string | undefined;
    }>
  | Readonly<{ kind: 'read-failed' }>;

/**
 * The halted seat as `config.yaml` has it now: a save under the halt, such as a custom model the
 * seat's picker added, is on it and the run config does not have it. A project with no config
 * file reads the run config.
 */
export function readSeatOfRecord(
  input: Readonly<{
    projectDir: string;
    seat: CrewSeatId;
    config: Config;
    implementerProfile?: string | undefined;
  }>,
): SeatOfRecordReadResult {
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig(input.projectDir);
  } catch {
    return { kind: 'read-failed' };
  }
  const configOfRecord = loaded.revision === null ? input.config : loaded.config;
  const seat =
    input.seat === 'build'
      ? readImplementerProfileConfig(configOfRecord, input.implementerProfile)
      : readActiveRunner({ config: configOfRecord, role: CREW_SEAT_ROLES[input.seat] });
  return {
    kind: 'read',
    seat,
    config: configOfRecord,
    loaderDiagnostics: loaded.loaderDiagnostics,
    configRevision: loaded.revision?.rawSha256,
  };
}
