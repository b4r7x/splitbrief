import { existsSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { writeHistoryFile } from '../../core/composer/input-history-file.js';
import { installHistoryPersistence, loadHistoryFromDisk } from './input-history-persistence.js';
import { draftDocumentText, inputHistoryStore, MAX_INPUT_HISTORY } from './input-history.js';

function save(path: string, ...prompts: string[]) {
  writeFileSync(path, JSON.stringify({ version: 1, entries: prompts.map(createDraftDocument) }));
}

function submit(text: string) {
  inputHistoryStore.pushDocumentSubmission(createDraftDocument(text), { currentScreen: 'home' });
}

async function withHistory(
  run: (target: string, link: string, stop: () => false | undefined) => void,
  initial = ['Earlier prompt'],
) {
  await withTempDir('linked-history-sync', async (home) => {
    const target = join(home, 'saved-history');
    const directory = join(home, '.splitbrief');
    const link = join(directory, 'history');
    mkdirSync(directory);
    symlinkSync(target, link);
    save(target, ...initial);
    vi.stubEnv('SPLITBRIEF_CLIPBOARD_HOME', home);
    vi.useFakeTimers();
    const stop = installHistoryPersistence();
    try {
      run(target, link, stop);
    } finally {
      stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      inputHistoryStore.reset();
    }
  });
}

it('review F1: a save keeps a prompt synced after startup', async () => {
  await withHistory((target) => {
    save(target + '.new', 'Synced prompt', 'Earlier prompt');
    renameSync(target + '.new', target);
    submit('Local prompt');
    vi.runOnlyPendingTimers();
    expect(loadHistoryFromDisk().map(draftDocumentText)).toEqual([
      'Local prompt',
      'Synced prompt',
      'Earlier prompt',
    ]);
  });
});

it('review F2: quit retries a pending submission after its target returns', async () => {
  await withHistory((target, _link, stop) => {
    renameSync(target, target + '.away');
    submit('Local prompt');
    vi.runOnlyPendingTimers();
    renameSync(target + '.away', target);
    stop();
    expect(loadHistoryFromDisk().map(draftDocumentText)).toEqual([
      'Local prompt',
      'Earlier prompt',
    ]);
  });
});

it('review F3: a sync update during a save survives publication', async () => {
  await withHistory((target, link) => {
    save(target + '.new', 'Synced prompt', 'Earlier prompt');
    // The sync tool publishes its own file after the writer reads the previous version.
    writeHistoryFile(link, (entries) => {
      if (existsSync(target + '.new')) renameSync(target + '.new', target);
      return [createDraftDocument('Local prompt'), ...entries];
    });
    expect(loadHistoryFromDisk().map(draftDocumentText)).toContain('Synced prompt');
  });
});

it('stops after the retry if sync edits the target in place during both attempts', async () => {
  await withHistory((target, link) => {
    let attempts = 0;
    expect
      .soft(() =>
        writeHistoryFile(link, (entries) => {
          attempts += 1;
          if (attempts <= 2) {
            save(target, `Synced ${attempts} entry`);
            utimesSync(target, attempts, attempts);
          }
          return [createDraftDocument('Local prompt'), ...entries];
        }),
      )
      .toThrow(/changed while saving/u);
    expect.soft(attempts).toBe(2);
    expect(loadHistoryFromDisk().map(draftDocumentText)).toEqual(['Synced 2 entry']);
  });
});

it('review F1: recovery keeps a recent synced prompt when startup history was full', async () => {
  const initial = Array.from({ length: MAX_INPUT_HISTORY }, (_, i) => 'Previous prompt ' + i);
  await withHistory((target) => {
    renameSync(target, target + '.away');
    submit('First local prompt');
    vi.runOnlyPendingTimers();
    save(target, 'Synced prompt', ...initial.slice(0, -1));
    submit('Second local prompt');
    vi.runOnlyPendingTimers();
    expect(loadHistoryFromDisk().slice(0, 3).map(draftDocumentText)).toEqual([
      'Second local prompt',
      'First local prompt',
      'Synced prompt',
    ]);
  }, initial);
});
