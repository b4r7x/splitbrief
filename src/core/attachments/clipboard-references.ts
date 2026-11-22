import { isUtf8 } from 'node:buffer';
import { constants, type BigIntStats } from 'node:fs';
import { access, lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseJsonlLine } from '../../lib/fs/read.js';
import { fsError } from '../../lib/fs/secure.js';
import { hasErrnoCode, isENOENT } from '../../utils/errno.js';
import { atPathReferences } from '../composer/at-path.js';
import { normalizeRestoredDraft } from '../composer/document.js';
import { HISTORY_FILE, readHistoryFile } from '../composer/input-history-file.js';
import {
  SESSION_LOG_FILE,
  STATE_FILE,
  sessionDir,
  sessionsRoot,
  SPLITBRIEF_DIR,
} from '../paths.js';
import { SESSION_LOG_MAX_ENTRY_BYTES, SessionLogEntrySchema } from '../schemas/session-log.js';
import { SUPPORTED_IMAGE_EXTS } from '../schemas/attachment.js';
import { readSessionDraft } from '../sessions/draft.js';
import { listSessionIds } from '../sessions/orphans.js';
import { classifyStateVersion, readRawState } from '../state/file.js';
import type { SessionRef } from '../types/session-ref.js';
import { clipboardRetentionError } from './clipboard-retention-errors.js';
import { resolveAttachmentPath } from './resolve.js';

export const CLIPBOARD_DIR = join(SPLITBRIEF_DIR, 'clipboard');
const IMAGE_EXT = SUPPORTED_IMAGE_EXTS.join('|');
const IMAGE_NAME = `[a-f0-9]{64}\\.(?:${IMAGE_EXT})`;
const IMAGE_REFERENCE = new RegExp(IMAGE_NAME, 'giu');
export const CLIPBOARD_IMAGE_NAME = new RegExp(`^${IMAGE_NAME}$`, 'u');
export const CLIPBOARD_CALL_IMAGE_NAME = new RegExp(
  `^call-image-[a-f0-9]{32}(?:--${IMAGE_NAME})?\\.(?:${IMAGE_EXT})$`,
  'u',
);
export const CLIPBOARD_CALL_DIRECTORY_PREFIX = 'call-images-';
export const CLIPBOARD_CALL_DIRECTORY_NAME = new RegExp(
  `^${CLIPBOARD_CALL_DIRECTORY_PREFIX}[a-zA-Z0-9]{6}$`,
  'u',
);

type Mark = (value: unknown, project: string) => Promise<void>;

function createMarker(clipboardDir: string, candidates: Set<string>): Mark {
  const visitedPaths = new Set<string>();

  async function markPath(path: string, project: string): Promise<void> {
    if (path === '' || path.includes('\0')) return;
    const full = resolveAttachmentPath(path, project);
    if (visitedPaths.has(full)) return;
    visitedPaths.add(full);
    try {
      const canonical = await realpath(full);
      if (dirname(canonical) === clipboardDir)
        candidates.delete(canonical.slice(clipboardDir.length + 1).toLowerCase());
    } catch (error) {
      if (!hasErrnoCode(error, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP')) throw error;
    }
  }

  async function mark(value: unknown, project: string): Promise<void> {
    if (candidates.size === 0) return;
    if (typeof value === 'string') {
      // Paths can also be embedded in generated prompts, reports, or text written by older builds.
      for (const match of value.matchAll(IMAGE_REFERENCE))
        candidates.delete(match[0].toLowerCase());
      const text = value.trim();
      for (const { path } of atPathReferences(value)) await markPath(path, project);
      const imageCommand = /^\/image\s+(.+)$/su.exec(text)?.[1];
      if (imageCommand) await markPath(imageCommand.replace(/^(["'])(.*)\1$/su, '$2'), project);
      for (const match of text.matchAll(
        /(?:"([^"\r\n]+)"|'([^'\r\n]+)'|((?:\\[^\r\n]|[^\s"'<>])+))/gu,
      )) {
        const raw = match[1] ?? match[2] ?? match[3] ?? '';
        const quoted = match[1] !== undefined || match[2] !== undefined;
        const token = quoted ? raw : raw.replace(/\\([^\r\n])/gu, '$1');
        const prose = token.replace(/^[(`[]+|[`)\],;:]+$/gu, '');
        if (quoted || token.includes('/') || token.includes('.')) {
          await markPath(token, project);
          if (prose !== token) await markPath(prose, project);
        }
      }
      // Structured path fields may contain spaces and need no quoting.
      if (isAbsolute(text) || (text.length < 4096 && !/[\r\n]/u.test(text))) {
        await markPath(text, project);
      }
    } else if (Array.isArray(value)) {
      for (const entry of value) await mark(entry, project);
    } else if (value !== null && typeof value === 'object') {
      for (const entry of Object.values(value)) await mark(entry, project);
    }
  }
  return mark;
}

async function checkDirectory(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory()) throw fsError.unexpectedEntryType(path, 'directory');
    return true;
  } catch (error) {
    if (isENOENT(error)) return false;
    throw error;
  }
}

function artifactIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}`;
}

async function markArtifacts(
  root: string,
  projectDir: string,
  clipboard: string,
  savedFiles: ReadonlyMap<string, string | undefined>,
  mark: Mark,
): Promise<void> {
  const covered = new Map<string, { identity: string; children: string[] | undefined }>();
  const links = new Map<string, string>();
  const targets = new Map<string, string>();
  const rechecked = new Set<string>();

  const requireUnchanged = async (path: string, identity: string): Promise<void> => {
    if (artifactIdentity(await lstat(path, { bigint: true })) !== identity)
      throw clipboardRetentionError.artifactChanged(path);
  };

  async function walk(path: string): Promise<void> {
    const stats = await lstat(path, { bigint: true });
    const identity = artifactIdentity(stats);
    if (savedFiles.has(path) && savedFiles.get(path) !== identity)
      throw clipboardRetentionError.savedDataChanged(path);
    if (stats.isSymbolicLink()) {
      links.set(path, identity);
      return;
    }
    const children = stats.isDirectory() ? await readdir(path) : undefined;
    if (children !== undefined) {
      for (const name of children) await walk(join(path, name));
    } else if (stats.isFile()) {
      if (!savedFiles.has(path)) {
        const file = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          if (artifactIdentity(await file.stat({ bigint: true })) !== identity)
            throw clipboardRetentionError.artifactChanged(path);
          const bytes = await file.readFile();
          const json = path.endsWith('.json');
          if (isUtf8(bytes)) {
            const text = bytes.toString('utf8');
            await mark(json ? JSON.parse(text) : text, projectDir);
          } else if (json) {
            throw clipboardRetentionError.invalidSavedText(path);
          }
        } finally {
          await file.close();
        }
      }
    } else {
      throw clipboardRetentionError.uninspectableEntry(path);
    }
    await requireUnchanged(path, identity);
    covered.set(path, { identity, children });
  }

  async function recheckTarget(path: string, identity: string): Promise<void> {
    if (rechecked.has(path)) return;
    const children = covered.get(path)?.children;
    if (children !== undefined) {
      for (const name of children) {
        const child = join(path, name);
        const scanned = covered.get(child);
        if (scanned !== undefined) await recheckTarget(child, scanned.identity);
      }
    }
    await requireUnchanged(path, identity);
    rechecked.add(path);
  }

  await walk(root);
  for (const [path, identity] of links) {
    await requireUnchanged(path, identity);
    const target = await realpath(path);
    const scanned = covered.get(target);
    if (scanned !== undefined) {
      targets.set(target, scanned.identity);
    } else if (
      dirname(target) === clipboard &&
      CLIPBOARD_IMAGE_NAME.test(target.slice(clipboard.length + 1))
    ) {
      const stats = await lstat(target, { bigint: true });
      if (!stats.isFile()) throw fsError.unexpectedEntryType(target, 'regular clipboard image');
      await access(target, constants.R_OK);
      await mark(target, projectDir);
      targets.set(target, artifactIdentity(stats));
    } else {
      throw clipboardRetentionError.unreadableLink(path);
    }
    if ((await realpath(path)) !== target) throw clipboardRetentionError.artifactChanged(path);
  }
  for (const [path, identity] of links) await requireUnchanged(path, identity);
  for (const [path, identity] of targets) await recheckTarget(path, identity);
}

async function savedFileIdentity(path: string): Promise<string | undefined> {
  try {
    const stats = await lstat(path, { bigint: true });
    if (!stats.isFile()) throw fsError.unexpectedEntryType(path, 'regular session file');
    return artifactIdentity(stats);
  } catch (error) {
    if (isENOENT(error)) return undefined;
    throw error;
  }
}

async function markSession(ref: SessionRef, clipboard: string, mark: Mark): Promise<void> {
  const { projectDir, sessionId } = ref;
  const directory = sessionDir(projectDir, sessionId);
  const stateFile = join(directory, STATE_FILE);
  const logFile = join(directory, SESSION_LOG_FILE);
  const savedFiles = new Map([
    [stateFile, await savedFileIdentity(stateFile)],
    [logFile, await savedFileIdentity(logFile)],
  ]);
  const state = readRawState(ref);
  if (state.kind === 'malformed')
    throw clipboardRetentionError.unreadableState(stateFile, state.message);
  if (state.kind === 'present') {
    const version = classifyStateVersion(state.raw.value);
    if (version.kind === 'malformed' || version.kind === 'future-version')
      throw clipboardRetentionError.unreadableState(stateFile, version.message);
    await mark(state.raw.value, projectDir);
  }

  if (savedFiles.get(logFile) !== undefined) {
    const file = await open(
      logFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stream = file.createReadStream({ encoding: 'utf8' });
    try {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) {
        const parsed =
          Buffer.byteLength(line, 'utf8') <= SESSION_LOG_MAX_ENTRY_BYTES
            ? parseJsonlLine(line)
            : undefined;
        if (parsed?.kind === 'blank') continue;
        if (parsed?.kind !== 'value' || !SessionLogEntrySchema.safeParse(parsed.value).success) {
          throw clipboardRetentionError.incompleteLog(directory);
        }
        await mark(parsed.value, projectDir);
      }
    } finally {
      stream.destroy();
      await file.close();
    }
  }
  for (const [path, identity] of savedFiles) {
    if ((await savedFileIdentity(path)) !== identity)
      throw clipboardRetentionError.savedDataChanged(path);
  }
  await markArtifacts(directory, projectDir, clipboard, savedFiles, mark);
  await mark(readSessionDraft(ref), projectDir);
}

function readClipboardHistory(historyPath: string) {
  const history = readHistoryFile(historyPath);
  if (history.kind === 'unreadable') throw history.error;
  if (history.kind === 'legacy' || (history.kind === 'complete' && !history.exact)) {
    throw fsError.unexpectedEntryType(historyPath, 'complete version 1 history file');
  }
  return history;
}

export async function unreferencedClipboardImages(
  home: string,
  projects: readonly string[],
  candidates: Set<string>,
): Promise<{ unreferenced: Set<string>; assertHistoryUnchanged: () => void }> {
  const clipboard = await realpath(join(home, CLIPBOARD_DIR));
  const historyPath = join(home, HISTORY_FILE);
  const history = readClipboardHistory(historyPath);
  const historyReferences =
    history.kind === 'complete'
      ? [history.entries, history.entries.map(normalizeRestoredDraft)]
      : [];
  const mark = createMarker(clipboard, candidates);
  for (const project of projects) {
    await mark(historyReferences, project);
    if (!(await checkDirectory(join(project, SPLITBRIEF_DIR)))) continue;
    const sessions = sessionsRoot(project);
    if (!(await checkDirectory(sessions))) continue;
    // listSessionIds skips aliases and invalid names. A symlink can hide a saved run.
    if (
      (await readdir(sessions, { withFileTypes: true })).some((entry) => entry.isSymbolicLink())
    ) {
      throw clipboardRetentionError.uninspectableSessions(sessions);
    }
    for (const sessionId of listSessionIds(project))
      await markSession({ projectDir: project, sessionId }, clipboard, mark);
  }
  return {
    unreferenced: candidates,
    assertHistoryUnchanged: () => {
      const current = readClipboardHistory(historyPath);
      if (history.kind === 'missing' && current.kind === 'missing') return;
      if (
        history.kind === 'complete' &&
        current.kind === 'complete' &&
        history.targetPath === current.targetPath &&
        history.bytes.equals(current.bytes)
      )
        return;
      throw clipboardRetentionError.historyChanged(historyPath);
    },
  };
}
