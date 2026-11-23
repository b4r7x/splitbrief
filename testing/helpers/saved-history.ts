import { readHistoryFile } from '../../src/core/composer/input-history-file.js';
import { draftDocumentText } from '../../src/stores/ui/input-history.js';

export function readSavedHistoryTexts(path: string): string[] {
  const history = readHistoryFile(path);
  if (history.kind !== 'complete')
    throw new Error(`Expected saved history at ${path}, got ${history.kind}`);
  return history.entries.map(draftDocumentText);
}
