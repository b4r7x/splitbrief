import { ensureSeedGitignore, reserveWorkspaceSeed } from '../../isolation/seed.js';
import { summarizeDiff } from '../../../../lib/git/diff-sections.js';
import { TaskIdSchema } from '../../../../core/schemas/task.js';
import { appendReviewChanges } from '../../../../core/evidence/review-changes.js';
import {
  captureChangedFilesBaseline,
  serializeChangedFilesBaseline,
  refreshChangedFilesBaseline,
} from '../../changed-files-baseline.js';
import { setupProject } from '#testing/helpers/planning-phase.js';
import { writeSpecFile } from '../../../../core/sessions/spec-files.js';
import { describe, it, expect, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo, recordGitLaunches } from '#testing/helpers/git.js';
import type { DriftReport } from '../../../../core/schemas/drift.js';
import {
  REVIEW_FILE,
  REVIEW_JSON_FILE,
  sessionDir,
  snapshotManifestPath,
} from '../../../../core/paths.js';
import type { ReviewPacket } from '../../../../core/schemas/review/packet.js';
import {
  buildFinalReview,
  resolveChangedFiles,
  resolveRunUniverse,
  runUserFiles,
} from './sections-io.js';
import { writeRunPatch } from '../../apply/patch.js';
import { renderReviewPacketMarkdown } from './render.js';
import { makeReviewPacket } from '#testing/helpers/factories/review-packet.js';
import { NULL_CACHE } from '../../../providers/model/runtime-snapshot.js';
import { createSnapshot } from '../../../snapshots/create.js';

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) cleanupTempDir(d);
  dirs = [];
});

function makeProject(files: Record<string, string> = {}): {
  projectDir: string;
  runStartHead: string;
} {
  const projectDir = createTempDir('sections-io-test');
  dirs.push(projectDir);
  createTestGitRepo(projectDir, files);
  const runStartHead = execSync('git rev-parse HEAD', {
    cwd: projectDir,
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();
  return { projectDir, runStartHead };
}

function driftWith(changedFiles: string[]): DriftReport {
  return {
    version: 1,
    passed: true,
    changedFiles,
    expectedFiles: [],
    findings: [],
    briefHash: null,
  };
}

it('reviews the staged workspace against its saved base while the original checkout changes', async () => {
  const { projectDir, runStartHead } = makeProject({
    '.gitignore': '.splitbrief/\n',
    'input.txt': 'at the base\n',
  });
  const ref = { projectDir, sessionId: 'staged-review' };
  const { manifest } = await createSnapshot({ ...ref, phase: 'manual' });
  const workspaceDir = join(sessionDir(projectDir, ref.sessionId), 'stage', 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, '.gitignore'), '.splitbrief/\n');
  writeFileSync(join(workspaceDir, 'init.txt'), 'init');
  writeFileSync(join(workspaceDir, 'input.txt'), 'built in the workspace\n');
  writeFileSync(join(projectDir, 'input.txt'), 'changed in the checkout\n');
  writeFileSync(join(projectDir, 'unrelated.txt'), 'another session\n');

  const universe = await resolveRunUniverse({
    toolFileStart: ref,
    workspaceDir,
    baseline: { head: null, runStartChangedFiles: [] },
    runBase: { ...ref, snapshotId: manifest.id, head: runStartHead },
  });

  expect(universe.changedFiles).toEqual(['input.txt']);
  expect(universe.fullDiff).toContain('-at the base');
  expect(universe.fullDiff).toContain('+built in the workspace');
  expect(universe.fullDiff).not.toContain('changed in the checkout');
});

describe('resolveChangedFiles', () => {
  it('uses the drift report changed files (deduped, sorted) without consulting git or reporting missing', async () => {
    const { projectDir, runStartHead } = makeProject();
    const missing: string[] = [];

    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: driftWith(['src/b.ts', 'src/a.ts', 'src/a.ts']),
      missing,
      baseline: { head: runStartHead },
    });

    expect(files).toEqual(['src/a.ts', 'src/b.ts']);
    expect(missing).toEqual([]);
  });

  it('reports "changed files" missing instead of an empty-but-confident list when no drift report and the tree is clean', async () => {
    const { projectDir, runStartHead } = makeProject();
    const missing: string[] = [];

    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: { head: runStartHead },
    });

    expect(files).toEqual([]);
    expect(missing).toContain('changed files');
  });

  it('reports the run-start baseline missing instead of guessing the run boundary from git history', async () => {
    const { projectDir } = makeProject();
    const git = (args: string) => execSync(`git ${args}`, { cwd: projectDir, stdio: 'pipe' });
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'src/feature.ts'), 'export const x = 1;\n');
    git('add src/feature.ts');
    git('commit -m "feat(splitbrief): T1 - add feature"');

    const missing: string[] = [];
    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: undefined,
    });

    expect(files).toEqual([]);
    expect(missing).toEqual(['run-start baseline']);
  });

  it('surfaces files committed since run-start when per-task commits leave a clean working tree', async () => {
    const { projectDir, runStartHead } = makeProject();
    const git = (args: string) => execSync(`git ${args}`, { cwd: projectDir, stdio: 'pipe' });
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    // A per-task commit (prefixed `feat(splitbrief):`) moves the run's change out of
    // the working tree, leaving `git status` empty.
    writeFileSync(join(projectDir, 'src/feature.ts'), 'export const x = 1;\n');
    git('add src/feature.ts');
    git('commit -m "feat(splitbrief): T1 - add feature"');

    const missing: string[] = [];
    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: { head: runStartHead },
    });

    expect(files).toEqual(['src/feature.ts']);
    expect(missing).not.toContain('changed files');
  });

  it('routes the no-drift fallback through the run-baseline filter, dropping splitbrief-internal paths', async () => {
    const { projectDir, runStartHead } = makeProject();
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'src/feature.ts'), 'export const x = 1;\n');
    // An internal control-plane write that must NOT surface as a changed file.
    mkdirSync(join(projectDir, '.splitbrief', 'sessions'), { recursive: true });
    writeFileSync(join(projectDir, '.splitbrief', 'sessions', 'state.json'), '{}\n');

    const missing: string[] = [];
    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: { head: runStartHead },
    });

    expect(files).toContain('src/feature.ts');
    expect(files.some((f) => f.startsWith('.splitbrief'))).toBe(false);
    expect(missing).not.toContain('changed files');
  });

  it('uses the persisted run boundary for no-drift review packets', async () => {
    const { projectDir } = makeProject();
    const git = (args: string) =>
      execSync(`git ${args}`, { cwd: projectDir, stdio: 'pipe', encoding: 'utf8' }).trim();
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'src/pre-run.ts'), 'export const preRun = true;\n');
    git('add src/pre-run.ts');
    git('commit -m "feat(splitbrief): misleading pre-run subject"');
    const runStartHead = git('rev-parse HEAD');

    writeFileSync(join(projectDir, 'src/post-run.ts'), 'export const postRun = true;\n');
    git('add src/post-run.ts');
    git('commit -m "chore: arbitrary post-run subject"');

    const missing: string[] = [];
    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: { head: runStartHead },
    });

    expect(files).toEqual(['src/post-run.ts']);
    expect(missing).not.toContain('changed files');
  });

  it('includes commits from an explicitly captured unborn boundary', async () => {
    const { projectDir } = makeProject();
    const git = (args: string) => execSync(`git ${args}`, { cwd: projectDir, stdio: 'pipe' });
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'src/from-unborn.ts'), 'export const value = true;\n');
    git('add src/from-unborn.ts');
    git('commit -m "chore: arbitrary subject"');

    const missing: string[] = [];
    const files = await resolveChangedFiles({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      runBase: undefined,
      drift: null,
      missing,
      baseline: { head: null },
    });

    expect(files).toContain('src/from-unborn.ts');
    expect(missing).not.toContain('changed files');
  });

  it('lists the changed files without building a diff of the untracked files', async () => {
    const { projectDir, runStartHead } = makeProject();
    writeFileSync(join(projectDir, 'init.txt'), 'changed');
    writeFileSync(join(projectDir, 'new-a.txt'), 'a');
    writeFileSync(join(projectDir, 'new-b.txt'), 'b');
    const git = recordGitLaunches();
    try {
      const files = await resolveChangedFiles({
        toolFileStart: new Set<string>(),
        workspaceDir: projectDir,
        runBase: undefined,
        drift: null,
        missing: [],
        baseline: { head: runStartHead },
      });
      expect(files).toEqual(['init.txt', 'new-a.txt', 'new-b.txt']);
      expect(git.launches().filter((args) => args.startsWith('diff '))).toEqual([
        `diff --no-renames --name-only -z ${runStartHead} HEAD`,
      ]);
    } finally {
      git.restore();
    }
  });
});

describe('resolveRunUniverse', () => {
  it('reads git status once for the changed files and the diff', async () => {
    const { projectDir, runStartHead } = makeProject();
    writeFileSync(join(projectDir, 'init.txt'), 'CHANGED_BODY');
    writeFileSync(join(projectDir, 'new-a.txt'), 'UNTRACKED_BODY');
    const git = recordGitLaunches();
    try {
      const universe = await resolveRunUniverse({
        toolFileStart: new Set<string>(),
        workspaceDir: projectDir,
        baseline: { head: runStartHead },
        runBase: undefined,
      });
      expect(universe.changedFiles).toEqual(['init.txt', 'new-a.txt']);
      expect(universe.fullDiff).toContain('CHANGED_BODY');
      expect(universe.fullDiff).toContain('UNTRACKED_BODY');
      expect(git.launches().filter((args) => args.startsWith('status'))).toHaveLength(1);
    } finally {
      git.restore();
    }
  });

  it('keeps an ignore rule in the Git diff when the run has no saved base', async () => {
    const { projectDir, runStartHead } = makeProject({ '.gitignore': 'dist/\n' });
    writeFileSync(join(projectDir, '.gitignore'), 'dist/\n.splitbrief/\n');
    const review = await resolveRunUniverse({
      toolFileStart: new Set<string>(),
      workspaceDir: projectDir,
      baseline: { head: runStartHead, runStartChangedFiles: [] },
      runBase: undefined,
    });
    expect(review.changedFiles).toEqual(['.gitignore']);
    expect(review.fullDiff).toContain('\n+.splitbrief/\n');
    expect(review.setupFiles).toEqual([]);
  });
});

describe('resolveRunUniverse on a checkout changed before the run', () => {
  async function dirtyRun() {
    const { projectDir, runStartHead } = makeProject();
    writeFileSync(join(projectDir, 'init.txt'), 'USER_EDIT\n');
    writeFileSync(join(projectDir, 'user-script.mjs'), 'USER_SCRIPT\n');
    writeFileSync(join(projectDir, 'shared.txt'), 'USER_LINE\n');
    chmodSync(join(projectDir, 'user-script.mjs'), 0o755);
    // Latin-1 text: its bytes are no valid UTF-8.
    writeFileSync(join(projectDir, 'latin.txt'), Buffer.from('caf\xe9\n', 'latin1'));
    const ref = { projectDir, sessionId: 'dirty-run' };
    await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const runBase = { ...ref, snapshotId: base.manifest.id, head: runStartHead };
    const baseline = {
      head: runStartHead,
      runStartChangedFiles: ['init.txt', 'latin.txt', 'shared.txt', 'user-script.mjs'],
    };
    return { projectDir, runBase, baseline };
  }

  it('leaves out the files the run did not change, and diffs the rest from the run start', async () => {
    const { projectDir, runBase, baseline } = await dirtyRun();
    writeFileSync(join(projectDir, 'shared.txt'), 'USER_LINE\nRUN_LINE\n');
    writeFileSync(join(projectDir, 'run.txt'), 'RUN_FILE\n');
    rmSync(join(projectDir, 'user-script.mjs'));

    const universe = await resolveRunUniverse({
      toolFileStart: runBase,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual(['run.txt', 'shared.txt', 'user-script.mjs']);
    expect(universe.preRunFiles).toEqual([
      'init.txt',
      'latin.txt',
      'shared.txt',
      'user-script.mjs',
    ]);
    expect(universe.fullDiff).toContain('+RUN_FILE');
    expect(universe.fullDiff).toContain('+RUN_LINE');
    expect(universe.fullDiff).toContain('-USER_SCRIPT');
    expect(universe.fullDiff).not.toContain('+USER_LINE');
    expect(universe.fullDiff).not.toContain('USER_EDIT');
    expect(universe.fullDiff).toContain('deleted file mode 100755');
  });

  it('diffs a pre-run file from its base bytes, never from a UTF-8 reading of them', async () => {
    const { projectDir, runBase, baseline } = await dirtyRun();
    writeFileSync(join(projectDir, 'latin.txt'), Buffer.from('caf\xe9\nRUN\n', 'latin1'));

    const universe = await resolveRunUniverse({
      toolFileStart: runBase,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual(['latin.txt']);
    expect(universe.fullDiff).toContain('+RUN');
    expect(universe.fullDiff).not.toContain('-caf');
  });

  it('refuses to guess when the run recorded no run base for its pre-run files', async () => {
    const { projectDir, baseline } = await dirtyRun();
    await expect(
      resolveRunUniverse({
        toolFileStart: new Set<string>(),
        workspaceDir: projectDir,
        baseline,
        runBase: undefined,
      }),
    ).rejects.toThrow('no run base to compare them with');
  });

  async function captureReviewBase(projectDir: string) {
    const ref = { projectDir, sessionId: 'prerun-review' };
    const first = await createSnapshot({ ...ref, phase: 'manual' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const start = await captureChangedFilesBaseline(projectDir);
    const input = {
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline: serializeChangedFilesBaseline(start),
      runBase: { ...ref, snapshotId: base.manifest.id, head: start.head },
    };
    return { input, start, manifests: [first.manifest, base.manifest] };
  }

  async function expectReviewFiles(
    input: Parameters<typeof resolveRunUniverse>[0],
    paths: string[],
  ) {
    const missing: string[] = [];
    expect(await resolveChangedFiles({ ...input, drift: null, missing })).toEqual(paths);
    expect(missing).toEqual([]);
    const review = await resolveRunUniverse(input);
    expect(review.changedFiles).toEqual(paths);
    return review;
  }

  it('reviews the deleted children and new entries when a directory becomes a relative link', async () => {
    const { projectDir } = makeProject({ 'old/deep/a': 'first', 'old/b': 'second' });
    writeFileSync(join(projectDir, 'old/deep/a'), 'user edit\n');
    const { input } = await captureReviewBase(projectDir);
    renameSync(join(projectDir, 'old'), join(projectDir, 'moved'));
    symlinkSync('moved', join(projectDir, 'old'));
    const review = await expectReviewFiles(input, [
      'moved/b',
      'moved/deep/a',
      'old',
      'old/b',
      'old/deep/a',
    ]);
    expect(review.fullDiff).toContain('-user edit');
    expect(review.fullDiff).toContain('new file mode 120000');
    expect(review.fullDiff).toContain('+moved');
    expect([...runUserFiles(review)]).toEqual([]);
  });

  it.runIf(process.getuid?.() !== 0)(
    'reviews unrelated work beside a recorded unreadable file and its later replacement',
    async () => {
      const { projectDir } = makeProject();
      const path = join(projectDir, 'private.txt');
      writeFileSync(path, 'private', { mode: 0 });
      const { input } = await captureReviewBase(projectDir);
      writeFileSync(join(projectDir, 'run.txt'), 'run edit\n');
      const untouched = await expectReviewFiles(input, ['run.txt']);
      expect([...runUserFiles(untouched)]).toEqual(['private.txt']);
      expect(untouched.fullDiff).not.toContain('private.txt');
      rmSync(path);
      writeFileSync(path, 'replacement\n');
      const replaced = await expectReviewFiles(input, ['private.txt', 'run.txt']);
      expect(replaced.fullDiff).toContain('+replacement');
    },
  );

  it('compares historical links from recorded targets after a task refreshed its fingerprint', async () => {
    const { projectDir } = makeProject({ 'deleted.txt': 'committed' });
    rmSync(join(projectDir, 'deleted.txt'));
    symlinkSync('missing-original', join(projectDir, 'kept.link'));
    symlinkSync('missing-first', join(projectDir, 'edited.link'));
    symlinkSync('first-unbooked', join(projectDir, 'unbooked.link'));
    symlinkSync('missing-unrecorded', join(projectDir, 'unknown.link'));
    const { start, input, manifests } = await captureReviewBase(projectDir);
    for (const manifest of manifests) {
      delete manifest.symlinks;
      for (const entry of manifest.fileEntries) delete entry.mode;
      writeFileSync(snapshotManifestPath(input.runBase, manifest.id), JSON.stringify(manifest));
    }
    rmSync(join(projectDir, 'edited.link'));
    symlinkSync('missing-next', join(projectDir, 'edited.link'));
    rmSync(join(projectDir, 'unbooked.link'));
    symlinkSync('next-unbooked', join(projectDir, 'unbooked.link'));
    symlinkSync('created', join(projectDir, 'new.link'));
    symlinkSync('created', join(projectDir, 'deleted.txt'));
    appendReviewChanges(input.runBase, [
      {
        kind: 'captured',
        taskId: TaskIdSchema.parse('T001'),
        briefHash: 'first',
        path: 'edited.link',
        before: { symlink: 'missing-first' },
        after: { symlink: 'missing-next' },
      },
    ]);
    input.baseline = serializeChangedFilesBaseline(
      await refreshChangedFilesBaseline({
        projectDir,
        baseline: start,
        absorbedFiles: new Set(['edited.link']),
      }),
    );
    delete input.baseline.fingerprints['unknown.link'];
    const review = await expectReviewFiles(input, [
      'deleted.txt',
      'edited.link',
      'new.link',
      'unbooked.link',
    ]);
    expect([...runUserFiles(review)]).toEqual(['kept.link', 'unknown.link']);
    expect(review.fullDiff).not.toContain('kept.link');
    expect(review.fullDiff).not.toContain('unknown.link');
    expect(review.fullDiff).toContain('-first-unbooked');
    expect(review.fullDiff).toContain('+next-unbooked');
    expect(review.fullDiff).toContain('-missing-first');
    expect(review.fullDiff).toContain('+missing-next');
  });

  it('reviews the new child when a file deleted before the run becomes a directory', async () => {
    const { projectDir, runStartHead } = makeProject({ entry: 'original\n' });
    rmSync(join(projectDir, 'entry'));
    const ref = { projectDir, sessionId: 'prerun-deleted-file' };
    await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    mkdirSync(join(projectDir, 'entry'));
    writeFileSync(join(projectDir, 'entry', 'child.txt'), 'new\n');

    const universe = await resolveRunUniverse({
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline: { head: runStartHead, runStartChangedFiles: ['entry'] },
      runBase: { ...ref, snapshotId: base.manifest.id, head: runStartHead },
    });
    expect(universe.changedFiles).toEqual(['entry/child.txt']);
    expect(universe.fullDiff).toContain('+new');
  });

  it('sees equal-byte and different-byte file-to-symlink replacements on pre-run edited files', async () => {
    const { projectDir, runStartHead } = makeProject({
      'target-same.txt': 'same\n',
      'target-diff.txt': 'diff\n',
      'equal.txt': 'v1\n',
      'diff.txt': 'v1\n',
    });
    writeFileSync(join(projectDir, 'equal.txt'), 'same\n');
    writeFileSync(join(projectDir, 'diff.txt'), 'same\n');
    chmodSync(join(projectDir, 'equal.txt'), 0o644);
    chmodSync(join(projectDir, 'diff.txt'), 0o644);

    const ref = { projectDir, sessionId: 'prerun-file-to-link' };
    await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const runBase = { ...ref, snapshotId: base.manifest.id, head: runStartHead };
    const baseline = { head: runStartHead, runStartChangedFiles: ['diff.txt', 'equal.txt'] };

    rmSync(join(projectDir, 'equal.txt'));
    symlinkSync('target-same.txt', join(projectDir, 'equal.txt'));
    rmSync(join(projectDir, 'diff.txt'));
    symlinkSync('target-diff.txt', join(projectDir, 'diff.txt'));

    const universe = await resolveRunUniverse({
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual(['diff.txt', 'equal.txt']);
    expect([...runUserFiles(universe)]).toEqual([]);
    expect(universe.fullDiff).toContain(
      'diff --git a/equal.txt b/equal.txt\ndeleted file mode 100644',
    );
    expect(universe.fullDiff).toContain('diff --git a/equal.txt b/equal.txt\nnew file mode 120000');
    expect(universe.fullDiff).toContain('+target-same.txt');
    expect(universe.fullDiff).toContain('+target-diff.txt');

    const packetFiles = await resolveChangedFiles({
      toolFileStart: ref,
      workspaceDir: projectDir,
      drift: null,
      missing: [],
      baseline,
      runBase,
    });
    expect(packetFiles).toEqual(['diff.txt', 'equal.txt']);
  });

  it('diffs pre-run symlinks for file replacement, retargeting, deletion, and skips untouched links', async () => {
    const { projectDir, runStartHead } = makeProject({
      'target-a.txt': 'same\n',
      'target-b.txt': 'same\n',
    });
    symlinkSync('target-a.txt', join(projectDir, 'kept.link'));
    symlinkSync('target-a.txt', join(projectDir, 'to-file.link'));
    symlinkSync('target-a.txt', join(projectDir, 'retarget.link'));
    symlinkSync('target-a.txt', join(projectDir, 'dangling.link'));
    symlinkSync('target-a.txt', join(projectDir, 'deleted.link'));

    const ref = { projectDir, sessionId: 'prerun-symlinks' };
    await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const runBase = { ...ref, snapshotId: base.manifest.id, head: runStartHead };
    const baseline = {
      head: runStartHead,
      runStartChangedFiles: [
        'dangling.link',
        'deleted.link',
        'kept.link',
        'retarget.link',
        'to-file.link',
      ],
    };

    rmSync(join(projectDir, 'to-file.link'));
    writeFileSync(join(projectDir, 'to-file.link'), 'same\n');
    chmodSync(join(projectDir, 'to-file.link'), 0o644);
    rmSync(join(projectDir, 'retarget.link'));
    symlinkSync('target-b.txt', join(projectDir, 'retarget.link'));
    rmSync(join(projectDir, 'dangling.link'));
    symlinkSync('missing.txt', join(projectDir, 'dangling.link'));
    rmSync(join(projectDir, 'deleted.link'));

    const universe = await resolveRunUniverse({
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual([
      'dangling.link',
      'deleted.link',
      'retarget.link',
      'to-file.link',
    ]);
    expect([...runUserFiles(universe)]).toEqual(['kept.link']);
    expect(universe.fullDiff).not.toContain('kept.link');
    expect(universe.fullDiff).toContain(
      'diff --git a/to-file.link b/to-file.link\ndeleted file mode 120000',
    );
    expect(universe.fullDiff).toContain(
      'diff --git a/to-file.link b/to-file.link\nnew file mode 100644',
    );
    expect(universe.fullDiff).toContain('-target-a.txt');
    expect(universe.fullDiff).toContain('+target-b.txt');
    expect(universe.fullDiff).toContain('+missing.txt');
    expect(universe.fullDiff).toContain(
      'diff --git a/deleted.link b/deleted.link\ndeleted file mode 120000',
    );

    const missing: string[] = [];
    const packetFiles = await resolveChangedFiles({
      toolFileStart: ref,
      workspaceDir: projectDir,
      drift: null,
      missing,
      baseline,
      runBase,
    });
    expect(missing).toEqual([]);
    expect(packetFiles).toEqual(['dangling.link', 'deleted.link', 'retarget.link', 'to-file.link']);
  });

  it('sees executable-bit changes on pre-run regular files and ignores non-executable mode differences', async () => {
    const { projectDir, runStartHead } = makeProject({
      'to-exec.sh': '#!/bin/sh\necho v1\n',
      'to-plain.sh': '#!/bin/sh\necho v1\n',
      'umask.txt': 'v1\n',
    });
    writeFileSync(join(projectDir, 'to-exec.sh'), '#!/bin/sh\necho v2\n');
    chmodSync(join(projectDir, 'to-exec.sh'), 0o644);
    writeFileSync(join(projectDir, 'to-plain.sh'), '#!/bin/sh\necho v2\n');
    chmodSync(join(projectDir, 'to-plain.sh'), 0o755);
    writeFileSync(join(projectDir, 'umask.txt'), 'v2\n');
    chmodSync(join(projectDir, 'umask.txt'), 0o644);

    const ref = { projectDir, sessionId: 'prerun-exec-mode' };
    await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
    const runBase = { ...ref, snapshotId: base.manifest.id, head: runStartHead };
    const baseline = {
      head: runStartHead,
      runStartChangedFiles: ['to-exec.sh', 'to-plain.sh', 'umask.txt'],
    };

    chmodSync(join(projectDir, 'to-exec.sh'), 0o755);
    chmodSync(join(projectDir, 'to-plain.sh'), 0o644);
    chmodSync(join(projectDir, 'umask.txt'), 0o600);

    const universe = await resolveRunUniverse({
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual(['to-exec.sh', 'to-plain.sh']);
    expect(universe.fullDiff).toContain(
      'diff --git a/to-exec.sh b/to-exec.sh\nold mode 100644\nnew mode 100755',
    );
    expect(universe.fullDiff).toContain(
      'diff --git a/to-plain.sh b/to-plain.sh\nold mode 100755\nnew mode 100644',
    );
    expect(universe.fullDiff).not.toContain('@@');
    expect(universe.fullDiff).not.toContain('umask.txt');
  });

  it.each([
    {
      edit: 'adjacent edits',
      final: 'node_modules/\nbuild/\n.splitbrief/\ncoverage/\n',
      hunk: '@@ -2 +2 @@\n-dist/\n+build/\n@@ -3,0 +4 @@\n+coverage/',
    },
    {
      edit: 'return to HEAD',
      final: 'node_modules/\ndist/\n',
      hunk: '@@ -3 +2,0 @@\n-.splitbrief/',
    },
    {
      edit: 'mode only',
      final: 'node_modules/\ndist/\n.splitbrief/\n',
      hunk: 'old mode 100644\nnew mode 100755',
    },
    {
      edit: 'remove a pre-run rule',
      final: 'node_modules/\ndist/\n.splitbrief/\n',
      hunk: '@@ -3 +2,0 @@\n-local/',
    },
  ])('reviews the exact task patch after setup for $edit', async ({ edit, final, hunk }) => {
    const committed = 'node_modules/\ndist/\n';
    const { projectDir } = makeProject({ '.gitignore': committed });
    const path = join(projectDir, '.gitignore');
    if (edit === 'remove a pre-run rule') writeFileSync(path, committed + 'local/\n');
    const { input } = await captureReviewBase(projectDir);
    await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
    await ensureSeedGitignore(input.toolFileStart, projectDir);
    writeFileSync(path, final);
    if (edit === 'mode only') chmodSync(path, 0o755);
    const review = await expectReviewFiles(input, ['.gitignore']);
    expect(review.setupFiles).toEqual([]);
    const patch = review.fullDiff
      .split('\n')
      .filter((line) => /^(?:@@|[+-](?![+-])|(?:old|new) mode)/.test(line));
    expect(patch.join('\n')).toBe(hunk);
  });

  it('attributes identical ignore rules to the recorded writer', async () => {
    const committed = 'dist/\n';
    const final = committed + '.splitbrief/\n';
    for (const writer of ['setup', 'task']) {
      const { projectDir } = makeProject({ '.gitignore': committed });
      const path = join(projectDir, '.gitignore');
      if (writer === 'task') writeFileSync(join(projectDir, '.git/info/exclude'), '.splitbrief/\n');
      const { input } = await captureReviewBase(projectDir);
      await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
      await ensureSeedGitignore(input.toolFileStart, projectDir);
      if (writer === 'task') {
        expect(readFileSync(path, 'utf8')).toBe(committed);
        writeFileSync(path, final);
      }
      expect(readFileSync(path, 'utf8')).toBe(final);
      const review = await resolveRunUniverse(input);
      const paths = writer === 'task' ? ['.gitignore'] : [];
      expect(review.setupFiles).toEqual(writer === 'setup' ? ['.gitignore'] : []);
      expect(review.changedFiles).toEqual(paths);
      expect(await resolveChangedFiles({ ...input, drift: null, missing: [] })).toEqual(paths);
      if (writer === 'task') expect(review.fullDiff).toContain('\n+.splitbrief/\n');
      else expect(review.fullDiff).toBe('');
    }
  });

  describe.each(['.trees/', '.splitbrief/'])('pre-run ignore rule %s', (rule) => {
    it.each(['capture', 'reopen'])('protects the untouched file on %s', async (step) => {
      const { projectDir } = makeProject({ '.gitignore': 'dist/\n' });
      writeFileSync(join(projectDir, '.gitignore'), `dist/\n${rule}\n`);
      const { input } = await captureReviewBase(projectDir);
      await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
      await ensureSeedGitignore(input.toolFileStart, projectDir);
      const captured = serializeChangedFilesBaseline(
        await captureChangedFilesBaseline(projectDir, undefined, undefined, input.toolFileStart),
      );
      writeFileSync(join(projectDir, 'coverage-guide.md'), 'Run the coverage check.\n');
      const baseline = step === 'capture' ? captured : { ...captured, runStartChangedFiles: [] };
      if (step === 'capture') expect(captured.runStartChangedFiles).toEqual(['.gitignore']);
      const review = await expectReviewFiles({ ...input, baseline }, ['coverage-guide.md']);
      expect([...runUserFiles(review)]).toEqual(['.gitignore']);
      expect(review.setupFiles).toEqual([]);
    });
  });

  it('distinguishes a task wildcard from identical bytes written by setup', async () => {
    const saved = 'dist/\n!.splitbrief/example.yaml\n';
    const final = 'dist/\n.splitbrief/*\n!.splitbrief/example.yaml\n';
    for (const writer of ['task', 'setup', 'no seed']) {
      const { projectDir } = makeProject({ '.gitignore': 'dist/\n' });
      const path = join(projectDir, '.gitignore');
      writeFileSync(path, saved);
      const { input } = await captureReviewBase(projectDir);
      if (writer !== 'no seed') {
        if (writer === 'task') {
          mkdirSync(join(projectDir, '.git/info'), { recursive: true });
          writeFileSync(join(projectDir, '.git/info/exclude'), '.splitbrief/\n');
        }
        await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
        await ensureSeedGitignore(input.toolFileStart, projectDir);
      }
      if (writer !== 'setup') {
        expect(readFileSync(path, 'utf8')).toBe(saved);
        writeFileSync(path, final);
      }
      expect(readFileSync(path, 'utf8')).toBe(final);
      const review = await resolveRunUniverse(input);
      const paths = writer === 'setup' ? [] : ['.gitignore'];
      expect(review.changedFiles).toEqual(paths);
      expect([...runUserFiles(review)]).toEqual(writer === 'setup' ? ['.gitignore'] : []);
      expect(await resolveChangedFiles({ ...input, drift: null, missing: [] })).toEqual(paths);
      if (writer === 'setup') expect(review.fullDiff).toBe('');
      else expect(review.fullDiff).toContain('\n+.splitbrief/*\n');
    }
  });

  it('counts only the task edits around the setup rule', async () => {
    const { projectDir } = makeProject({ '.gitignore': 'one/\n' });
    const path = join(projectDir, '.gitignore');
    writeFileSync(path, 'one/\ntwo/\n');
    const { input } = await captureReviewBase(projectDir);
    await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
    await ensureSeedGitignore(input.toolFileStart, projectDir);
    expect(readFileSync(path, 'utf8')).toBe('one/\ntwo/\n.splitbrief/\n');
    writeFileSync(path, 'one/\nbuild/\n.splitbrief/\ncoverage/\n');
    const review = await expectReviewFiles(input, ['.gitignore']);
    expect(review.fullDiff).toContain('-two/\n');
    expect(review.fullDiff).toContain('+build/\n');
    expect(review.fullDiff).toContain('+coverage/\n');
    expect(summarizeDiff(review.fullDiff)).toEqual({ files: 1, linesAdded: 2, linesRemoved: 1 });
  });

  it.each(['local-build/\n!.splitbrief/config.yaml\n', 'local-build/'])(
    'counts zero text lines for worktree setup and chmod with %j',
    async (saved) => {
      const { projectDir } = makeProject({ '.gitignore': 'dist/\n' });
      const path = join(projectDir, '.gitignore');
      writeFileSync(path, saved);
      chmodSync(path, 0o644);
      const { input } = await captureReviewBase(projectDir);
      await reserveWorkspaceSeed(input.toolFileStart, 'worktree');
      await ensureSeedGitignore(input.toolFileStart, projectDir);
      const untouched = await resolveRunUniverse(input);
      expect(untouched.changedFiles).toEqual([]);
      expect([...runUserFiles(untouched)]).toEqual(['.gitignore']);
      expect(untouched.fullDiff).toBe('');
      expect(summarizeDiff(untouched.fullDiff)).toEqual({
        files: 0,
        linesAdded: 0,
        linesRemoved: 0,
      });

      chmodSync(path, 0o755);
      const changed = await expectReviewFiles(input, ['.gitignore']);
      expect(changed.fullDiff).toContain('old mode 100644\nnew mode 100755');
      expect(changed.fullDiff).not.toContain('@@');
      expect(summarizeDiff(changed.fullDiff)).toEqual({ files: 1, linesAdded: 0, linesRemoved: 0 });
    },
  );

  it('normalizes setup .gitignore lines on a mode-only run edit and agrees with the saved patch', async () => {
    const { projectDir, runStartHead } = makeProject({ '.gitignore': 'node_modules/\n' });
    const preRunText = 'node_modules/\ndist/\n';
    writeFileSync(join(projectDir, '.gitignore'), preRunText);
    chmodSync(join(projectDir, '.gitignore'), 0o644);

    const ref = { projectDir, sessionId: 'prerun-gitignore-mode' };
    await reserveWorkspaceSeed(ref, 'worktree');
    await ensureSeedGitignore(ref, projectDir);
    const gitignoreSeed = { bytes: Buffer.from(preRunText), mode: 0o644 };
    await createSnapshot({
      ...ref,
      phase: 'manual',
      name: 'run-baseline',
      gitignore: gitignoreSeed,
    });
    const base = await createSnapshot({
      ...ref,
      phase: 'manual',
      name: 'workspace-base',
      gitignore: gitignoreSeed,
    });
    const runBase = { ...ref, snapshotId: base.manifest.id, head: runStartHead };
    const baseline = { head: runStartHead, runStartChangedFiles: ['.gitignore'] };

    chmodSync(join(projectDir, '.gitignore'), 0o755);

    const universe = await resolveRunUniverse({
      toolFileStart: ref,
      workspaceDir: projectDir,
      baseline,
      runBase,
    });

    expect(universe.changedFiles).toEqual(['.gitignore']);
    expect(universe.fullDiff).toContain(
      'diff --git a/.gitignore b/.gitignore\nold mode 100644\nnew mode 100755',
    );
    expect(universe.fullDiff).not.toContain('@@');
    expect(universe.fullDiff).not.toContain('.splitbrief/');

    const patchPath = await writeRunPatch(ref, {
      kind: 'worktree',
      path: projectDir,
      base: { snapshotId: base.manifest.id, head: runStartHead },
    });
    if (patchPath === null) throw new Error('expected saved run patch');
    const savedPatch = readFileSync(patchPath, 'utf8');
    expect(savedPatch).toContain('old mode 100644\nnew mode 100755');
    expect(savedPatch).not.toContain('@@');
    expect(savedPatch).not.toContain('.splitbrief/');
  });
});

function writeReview(projectDir: string, sessionId: string, body: string): void {
  const dir = sessionDir(projectDir, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, REVIEW_FILE),
    `---
generated_by: splitbrief v0.0.0
---

${body}`,
  );
}

describe('buildFinalReview', () => {
  it.each(['pass', 'unverified'] as const)(
    'counts effective criterion and finding verification: %s',
    async (status) => {
      const ref = setupProject(dirs);
      writeReview(ref.projectDir, ref.sessionId, '### Verdict\nfail');
      writeSpecFile(
        ref,
        'review.json',
        JSON.stringify({
          cycle: 0,
          at: '2026-01-01T00:00:00Z',
          outcome: 'fail',
          verdict: {
            tasks: [],
            criteria: [{ id: 'C1', status: 'unverified', evidence: 'Recorded check' }],
            findings: [
              {
                id: 'F1',
                kind: 'unverified',
                severity: 'blocking',
                taskId: null,
                file: null,
                line: null,
                text: 'Proof needed',
                acceptance: null,
                checkIds: ['K1'],
                criterionId: null,
              },
            ],
          },
          verification: [
            { id: 'criterion:C1', status: 'pass', output: 'Recorded check' },
            { id: 'finding:F1', status, output: 'Recorded check' },
          ],
        }),
      );
      const section = await buildFinalReview({
        ...ref,
        requestedStatus: 'written',
        ledger: null,
        missing: [],
      });
      expect(section.criteriaPassed).toBe(1);
      expect(section.criteriaFailed).toBe(0);
      expect(section.verdict).toBe(status === 'pass' ? 'pass_with_notes' : 'fail');
      expect(section.findingCounts).toEqual({
        critical: status === 'pass' ? 0 : 1,
        warning: status === 'pass' ? 1 : 0,
        note: 0,
      });
    },
  );

  it('reports corrupt typed review data instead of using old Markdown', async () => {
    const ref = setupProject(dirs);
    writeReview(ref.projectDir, ref.sessionId, '### Verdict\npass');
    writeSpecFile(ref, 'review.json', '{}');
    await expect(
      buildFinalReview({ ...ref, requestedStatus: 'written', ledger: null, missing: [] }),
    ).rejects.toThrow('Invalid typed review');
  });

  it('reads no verdict from a run that saved only review.md, but keeps its excerpt', async () => {
    const { projectDir } = makeProject();
    const sessionId = 'review-markdown-only-session';
    writeReview(
      projectDir,
      sessionId,
      `### Verdict
fail

### Findings
- **Critical**: Unauthenticated requests return 500 instead of 401
`,
    );

    const missing: string[] = [];
    const section = await buildFinalReview({
      projectDir,
      sessionId,
      requestedStatus: 'written',
      ledger: null,
      missing,
    });

    expect(section.verdict).toBeNull();
    expect(section.findingCounts).toEqual({ critical: 0, warning: 0, note: 0 });
    expect(section.excerpt).toContain('Unauthenticated requests return 500');
    expect(section.statusText).toBe('Reviewer final review written to review.md.');
    expect(missing).not.toContain(REVIEW_FILE);
  });

  it('reads the typed review record when review.json exists, never the markdown beside it', async () => {
    const { projectDir } = makeProject();
    const sessionId = 'review-json-session';
    writeReview(
      projectDir,
      sessionId,
      `### Verdict
pass

### Findings
- **Warning**: the markdown is stale
`,
    );
    writeFileSync(
      join(sessionDir(projectDir, sessionId), REVIEW_JSON_FILE),
      JSON.stringify({
        cycle: 1,
        verdict: {
          tasks: [{ id: 'T001', plan: 'met', note: '' }],
          criteria: [
            { id: 'C1', status: 'pass', evidence: 'the recorded run shows it' },
            { id: 'C2', status: 'unverified', evidence: '' },
          ],
          findings: [
            {
              id: 'F1',
              kind: 'defect',
              severity: 'blocking',
              taskId: 'T001',
              file: null,
              line: null,
              text: 'drops the error',
              acceptance: null,
              checkIds: null,
              criterionId: null,
            },
          ],
        },
        outcome: 'fail',
        verification: [
          {
            id: 'criterion:C2',
            status: 'unverified',
            output: 'K2: not-runnable — render checks are not runnable',
          },
        ],
        at: '2026-01-01T00:00:00.000Z',
      }),
    );

    const section = await buildFinalReview({
      projectDir,
      sessionId,
      requestedStatus: 'written',
      ledger: null,
      missing: [],
    });

    expect(section.verdict).toBe('fail');
    expect(section.criteriaPassed).toBe(1);
    expect(section.criteriaFailed).toBe(1);
    expect(section.findingCounts).toEqual({ critical: 1, warning: 0, note: 0 });
  });

  it('yields the defaults when the review file is absent', async () => {
    const { projectDir } = makeProject();
    const missing: string[] = [];
    const section = await buildFinalReview({
      projectDir,
      sessionId: 'review-absent-session',
      requestedStatus: 'written',
      ledger: null,
      missing,
    });

    expect(section.verdict).toBeNull();
    expect(section.findingCounts).toEqual({ critical: 0, warning: 0, note: 0 });
    expect(section.criteriaPassed).toBe(0);
    expect(section.criteriaFailed).toBe(0);
    expect(section.excerpt).toBeNull();
    expect(missing).toContain(REVIEW_FILE);
  });

  it('names the reviewer when the final review failed', async () => {
    const { projectDir } = makeProject();
    const section = await buildFinalReview({
      projectDir,
      sessionId: 'review-failed-session',
      requestedStatus: 'failed',
      ledger: null,
      missing: [],
    });

    expect(section.status).toBe('failed');
    expect(section.statusText).toBe('Reviewer final review failed; review.md may be absent.');
  });
});

function packetWithFinalReview(finalReview: ReviewPacket['finalReview']): ReviewPacket {
  return makeReviewPacket({ finalReview });
}

describe('renderReviewPacketMarkdown final review block', () => {
  it('renders a verdict line with the finding counts', () => {
    const rendered = renderReviewPacketMarkdown(
      packetWithFinalReview({
        path: 'review.md',
        status: 'written',
        evidenceStatus: null,
        statusText: 'Reviewer final review written to review.md.',
        excerpt: null,
        verdict: 'fail',
        criteriaPassed: 2,
        criteriaFailed: 1,
        findingCounts: { critical: 1, warning: 0, note: 0 },
      }),
      NULL_CACHE,
    );

    expect(rendered).toContain('- Verdict: fail');
    expect(rendered).toContain('- Criteria: 2 passed, 1 failed');
    expect(rendered).toContain('- Findings: 1 blocking, 0 notes');
  });

  it('renders a null verdict as unknown, never as pass', () => {
    const rendered = renderReviewPacketMarkdown(
      packetWithFinalReview({
        path: 'review.md',
        status: 'missing',
        evidenceStatus: null,
        statusText: 'review.md was not available.',
        excerpt: null,
        verdict: null,
        criteriaPassed: 0,
        criteriaFailed: 0,
        findingCounts: { critical: 0, warning: 0, note: 0 },
      }),
      NULL_CACHE,
    );

    expect(rendered).toContain('- Verdict: unknown');
    expect(rendered).not.toContain('- Verdict: pass');
  });
});
