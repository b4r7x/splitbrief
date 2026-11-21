import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clipboardHome } from '../../core/attachments/clipboard-home.js';
import { createDraftDocument } from '../../core/composer/document.js';
import {
  HISTORY_FILE,
  HistoryEnvelopeSchema,
  type HistoryFile,
  readHistoryEvidence,
  readHistoryFile,
} from '../../core/composer/input-history-file.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import { writeSecureFile } from '../../lib/fs/secure.js';
import { warnError } from '../../lib/warn.js';
import { isENOENT } from '../../utils/errno.js';
import { redactSecrets } from '../../utils/redact/secrets.js';
import { inputHistoryStore, normalizeInputHistoryEntries } from './input-history.js';

const DEBOUNCE_MS = 300;
const ENVELOPE_PREFIX = '{"version":';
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

function saveHistoryToDisk(entries: readonly DraftDocument[]): void {
  const envelope = {
    version: 1,
    entries: normalizeInputHistoryEntries(entries.map(redactDocument)),
  };
  writeSecureFile(historyFile(), JSON.stringify(envelope));
}

function parseHistory(content: string): DraftDocument[] {
  if (!content.startsWith(ENVELOPE_PREFIX)) {
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map(createDraftDocument);
  }
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (err) {
    warnError(HISTORY_NOT_READ, err);
    return [];
  }
  const envelope = HistoryEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    warnError(HISTORY_NOT_READ, envelope.error);
    return [];
  }
  return envelope.data.entries;
}

function recallHistory(file: HistoryFile): DraftDocument[] {
  if (file.kind === 'content') {
    return normalizeInputHistoryEntries(parseHistory(file.bytes.toString('utf8')));
  }
  if (file.kind === 'unreadable' && !isENOENT(file.error)) {
    warnError(HISTORY_NOT_READ, file.error);
  }
  return [];
}

export function loadHistoryFromDisk(): DraftDocument[] {
  try {
    return normalizeInputHistoryEntries(parseHistory(readFileSync(historyFile(), 'utf-8')));
  } catch (error) {
    if (!isENOENT(error)) warnError(HISTORY_NOT_READ, error);
    return [];
  }
}

export function installHistoryPersistence(): () => false | undefined {
  const previousFailed = activeTeardown?.() === false;
  const history = readHistoryFile(historyFile());
  let failed = readHistoryEvidence(history).kind === 'unknown' || previousFailed;
  inputHistoryStore.hydrate(recallHistory(history));

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingEntries: DraftDocument[] | null = null;
  let disposed = false;

  const flushPendingWrite = () => {
    if (pendingEntries === null) return;
    const entries = pendingEntries;
    pendingEntries = null;
    try {
      saveHistoryToDisk(entries);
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
