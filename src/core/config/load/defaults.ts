import { CONFIG_VERSION, type Config } from '../../schemas/config.js';
import { DEFAULT_IMPLEMENTER_TEMPERATURE } from '../../schemas/runner/fields.js';
import { getKnownProviderBaseURL } from '../../providers/catalog.js';
import { API_PROVIDER_CATALOG } from '../../providers/api-catalog.js';
import { narrowRecord } from '../../../utils/type-guards.js';

export function createDefaultConfig(): Config {
  return {
    version: CONFIG_VERSION,
    planner: {
      kind: 'cli',
      tool: 'claude-code',
    },
    implementer: {
      kind: 'cli',
      tool: 'claude-code',
    },
    validation: {
      endChecks: true,
    },
    workflow: {
      approve: 'plan',
      review: 'end',
      compactionFormat: 'auto',
    },
  };
}

function ollamaImplementerDefaults(): Record<string, unknown> {
  const provider = API_PROVIDER_CATALOG.ollama;
  return {
    kind: 'api',
    service: provider.service,
    offering: provider.offering,
    model: 'qwen3-coder:30b',
    apiBase: getKnownProviderBaseURL(provider.id),
    temperature: DEFAULT_IMPLEMENTER_TEMPERATURE,
  };
}

const MERGE_HANDLED_KEYS = new Set([
  'version',
  'planner',
  'implementer',
  'implementerProfiles',
  'validation',
  'workflow',
]);

export function mergeWithDefaults(loaded: Record<string, unknown>): Record<string, unknown> {
  const defaults = createDefaultConfig();
  const implementer = narrowRecord(loaded['implementer']);
  const useOllamaDefaults =
    implementer?.provider === API_PROVIDER_CATALOG.ollama.id &&
    (implementer.kind === undefined || implementer.kind === 'api');

  // Every remaining key is carried through, known or not: validation is what names a removed key,
  // and a key dropped here would reach it as an absence. The accumulator has no prototype, so a
  // `__proto__` key in the file is carried as data instead of re-pointing this object.
  const passthrough: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(loaded)) {
    if (MERGE_HANDLED_KEYS.has(key)) continue;
    if (value !== undefined) passthrough[key] = value;
  }

  return {
    version: CONFIG_VERSION,
    planner: loaded['planner'] ?? defaults.planner,
    implementer: useOllamaDefaults
      ? { ...ollamaImplementerDefaults(), ...implementer }
      : (implementer ?? defaults.implementer),
    ...(loaded['implementerProfiles'] !== undefined && {
      implementerProfiles: loaded['implementerProfiles'],
    }),
    validation: narrowRecord(loaded['validation'])
      ? { ...defaults.validation, ...narrowRecord(loaded['validation']) }
      : defaults.validation,
    workflow: narrowRecord(loaded['workflow'])
      ? { ...defaults.workflow, ...narrowRecord(loaded['workflow']) }
      : defaults.workflow,
    ...passthrough,
  };
}
