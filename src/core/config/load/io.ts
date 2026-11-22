import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import YAML, { parseDocument, type Document } from 'yaml';
import { CONFIG_VERSION, type Config } from '../../schemas/config.js';
import { retiredValueNotices, validateConfig } from './validation/config.js';
import { fromYaml, toYaml } from './transform.js';
import { createDefaultConfig, mergeWithDefaults } from './defaults.js';
import {
  CONFIG_RELATIVE_PATH,
  canonicalConfigTarget,
  configPath,
  configRevisionsMatch,
  ensureConfigGitignore,
  readConfigDocument,
  applyConfigDocumentEdits,
  renderConfigDocumentEdits,
  type ConfigDocumentEdit,
  type ConfigDocumentSnapshot,
} from './document.js';
import { SPLITBRIEF_DIR, CONFIG_FILE } from '../../paths.js';
import { checkConfigPermissions } from '../../../lib/fs/secure.js';
import { confinedWriteFile, confinedEnsureDir } from '../../../lib/fs/confined.js';
import { confinedAtomicWriteFile } from '../../../lib/fs/atomic-write/write.js';
import type { ConfigRevision, ExpectedConfigRevision } from '../../../lib/fs/atomic-write/types.js';
import { SECURE_FILE_MODE } from '../../../lib/fs/secure.js';
import { narrowRecord } from '../../../utils/type-guards.js';
import { configError } from '../errors.js';

export interface LoadConfigResult {
  config: Config;
  warnings: string[];
  loaderDiagnostics: ConfigLoaderDiagnostic[];
  rawYaml: string;
  rawBytes: Uint8Array;
  document: Document.Parsed;
  revision: ExpectedConfigRevision;
}

/** What the load found in the file itself: the file's permissions, and a retired value it holds. */
export type ConfigLoaderDiagnostic =
  | { kind: 'config-file-permissions' }
  | { kind: 'retired-value'; notice: string };

export function formatConfigLoaderDiagnostic(diagnostic: ConfigLoaderDiagnostic): string {
  if (diagnostic.kind === 'retired-value') return diagnostic.notice;
  return `The file's group or other users can change ${CONFIG_RELATIVE_PATH}. SPLITBRIEF still uses it; run chmod 600 on the file to fix this.`;
}

/** One line per distinct notice, in the order the load found them. */
export function formatConfigLoaderDiagnostics(
  diagnostics: readonly ConfigLoaderDiagnostic[],
): string[] {
  return [...new Set(diagnostics.map(formatConfigLoaderDiagnostic))];
}

export type ConfigDocumentTransactionResult =
  | Readonly<{ kind: 'saved'; revision: ConfigRevision; ignoreRuleAdded: boolean }>
  | Readonly<{ kind: 'conflict'; currentRevision: ExpectedConfigRevision }>
  | Readonly<{
      kind: 'durability-uncertain';
      observedRevision: ConfigRevision;
      warning: string;
    }>;

type ConfigDocumentAtomicWriter = typeof confinedAtomicWriteFile;

const configTransactions = new Map<string, Promise<void>>();
const DURABILITY_WARNING =
  'Config replacement is visible, but directory durability could not be confirmed.';

function parseLoadedConfig(
  projectDir: string,
  snapshot: ConfigDocumentSnapshot,
): Omit<LoadConfigResult, keyof ConfigDocumentSnapshot> {
  const filePath = configPath(projectDir);
  const loaderDiagnostics: ConfigLoaderDiagnostic[] = [];
  if (process.platform !== 'win32' && !checkConfigPermissions(filePath)) {
    loaderDiagnostics.push({ kind: 'config-file-permissions' });
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(snapshot.rawYaml);
  } catch (err) {
    throw configError.invalidYaml(CONFIG_RELATIVE_PATH, err);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw configError.validationFailed(filePath, [
      `Configuration in ${SPLITBRIEF_DIR}/${CONFIG_FILE} must be a YAML object.`,
    ]);
  }

  const camelRecord = narrowRecord(fromYaml(parsed));
  if (!camelRecord) throw configError.notAnObject('Config');
  if (camelRecord['version'] !== CONFIG_VERSION) {
    throw configError.unsupportedVersion(camelRecord['version']);
  }

  const merged = mergeWithDefaults(camelRecord);
  const { errors, data } = validateConfig(merged);
  if (errors.length > 0) {
    const lines = [`Configuration errors in ${SPLITBRIEF_DIR}/${CONFIG_FILE}:`];
    for (const err of errors) lines.push(`  ${err.path}: ${err.message}`);
    throw configError.validationFailed(
      filePath,
      lines,
      errors.flatMap((err) => err.diagnosticState ?? []),
    );
  }
  if (!data) {
    throw configError.validationFailed(filePath, [
      'Unexpected validation state: no data after successful validation',
    ]);
  }
  // The raw file names a retired value; the config it loads as no longer does (`approve: all` loads
  // as `plan`), so only the load can say so.
  loaderDiagnostics.push(
    ...retiredValueNotices(merged).map((notice) => ({ kind: 'retired-value' as const, notice })),
  );
  return {
    config: data,
    loaderDiagnostics,
    warnings: formatConfigLoaderDiagnostics(loaderDiagnostics),
  };
}

export function loadConfig(projectDir: string): LoadConfigResult {
  const snapshot = readConfigDocument(projectDir);
  if (snapshot.revision === null) {
    return {
      config: createDefaultConfig(),
      warnings: [],
      loaderDiagnostics: [],
      ...snapshot,
    };
  }
  return { ...parseLoadedConfig(projectDir, snapshot), ...snapshot };
}

export function writeConfig(projectDir: string, config: Config): string {
  const text = YAML.stringify(toYaml(config));
  confinedEnsureDir(projectDir, SPLITBRIEF_DIR);
  confinedWriteFile(projectDir, CONFIG_RELATIVE_PATH, text);
  return text;
}

async function serializedConfigTransaction<T>(
  path: string,
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  signal?.throwIfAborted();
  const prior = configTransactions.get(path) ?? Promise.resolve();
  const { promise: turn, resolve: release } = Promise.withResolvers<void>();
  const queued = prior.then(() => turn);
  configTransactions.set(path, queued);
  void queued.then(() => {
    if (configTransactions.get(path) === queued) configTransactions.delete(path);
  });
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal?.reason);
  try {
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await (signal === undefined ? prior : Promise.race([prior, cancelled.promise]));
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    return await operation();
  } finally {
    release();
  }
}

async function transactConfigDocumentWithWriter(
  projectDir: string,
  expectedRevision: ExpectedConfigRevision,
  edits: readonly ConfigDocumentEdit[],
  atomicWrite: ConfigDocumentAtomicWriter,
  allowRootReplacement: boolean,
  signal?: AbortSignal,
): Promise<ConfigDocumentTransactionResult> {
  const transactionPath =
    canonicalConfigTarget(projectDir) ?? join(realpathSync(projectDir), CONFIG_RELATIVE_PATH);
  return serializedConfigTransaction(
    transactionPath,
    async () => {
      const snapshot = readConfigDocument(projectDir);
      if (!configRevisionsMatch(expectedRevision, snapshot.revision)) {
        return { kind: 'conflict', currentRevision: snapshot.revision };
      }
      if (edits.length === 0 && snapshot.revision !== null) {
        return { kind: 'saved', revision: snapshot.revision, ignoreRuleAdded: false };
      }
      if (
        expectedRevision !== null &&
        !allowRootReplacement &&
        edits.some((edit) => edit.path.length === 0)
      ) {
        throw configError.validationFailed(configPath(projectDir), [
          'Root config replacement is reserved for explicit force initialization.',
        ]);
      }

      const rawYaml = renderConfigDocumentEdits(snapshot, edits);
      const intendedSnapshot: ConfigDocumentSnapshot = {
        rawBytes: Buffer.from(rawYaml),
        rawYaml,
        document: parseDocument(rawYaml),
        revision: snapshot.revision,
      };
      parseLoadedConfig(projectDir, intendedSnapshot);
      confinedEnsureDir(projectDir, SPLITBRIEF_DIR);

      const targetPath = canonicalConfigTarget(projectDir);
      if (targetPath === null) throw configError.unreadable(CONFIG_RELATIVE_PATH);
      // The save that creates the file owns the ignore rule. It lands first, so a failed rule write
      // leaves no config behind and the retry is a creation again.
      const ignoreRuleAdded =
        (expectedRevision === null || allowRootReplacement) &&
        (await ensureConfigGitignore(projectDir));
      const result = await atomicWrite(targetPath, intendedSnapshot.rawBytes, {
        expectedRevision,
        mode: SECURE_FILE_MODE,
        signal,
      });
      if (result.kind === 'conflict') {
        const current = readConfigDocument(projectDir);
        return { kind: 'conflict', currentRevision: current.revision };
      }
      if (result.kind === 'written') {
        return { kind: 'saved', revision: result.revision, ignoreRuleAdded };
      }

      const actual = readConfigDocument(projectDir);
      if (actual.revision === null) throw configError.unreadable(CONFIG_RELATIVE_PATH);
      parseLoadedConfig(projectDir, actual);
      return {
        kind: 'durability-uncertain',
        observedRevision: actual.revision,
        warning: DURABILITY_WARNING,
      };
    },
    signal,
  );
}

export async function transactConfigDocument(
  projectDir: string,
  expectedRevision: ExpectedConfigRevision,
  edits: readonly ConfigDocumentEdit[],
  signal?: AbortSignal,
): Promise<ConfigDocumentTransactionResult> {
  return transactConfigDocumentWithWriter(
    projectDir,
    expectedRevision,
    edits,
    confinedAtomicWriteFile,
    false,
    signal,
  );
}

export async function transactConfigDocumentForTest(
  projectDir: string,
  expectedRevision: ExpectedConfigRevision,
  edits: readonly ConfigDocumentEdit[],
  atomicWrite: ConfigDocumentAtomicWriter,
): Promise<ConfigDocumentTransactionResult> {
  return transactConfigDocumentWithWriter(projectDir, expectedRevision, edits, atomicWrite, false);
}

export function writeConfigDocument(
  projectDir: string,
  rawYaml: string,
  edits: readonly ConfigDocumentEdit[],
): string {
  const doc = parseDocument(rawYaml);
  applyConfigDocumentEdits(doc, edits);
  const text = doc.toString();
  confinedEnsureDir(projectDir, SPLITBRIEF_DIR);
  confinedWriteFile(projectDir, CONFIG_RELATIVE_PATH, text);
  return text;
}

export async function initConfig(
  projectDir: string,
  config: Config,
  opts: { force?: boolean; expectedRevision?: ExpectedConfigRevision } = {},
): Promise<ConfigDocumentTransactionResult> {
  const revision =
    opts.expectedRevision === undefined
      ? readConfigDocument(projectDir).revision
      : opts.expectedRevision;
  if (!opts.force && revision !== null) return { kind: 'saved', revision, ignoreRuleAdded: false };
  return transactConfigDocumentWithWriter(
    projectDir,
    revision,
    [{ path: [], value: toYaml(config) }],
    confinedAtomicWriteFile,
    opts.force === true,
  );
}
