import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readSavedHistoryTexts } from '#testing/helpers/saved-history.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { installHistoryPersistence } from './input-history-persistence.js';
import { inputHistoryStore } from './input-history.js';

it('review F1: a save keeps prompts from a restored history target', async () => {
  await withTempDir('restored-history', async (home) => {
    const directory = join(home, '.splitbrief');
    const target = join(home, 'saved-history');
    mkdirSync(directory);
    const link = join(directory, 'history');
    symlinkSync(target, link);
    vi.stubEnv('SPLITBRIEF_CLIPBOARD_HOME', home);
    try {
      const stop = installHistoryPersistence();
      try {
        writeFileSync(
          target,
          JSON.stringify({ version: 1, entries: [createDraftDocument('Older prompt')] }),
        );
        inputHistoryStore.pushDocumentSubmission(createDraftDocument('New prompt'), {
          currentScreen: 'home',
        });
      } finally {
        stop();
      }
      expect(readSavedHistoryTexts(link)).toEqual(['New prompt', 'Older prompt']);
    } finally {
      vi.unstubAllEnvs();
      inputHistoryStore.reset();
    }
  });
});
