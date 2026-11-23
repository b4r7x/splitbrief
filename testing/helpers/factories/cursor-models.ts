import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DetectedModel } from '../../../src/core/discovery/detection/model.js';
import { nativeCliCatalogToDetectedModels } from '../../../src/engine/runners/cli-tools/probe/native-catalog/entries.js';
import { parseCursorNativeModelCatalog } from '../../../src/engine/runners/cli-tools/probe/native-catalog/listing.js';
import type { ModelOption } from '../../../src/features/runners/model-catalog/recency.js';

const FIXTURE = join(import.meta.dirname, '../../fixtures/cursor/list-models.txt');

function readCursorFixture(): DetectedModel[] {
  const catalog = parseCursorNativeModelCatalog(readFileSync(FIXTURE, 'utf8'));
  if (catalog === null) throw new Error('cursor list-models fixture failed to parse');
  return nativeCliCatalogToDetectedModels(catalog);
}

export function cursorDetectedModels(): DetectedModel[] {
  return readCursorFixture();
}

export function cursorModelOptions(): ModelOption[] {
  return readCursorFixture().map((model) => ({
    id: model.id,
    ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
  }));
}
