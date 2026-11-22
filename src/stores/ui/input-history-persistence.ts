import { join } from 'node:path';
import { clipboardHome } from '../../core/attachments/clipboard-home.js';
import {
  HISTORY_FILE,
  readHistoryFile,
  writeHistoryFile,
} from '../../core/composer/input-history-file.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import { warnError } from '../../lib/warn.js';
import { redactSecrets } from '../../utils/redact/secrets.js';
import { inputHistoryStore, normalizeInputHistoryEntries } from './input-history.js';

const DEBOUNCE_MS = 300;
let activeTeardown: (() => false | undefined) | null = null;

const HISTORY_NOT_READ = `Could not read ~/${HISTORY_FILE}, so earlier prompts are not available`;

function historyFile(): string {
  return join(clipboardHome(), HISTORY_FILE);
}

function redactDocument(document: DraftDocument): DraftDocument {
  return {
    version: 1,
    parts: document.parts.map((part) =>
      part.kind === 'text' ? { kind: 'text', text: redactSecrets(part.text) } : part,
    ),
  };
}

function recallHistory(file: ReturnType<typeof readHistoryFile>): DraftDocument[] {
  if (file.kind === 'missing') return [];
  if (file.kind === 'unreadable') {
    warnError(HISTORY_NOT_READ, file.error);
    return [];
  }
  return normalizeInputHistoryEntries(file.entries);
}

export function loadHistoryFromDisk(): DraftDocument[] {
  return recallHistory(readHistoryFile(historyFile(), { followSymlinks: true }));
}

export function installHistoryPersistence(): () => false | undefined {
  const previousFailed = activeTeardown?.() === false;
  const path = historyFile();
  const history = readHistoryFile(path, { followSymlinks: true });
  let failed =
    previousFailed ||
    (history.kind !== 'missing' && (history.kind !== 'complete' || !history.exact));
  inputHistoryStore.hydrate(recallHistory(history));

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingEntries: DraftDocument[] | null = null;
  let disposed = false;

  const flushPendingWrite = () => {
    if (pendingEntries === null) return;
    const entries = pendingEntries;
    pendingEntries = null;
    try {
      writeHistoryFile(path, normalizeInputHistoryEntries(entries.map(redactDocument)));
    } catch (err) {
      failed = true;
      warnError(
        `Could not save ~/${HISTORY_FILE}, so recent prompts are not kept for the next start`,
        err,
      );
    }
  };

  const scheduleDebouncedWrite = (entries: DraftDocument[]) => {
    pendingEntries = [...entries];
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushPendingWrite();
    }, DEBOUNCE_MS);
  };

  let persistedEntries = inputHistoryStore.get().entries;
  const unsubscribe = inputHistoryStore.subscribe(() => {
    const entries = inputHistoryStore.get().entries;
    if (entries === persistedEntries) return;
    persistedEntries = entries;
    scheduleDebouncedWrite(entries);
  });

  const teardown = () => {
    if (disposed) return failed ? false : undefined;
    disposed = true;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    flushPendingWrite();
    unsubscribe();
    if (activeTeardown === teardown) activeTeardown = null;
    return failed ? false : undefined;
  };

  activeTeardown = teardown;
  return teardown;
}
