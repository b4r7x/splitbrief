import {
  reviewFindingCounts,
  reviewOutcomeOf,
  reviewOutcomeWord,
} from '../../../../core/review/verdict.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EvidenceLedger } from '../../../../core/schemas/evidence.js';
import type {
  ReviewPacket,
  ReviewPacketFinalReviewStatus,
} from '../../../../core/schemas/review/packet.js';
import { generatedToolStatePaths, type ToolFileStart } from '../../../runners/internal-state.js';
import { REVIEW_FILE, STATE_FILE, sessionDir } from '../../../../core/paths.js';
import { getCommittedFilesSince, getCurrentDiff, getDiffSince } from '../../../../lib/git/diff.js';
import { getGitStatus } from '../../../../lib/git/files.js';
import { type RunStartBase, resolveRunStartBase } from '../../../../lib/git/refs.js';
import { diffFileEntries } from '../../../../lib/git/entry-diff.js';
import { splitDiffByFile } from '../../../../lib/git/diff-sections.js';
import { error } from '../../../../utils/error.js';
import {
  candidateOf,
  captureWorkspaceComparison,
  normalizeWorkspaceEntry,
  readBaseBytes,
} from '../../apply/states.js';
import { readConfinedEntry } from '../../approval/file-snapshots/entry/read.js';
import { createRunBaseReader, type RunBaseFile } from '../../isolation/run-base/reader.js';
import type { RunBase } from '../../isolation/run-base/tree.js';
import { GITIGNORE_FILE } from '../../approval/staged-project/gitignore.js';
import { readSeedGitignore } from '../../isolation/seed.js';
import { recordStartingGitignore, userVisibleChangedFiles } from '../../changed-files-baseline.js';
import { uniquePush, uniqueSorted } from '../../../../utils/collections.js';
import { extractFrontmatter } from '../../../../utils/frontmatter.js';
import type { DriftReport } from '../../../../core/schemas/drift.js';
import { readFinalReviewRecord } from '../../../../core/review/store.js';

const REVIEW_EXCERPT_MAX = 500;

type PersistedRunBaseline = {
  fingerprints?: Readonly<Record<string, string>> | undefined;
  head: string | null;
  runStartChangedFiles?: readonly string[] | undefined;
};

type RunUniverse = {
  /** The diff of every run change, each from the file as the run started. */
  fullDiff: string;
  changedFiles: string[];
  /** The files already changed when the run started: the user's own work, never a run change. */
  preRunFiles: string[];
  /** The recorded setup write the run left alone. */
  setupFiles: string[];
};

type RunWorkingTree = {
  base: RunStartBase;
  changedFiles: string[];
  /** The untracked run changes the git diff adds. */
  untracked: string[];
  preRunFiles: string[];
  /** The recorded setup write the run left alone. */
  setupFiles: string[];
  /** Paths excluded from the raw Git diff. */
  excludedFromGit: ReadonlySet<string>;
  /** Run changes compared against their saved entries. */
  entryChanges: Map<string, Extract<RunBaseFile, { kind: 'new' | 'changed' }>>;
};

// The changes of this run: the workspace against its state when the run started. Git compares
// with the base commit, so a file already changed then is a run change only when the run base
// shows the run changed it again. One `git status` per call: it lists the changed files and the
// untracked files the diff adds, so the diff never reads it again.
async function readRunWorkingTree(
  workspaceDir: string,
  baseline: PersistedRunBaseline,
  runBase: RunBase | undefined,
  start: ToolFileStart,
): Promise<RunWorkingTree> {
  const base = await resolveRunStartBase({ projectDir: workspaceDir, head: baseline.head });
  const status = await getGitStatus(workspaceDir);
  const working = userVisibleChangedFiles(status.files.map((file) => file.path));
  const committed =
    base.kind === 'working-tree-only'
      ? []
      : userVisibleChangedFiles(await getCommittedFilesSince(workspaceDir, base.ref));
  const gitFiles = [...committed, ...working];
  const preRun = new Set(baseline.runStartChangedFiles);
  const seed = runBase && (await readSeedGitignore(runBase));
  const setupWroteIgnore = seed !== undefined;
  // Old baselines could omit a user rule. Only the saved starting entry can restore ownership.
  if (
    runBase !== undefined &&
    !preRun.has(GITIGNORE_FILE) &&
    (setupWroteIgnore || Object.hasOwn(baseline.fingerprints ?? {}, GITIGNORE_FILE))
  ) {
    await recordStartingGitignore(preRun, workspaceDir, baseline.head, seed, runBase);
  }
  const preRunFiles = [...preRun].sort();
  const compareFiles = new Set(preRunFiles);
  if (setupWroteIgnore || (runBase !== undefined && gitFiles.includes(GITIGNORE_FILE))) {
    compareFiles.add(GITIGNORE_FILE);
  }
  const generated = await generatedToolStatePaths(workspaceDir, new Set(working), start);
  const excludedFromGit = new Set([...compareFiles, ...generated]);
  const setupFiles: string[] = [];
  const entryChanges: RunWorkingTree['entryChanges'] = new Map();
  if (compareFiles.size > 0) {
    if (runBase === undefined) throw runUniverseError.missingRunBase();
    const read = await createRunBaseReader({
      ...runBase,
      workspaceDir,
      fingerprints: baseline.fingerprints,
    });
    for (const file of compareFiles) {
      if (generated.includes(file)) continue;
      const atBase = await read(file);
      if (atBase.kind === 'new' || atBase.kind === 'changed') {
        entryChanges.set(file, atBase);
      } else if (
        file === GITIGNORE_FILE &&
        setupWroteIgnore &&
        atBase.kind === 'unchanged' &&
        !preRunFiles.includes(file)
      ) {
        setupFiles.push(file);
      }
    }
  }
  const ownFiles = gitFiles.filter((file) => !excludedFromGit.has(file));
  return {
    base,
    changedFiles: uniqueSorted([...ownFiles, ...entryChanges.keys()]),
    untracked: userVisibleChangedFiles(status.not_added).filter(
      (file) => !excludedFromGit.has(file),
    ),
    preRunFiles,
    setupFiles,
    excludedFromGit,
    entryChanges,
  };
}

const runUniverseError = {
  missingRunBase: () =>
    error(
      'run-universe-missing-run-base',
      'The run recorded files changed before it started but no run base to compare them with, so its own changes cannot be told apart. Start a new run.',
    ),
} as const;

async function compareWorkspace(workspaceDir: string, runBase: RunBase | undefined) {
  if (runBase === undefined) throw runUniverseError.missingRunBase();
  const entries = await captureWorkspaceComparison({
    ...runBase,
    workspaceDir,
    workspaceEntryOptions: {
      toolFileStart: runBase,
      ignoreProjectDir: runBase.projectDir,
      trackedHead: runBase.head ?? undefined,
    },
  });
  return { ...entries, changedFiles: Object.keys(candidateOf(entries)).sort() };
}

async function universeWithoutGit(
  workspaceDir: string,
  runBase: RunBase | undefined,
): Promise<RunUniverse> {
  const { base, ours, changedFiles } = await compareWorkspace(workspaceDir, runBase);
  const diffs: string[] = [];
  for (const path of changedFiles) {
    const atBase = base.get(path);
    const current = ours.get(path);
    const baseBytes = atBase?.kind === 'file' ? await readBaseBytes(path, atBase) : null;
    if (atBase?.kind === 'file' && baseBytes === null) continue;
    const file =
      current?.kind === 'file'
        ? await normalizeWorkspaceEntry(await readConfinedEntry(workspaceDir, path), path, base)
        : null;
    const after = current?.kind === 'symlink' ? current : file?.kind === 'file' ? file : null;
    const before =
      atBase?.kind === 'symlink'
        ? atBase
        : baseBytes === null
          ? null
          : {
              bytes: baseBytes,
              mode:
                (atBase?.kind === 'file' ? atBase.mode : undefined) ??
                (file?.kind === 'file' ? file.mode : 0o644),
            };
    diffs.push(await diffFileEntries({ path, before, after }));
  }
  return { fullDiff: diffs.join(''), changedFiles, preRunFiles: [], setupFiles: [] };
}

export async function resolveRunUniverse(input: {
  workspaceDir: string;
  baseline: PersistedRunBaseline;
  runBase: RunBase | undefined;
  toolFileStart: ToolFileStart;
}): Promise<RunUniverse> {
  const { workspaceDir } = input;
  if (!existsSync(join(workspaceDir, '.git')))
    return universeWithoutGit(workspaceDir, input.runBase);
  const tree = await readRunWorkingTree(
    workspaceDir,
    input.baseline,
    input.runBase,
    input.toolFileStart,
  );
  const gitDiff =
    tree.base.kind === 'working-tree-only'
      ? await getCurrentDiff(workspaceDir, tree.untracked)
      : await getDiffSince(workspaceDir, tree.base.ref, tree.untracked);
  const sections = splitDiffByFile(gitDiff);
  const diffs = sections
    .filter(
      ({ before, after }) => !tree.excludedFromGit.has(before) && !tree.excludedFromGit.has(after),
    )
    .map(({ diff }) => diff);
  for (const [path, atBase] of tree.entryChanges) {
    const base = atBase.kind === 'changed' ? atBase.base : null;
    if (atBase.kind === 'changed' && base === null) {
      // The base snapshot holds no copy to start from: the diff from the base commit stands.
      diffs.push(...sections.filter(({ after }) => after === path).map(({ diff }) => diff));
      continue;
    }
    const after = atBase.current.kind === 'absent' ? null : atBase.current;
    const before =
      base === null
        ? null
        : base.kind === 'symlink'
          ? base
          : {
              bytes: base.bytes,
              // A manifest older than modes recorded none: the current mode stands in for it.
              mode: base.mode ?? (after?.kind === 'file' ? after.mode : 0o644),
            };
    diffs.push(await diffFileEntries({ path, before, after }));
  }
  return {
    fullDiff: diffs.join(''),
    changedFiles: tree.changedFiles,
    preRunFiles: tree.preRunFiles,
    setupFiles: tree.setupFiles,
  };
}

/** The user's own files the run left alone: changed when the run started, not changed by the run. */
export function runUserFiles(
  universe: Pick<RunUniverse, 'preRunFiles' | 'changedFiles'>,
): ReadonlySet<string> {
  return new Set(universe.preRunFiles.filter((file) => !universe.changedFiles.includes(file)));
}

export async function resolveChangedFiles(opts: {
  workspaceDir: string;
  drift: DriftReport | null;
  missing: string[];
  baseline: PersistedRunBaseline | undefined;
  runBase: RunBase | undefined;
  toolFileStart: ToolFileStart;
}): Promise<string[]> {
  const { workspaceDir, drift, missing, baseline } = opts;
  if (drift) return uniqueSorted(drift.changedFiles);
  if (!baseline) {
    uniquePush(missing, 'run-start baseline');
    return [];
  }
  const inGit = existsSync(join(workspaceDir, '.git'));
  try {
    const { changedFiles: files } = inGit
      ? await readRunWorkingTree(workspaceDir, baseline, opts.runBase, opts.toolFileStart)
      : await compareWorkspace(workspaceDir, opts.runBase);
    if (files.length === 0) uniquePush(missing, 'changed files');
    return files;
  } catch {
    uniquePush(missing, inGit ? 'git status' : 'run workspace base');
    return [];
  }
}

async function readReviewBody(projectDir: string, sessionId: string): Promise<string | null> {
  const target = join(sessionDir(projectDir, sessionId), REVIEW_FILE);
  if (!existsSync(target)) return null;
  const body = extractFrontmatter(await readFile(target, 'utf8')).body;
  if (body.replace(/\s+/g, ' ').trim().length === 0) return null;
  return body;
}

function reviewExcerpt(body: string): string | null {
  const normalized = body.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return null;
  if (normalized.length <= REVIEW_EXCERPT_MAX) return normalized;
  return `${normalized.slice(0, REVIEW_EXCERPT_MAX - 3)}...`;
}

export async function buildFinalReview(opts: {
  projectDir: string;
  sessionId: string;
  requestedStatus: 'written' | 'failed';
  ledger: EvidenceLedger | null;
  missing: string[];
}): Promise<ReviewPacket['finalReview']> {
  const { projectDir, sessionId, requestedStatus, ledger, missing } = opts;
  const target = join(sessionDir(projectDir, sessionId), REVIEW_FILE);
  const exists = existsSync(target);
  if (!exists) uniquePush(missing, REVIEW_FILE);
  const status: ReviewPacketFinalReviewStatus =
    requestedStatus === 'failed' ? 'failed' : exists ? 'written' : 'missing';
  const statusText =
    status === 'written'
      ? `Reviewer final review written to ${REVIEW_FILE}.`
      : status === 'failed'
        ? `Reviewer final review failed; ${REVIEW_FILE} may be absent.`
        : `${REVIEW_FILE} was not available.`;
  const review = readFinalReviewRecord({ projectDir, sessionId });
  const body = review.kind === 'task-only' ? null : await readReviewBody(projectDir, sessionId);
  const outcome = review.kind === 'final' ? reviewOutcomeOf(review.record) : null;
  return {
    path: REVIEW_FILE,
    status,
    evidenceStatus: ledger?.finalReview?.status ?? null,
    statusText,
    excerpt: body === null ? null : reviewExcerpt(body),
    verdict: outcome === null ? null : reviewOutcomeWord(outcome),
    criteriaPassed:
      outcome?.criteria.filter((criterion) => criterion.status === 'pass').length ?? 0,
    criteriaFailed:
      outcome?.criteria.filter((criterion) => criterion.status !== 'pass').length ?? 0,
    findingCounts:
      outcome === null ? { critical: 0, warning: 0, note: 0 } : reviewFindingCounts(outcome),
  };
}

export function sourceArtifactMissing(
  projectDir: string,
  sessionId: string,
  missing: string[],
): void {
  if (!existsSync(join(sessionDir(projectDir, sessionId), STATE_FILE)))
    uniquePush(missing, STATE_FILE);
}
