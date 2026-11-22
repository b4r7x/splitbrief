import { join } from 'node:path';
import { clipboardHome } from '../../core/attachments/clipboard-home.js';
import {
  HISTORY_FILE,
  isHistoryLinkError,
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
    warnError(HISTORY_NOT_READ, file.error, isHistoryLinkError(file.error) ? 'at-exit' : undefined);
    return [];
  }
  return normalizeInputHistoryEntries(file.entries);
}

export function loadHistoryFromDisk(): DraftDocument[] {
  return recallHistory(readHistoryFile(historyFile()));
}

export function installHistoryPersistence(): () => false | undefined {
  const previousFailed = activeTeardown?.() === false;
  const path = historyFile();
  const history = readHistoryFile(path);
  let failed =
    previousFailed ||
    (history.kind !== 'missing' && (history.kind !== 'complete' || !history.exact));
  inputHistoryStore.hydrate(recallHistory(history));

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingEntries: DraftDocument[] = [];
  let disposed = false;
  let warnedAboutLink = history.kind === 'unreadable' && isHistoryLinkError(history.error);

  const flushPendingWrite = () => {
    if (pendingEntries.length === 0) return;
    try {
      writeHistoryFile(path, (current) =>
        normalizeInputHistoryEntries([...pendingEntries, ...current].map(redactDocument)),
      );
      pendingEntries.length = 0;
    } catch (err) {
      failed = true;
      const linkError = isHistoryLinkError(err);
      if (linkError && warnedAboutLink) return;
      warnedAboutLink ||= linkError;
      warnError(`Could not save ~/${HISTORY_FILE}`, err, linkError ? 'at-exit' : undefined);
    }
  };

  const unsubscribe = inputHistoryStore.subscribeToSubmissions((document) => {
    pendingEntries.unshift(document);
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushPendingWrite();
    }, DEBOUNCE_MS);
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
