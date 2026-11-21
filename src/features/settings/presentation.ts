import type { SettingDef } from '../../core/settings/catalog.js';
import { formatContextLength } from '../../core/formatting.js';
import { settingValueLabel } from '../../core/settings/presentation.js';
import { glyph } from '../../lib/glyphs.js';
import { settingsItemFilterText, type SettingsItem } from './items.js';

export function matchesFilter(item: SettingsItem, query: string): boolean {
  return settingsItemFilterText(item).includes(query.toLowerCase());
}

export function validateNumber(value: string, def: SettingDef): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const num = Number(trimmed);
  if (Number.isNaN(num)) return null;
  if (def.min !== undefined && num < def.min) return null;
  if (def.integer && !Number.isInteger(num)) return null;
  return num;
}

export function displayValue(
  def: SettingDef,
  value: unknown,
  ctx?: { detectedContextLength?: number | undefined },
): string {
  if (def.kind === 'boolean') return value ? glyph('check') : 'off';
  const detectedContextLength = ctx?.detectedContextLength;
  if (
    def.id === 'implementer.contextLength' &&
    value === undefined &&
    detectedContextLength !== undefined
  ) {
    return `auto (${formatContextLength(detectedContextLength)})`;
  }
  return settingValueLabel(def, value);
}

/** Each row advertises the one key it answers to, in the word for what that key does to it. */
export function hintFor(item: SettingsItem): string {
  if (item.kind === 'crew') return '⏎ change seat';
  if (item.kind === 'fallback') return '⏎ change fallback';
  const kind = item.def.kind;
  if (kind === 'enum') return 'space cycle';
  if (kind === 'boolean') return 'space toggle';
  return '⏎ edit';
}
