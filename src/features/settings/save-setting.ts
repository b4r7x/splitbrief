import { applyEdits } from '../../core/config/accessors/values.js';
import { configError } from '../../core/config/errors.js';
import { hasConfiguredIsolation, readConfigDocument } from '../../core/config/load/document.js';
import type { Config } from '../../core/schemas/config.js';
import type { IsolationStrategy } from '../../core/schemas/enums.js';
import { SETTINGS_DEFS, type SettingDef } from '../../core/settings/catalog.js';
import { configStore, type ConfigSaveResult } from '../../stores/project/config.js';
import {
  formatConfigSaveSuccess,
  reportConfigSaveFailure,
} from '../../stores/project/save-feedback.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { keepsPreparedSettings } from '../../stores/workflow/stop.js';
import { toErrorMessage } from '../../utils/format/errors.js';
import { settingChangeWords, settingSaveSubject } from './presentation.js';

const isolation = SETTINGS_DEFS.find((def) => def.id === 'workflow.isolation');
type SettingSaveResult = ConfigSaveResult | { kind: 'already-configured' };

let saveQueue: Promise<SettingSaveResult | undefined> = Promise.resolve(undefined);

export function saveSetting(
  def: SettingDef,
  edit: (current: Config) => { value: unknown } | 'already-configured' | undefined,
): Promise<SettingSaveResult | undefined> {
  const operation = saveQueue.then(async (): Promise<SettingSaveResult | undefined> => {
    try {
      const current = configStore.get().config;
      if (current === null) throw configError.loadNotCalled('updating settings');
      const change = edit(current);
      if (change === undefined) return;
      if (change === 'already-configured') return { kind: change };
      const { value } = change;
      const result = await configStore.save(applyEdits(current, { [def.id]: value }));
      if (reportConfigSaveFailure(result)) return result;
      const subject = settingSaveSubject(def, value, current);
      feedbackStore.setInfo(
        keepsPreparedSettings()
          ? settingChangeWords(subject)
          : formatConfigSaveSuccess(subject, result),
      );
      return result;
    } catch (cause) {
      const message = toErrorMessage(cause);
      feedbackStore.setError(message);
      return {
        kind: 'failure',
        ok: false,
        error: cause instanceof Error ? cause : new Error(message),
      };
    }
  });
  saveQueue = operation;
  return operation;
}

export function saveIsolationIfUnset(
  projectDir: string,
  value: IsolationStrategy,
  canSave: () => boolean,
): Promise<SettingSaveResult | undefined> {
  if (isolation === undefined) return Promise.resolve(undefined);
  return saveSetting(isolation, () => {
    if (!canSave()) return;
    if (!hasConfiguredIsolation(readConfigDocument(projectDir).document)) return { value };
    configStore.reloadIfChanged();
    return 'already-configured';
  });
}
