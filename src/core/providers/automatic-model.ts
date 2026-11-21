export const AUTOMATIC_MODEL = 'auto';

// Claude Code shipped `default` as its own automatic-selection alias before
// `auto` existed; configs still carrying it must keep meaning "let the tool
// choose", never a model literally named `default`.
const LEGACY_CLAUDE_CODE_AUTOMATIC_MODEL = 'default';

export function normalizeConfiguredModel(
  model: string | undefined,
  providerId?: string,
): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (trimmed === '') return undefined;
  const normalized = trimmed.toLowerCase();
  if (normalized === AUTOMATIC_MODEL) return AUTOMATIC_MODEL;
  if (providerId === 'claude-code' && normalized === LEGACY_CLAUDE_CODE_AUTOMATIC_MODEL) {
    return AUTOMATIC_MODEL;
  }
  return trimmed;
}

export function isAutomaticModel(model: string | undefined, providerId?: string): boolean {
  return normalizeConfiguredModel(model, providerId) === AUTOMATIC_MODEL;
}

/**
 * The model to send to a CLI. Automatic selection omits `--model` so the tool
 * can choose within its own execution environment.
 */
export function resolveCliModel(model: string | undefined, tool?: string): string | undefined {
  const normalized = normalizeConfiguredModel(model, tool);
  return normalized === AUTOMATIC_MODEL ? undefined : normalized;
}
