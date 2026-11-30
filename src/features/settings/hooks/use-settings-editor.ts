import { getConfigValue } from '../../../core/config/accessors/values.js';
import type { Config } from '../../../core/schemas/config.js';
import type { SettingDef } from '../../../core/settings/catalog.js';
import { useFilterableList, type PageSize } from '../../../hooks/use-filterable-list.js';
import { isTextEntryInput } from '../../../lib/terminal/text-entry.js';
import { saveSetting } from '../../../stores/project/save-setting.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import type { SettingsItem } from '../items.js';
import { matchesFilter } from '../presentation.js';
import { useEditBuffer } from './use-edit-buffer.js';

export type CrewSettingsItem = Extract<SettingsItem, { kind: 'crew' }>;
export type FallbackSettingsItem = Extract<SettingsItem, { kind: 'fallback' }>;

interface UseSettingsEditorParams {
  config: Config;
  items: SettingsItem[];
  initialKey: string | undefined;
  initialFilter: string | undefined;
  onClose: () => void;
  onActivateCrew: (item: CrewSettingsItem) => void;
  onActivateFallback: (item: FallbackSettingsItem) => void;
  pageSize: PageSize<SettingsItem>;
  canActOnIndex: (filtered: SettingsItem[], index: number) => boolean;
  /** Whether the help block shows `reason` whole. */
  helpShows: (reason: string) => boolean;
}

interface SettingsEditorState {
  filter: string;
  filtered: SettingsItem[];
  effectiveIndex: number;
  editingId: string | null;
  editBuffer: string;
  selectedItem: SettingsItem | undefined;
  getValue: (def: SettingDef) => unknown;
  activate: (index: number) => void;
}

/** A read-only row refuses its key and names why only where the help does not show it whole. */
function refuseLocked(
  def: SettingDef,
  config: Config,
  helpShows: (reason: string) => boolean,
): boolean {
  const reason = def.lockedBy?.(config);
  if (reason !== undefined && !helpShows(reason)) feedbackStore.setTransientError(reason);
  return reason !== undefined;
}

function cyclesInPlace(item: SettingsItem): boolean {
  if (item.kind !== 'setting') return false;
  return item.def.kind === 'boolean' || item.def.kind === 'enum';
}

export function useSettingsEditor({
  config,
  items,
  initialKey,
  initialFilter,
  onClose,
  onActivateCrew,
  onActivateFallback,
  pageSize,
  canActOnIndex,
  helpShows,
}: UseSettingsEditorParams): SettingsEditorState {
  const getValue = (def: SettingDef, source = config): unknown =>
    def.readValue ? def.readValue(source) : getConfigValue(source, def.id);

  const editor = useEditBuffer({
    onCommit: (def, value) => {
      void saveSetting(def, () => ({ value }));
    },
  });

  const toggleSetting = (def: SettingDef) => {
    void saveSetting(def, (currentConfig) => {
      if (refuseLocked(def, currentConfig, helpShows)) return;
      if (def.kind === 'boolean') return { value: !getValue(def, currentConfig) };
      if (def.kind === 'enum' && def.options) {
        const firstOption = def.options[0];
        const current = String(getValue(def, currentConfig) ?? firstOption ?? '');
        const idx = def.options.indexOf(current);
        const next = def.options[(idx + 1) % def.options.length];
        if (next !== undefined) return { value: next };
      }
      return undefined;
    });
  };

  const runItemAction = (item: SettingsItem) => {
    if (item.kind === 'setting') toggleSetting(item.def);
  };

  const runSelect = (item: SettingsItem) => {
    if (item.kind === 'crew') {
      onActivateCrew(item);
      return;
    }
    if (item.kind === 'fallback') {
      onActivateFallback(item);
      return;
    }
    const def = item.def;
    if (refuseLocked(def, config, helpShows)) return;
    if (def.kind === 'string' || def.kind === 'number') {
      const current = getValue(def);
      editor.startEditing(def.id, current != null ? String(current) : '');
    }
  };

  const list = useFilterableList<SettingsItem>({
    items,
    getKey: (item) => item.key,
    filterFn: matchesFilter,
    onSelect: runSelect,
    onItemAction: runItemAction,
    onClose,
    isActive: !editor.isEditing,
    shouldAppendChar: (c) => c !== ' ',
    initialKey,
    initialFilter,
    pageSize,
    customKeys: (input, key, { runSelectedItemAction }) => {
      if (input !== ' ' || !isTextEntryInput(input, key)) return false;
      runSelectedItemAction();
      return true;
    },
  });

  const activate = (index: number) => {
    if (editor.isEditing) return;
    if (!canActOnIndex(list.filtered, index)) return;
    const item = list.filtered[index];
    if (!item) return;
    if (cyclesInPlace(item)) {
      list.runItemAction(item);
      return;
    }
    list.selectItem(item);
  };

  return {
    filter: list.filter,
    filtered: list.filtered,
    effectiveIndex: list.selectedIndex,
    editingId: editor.editingId,
    editBuffer: editor.editBuffer,
    selectedItem: list.filtered[list.selectedIndex],
    getValue,
    activate,
  };
}
