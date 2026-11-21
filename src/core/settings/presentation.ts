import type { SettingDef } from './catalog.js';

export function settingValueLabel(def: SettingDef, value: unknown): string {
  if (value !== undefined && value !== null) {
    const raw = String(value);
    return def.optionLabels?.[raw] ?? raw;
  }
  return def.unsetLabel ?? '—';
}
