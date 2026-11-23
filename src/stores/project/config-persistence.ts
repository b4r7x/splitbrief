import YAML from 'yaml';
import { ConfigSchema, type Config } from '../../core/schemas/config.js';
import { toYaml } from '../../core/config/load/transform.js';
import { readActiveRunner } from '../../core/config/accessors/active-runner.js';
import { runnerTarget, sameRunnerTarget } from '../../core/config/runtime/carried-settings.js';
import { configError } from '../../core/config/errors.js';
import { resolveCliModel } from '../../core/providers/automatic-model.js';
import type { ImplementerConfig } from '../../core/schemas/runner/implementer.js';
import type { PlannerConfig } from '../../core/schemas/runner/planner.js';
import { isRecord } from '../../utils/type-guards.js';

export type Path = readonly string[];

export interface ConfigEdit {
  path: Path;
  value: unknown;
}

export function cloneConfig(config: Config): Config {
  return structuredClone(config);
}

export function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) || isRecord(b)) {
    if (!isRecord(a) || !isRecord(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

interface PersistedValueArgs {
  persisted: unknown;
  effective: unknown;
  updated: unknown;
}

export function persistedValueForSave(args: PersistedValueArgs): unknown {
  const { persisted, effective, updated } = args;
  if (deepEqual(updated, effective)) return cloneValue(persisted);

  if (!isRecord(updated) || !isRecord(effective)) return cloneValue(updated);
  // A file value that is not a block, such as REVIEW None, has no fields to merge a change into.
  if (persisted !== undefined && !isRecord(persisted)) return cloneValue(persisted);

  const persistedRecord = isRecord(persisted) ? persisted : {};
  // A file key that neither the session nor the save holds is a value the flags hide: it stays.
  const keys = new Set([...Object.keys(persistedRecord), ...Object.keys(updated)]);
  const entries = [...keys].map((key) => [
    key,
    persistedValueForSave({
      persisted: persistedRecord[key],
      effective: effective[key],
      updated: updated[key],
    }),
  ]);
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

interface PersistedConfigArgs {
  persisted: Config;
  effective: Config;
  updated: Config;
}

type SeatRunner = PlannerConfig | ImplementerConfig;

/**
 * The runner a save merges a seat's pick into. A pick of another tool, provider or command than the
 * session shows keeps nothing of the file: the merge then writes the picked runner whole. Any other
 * pick merges into the runner the file gives the seat, unless it picks another model for a target
 * that only the flags show: a model runs only on its own tool, and an automatic model is none. A
 * REVIEW that the file sets to None has no runner to merge into: a pick of another model is written
 * whole, a confirm of the runner the session shows keeps None, and a change of only its other
 * settings is refused. A value that only a flag shows never reaches the file.
 */
function fileRunner<T extends SeatRunner | 'none' | undefined>(
  file: T,
  shown: SeatRunner | 'none' | undefined,
  picked: T,
  seat: SeatRunner | undefined = typeof file === 'object' ? file : undefined,
): T | SeatRunner {
  if (typeof picked !== 'object' || deepEqual(picked, shown)) return file;
  if (typeof shown !== 'object' || !sameRunnerTarget(shown, picked)) return picked;
  const tool = runnerTarget(picked).id;
  const model = resolveCliModel(picked.model, tool);
  const sameModel = model === resolveCliModel(shown.model, tool);
  if (seat === undefined) {
    if (!sameModel) return picked;
    if (deepEqual({ ...picked, model }, { ...shown, model })) return file;
    throw configError.reviewNoneChange();
  }
  if (sameRunnerTarget(seat, picked)) return seat;
  return model !== undefined && !sameModel ? picked : seat;
}

function fileProfiles({ persisted, effective, updated }: PersistedConfigArgs) {
  const file = persisted.implementerProfiles;
  if (file === undefined || updated.implementerProfiles === undefined) return file;
  const shown = effective.implementerProfiles?.profiles;
  const picked = Object.entries(updated.implementerProfiles.profiles).map(([name, profile]) => [
    name,
    // A profile the file does not hold has no file values to keep.
    fileRunner(file.profiles[name] ?? profile, shown?.[name], profile),
  ]);
  return { ...file, profiles: { ...file.profiles, ...Object.fromEntries(picked) } };
}

export function persistedConfigForSave(args: PersistedConfigArgs): Config {
  const { persisted, effective, updated } = args;
  const file = {
    ...persisted,
    planner: fileRunner(persisted.planner, effective.planner, updated.planner),
    implementer: fileRunner(persisted.implementer, effective.implementer, updated.implementer),
    reviewer: fileRunner(
      persisted.reviewer,
      effective.reviewer,
      updated.reviewer,
      persisted.reviewer === 'none'
        ? undefined
        : readActiveRunner({ config: persisted, role: 'reviewer' }),
    ),
    implementerProfiles: fileProfiles(args),
  };
  return ConfigSchema.parse(persistedValueForSave({ persisted: file, effective, updated }));
}

function deriveValueEdits(before: unknown, after: unknown, path: Path): ConfigEdit[] {
  if (deepEqual(before, after)) return [];
  if (!isRecord(before) || !isRecord(after)) {
    return [{ path, value: cloneValue(after) }];
  }

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].flatMap((key) => deriveValueEdits(before[key], after[key], [...path, key]));
}

/**
 * Keys whose load maps a retired value to a current one (`approve: all` loads as `plan`). The file
 * still holds the retired value, so a save compares against the file and writes the current one.
 */
const LOAD_MAPPED_KEYS: readonly (readonly [block: string, key: string])[] = [
  ['workflow', 'approve'],
];

export function editsForSave(before: Config, after: Config, rawYaml: string): ConfigEdit[] {
  const file = toYaml(before);
  const raw: unknown = YAML.parse(rawYaml);
  const next = toYaml(after);
  for (const [block, key] of LOAD_MAPPED_KEYS) {
    const written = isRecord(raw) && isRecord(raw[block]) ? raw[block][key] : undefined;
    const section = file[block];
    if (written !== undefined && isRecord(section)) file[block] = { ...section, [key]: written };
  }
  const writtenImplementer = isRecord(raw) ? raw.implementer : undefined;
  if (
    (writtenImplementer === undefined || writtenImplementer === null) &&
    !deepEqual(file.implementer, next.implementer)
  ) {
    file.implementer = writtenImplementer;
  }
  return deriveValueEdits(file, next, []);
}
