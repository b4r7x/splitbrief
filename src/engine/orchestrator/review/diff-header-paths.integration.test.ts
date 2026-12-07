import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { summarizeDiff } from '../../../lib/git/diff-sections.js';
import { createSnapshot } from '../../snapshots/create.js';
import { getChangedFilesSnapshot } from '../approval/file-snapshots/capture.js';
import { getChangedFilesSinceSnapshot } from '../approval/file-snapshots/changed-since.js';
import { captureTaskReviewChanges } from '../evidence/review-capture.js';
import { resolveRunReviewScope } from '../evidence/review-packet/run-scope.js';
import { resolveRunUniverse } from '../evidence/review-packet/sections-io.js';
import { buildApiReviewContext } from './api-context.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) cleanupTempDir(dir);
});

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function writeRel(root: string, rel: string, body: string | Buffer): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

describe('real git diff headers through review universe, scope and API review input', () => {
  it.each([true, false])(
    'delivers every special-name diff section to reviewer input with core.quotePath=%s',
    async (quotePath) => {
      const projectDir = createTempDir(`diff-headers-qp-${String(quotePath)}`);
      dirs.push(projectDir);
      createTestGitRepo(projectDir, {
        'package.json': '{"name":"root","v":1}\n',
        'project b/user-only.txt': 'user base\n',
        'project b/old.txt': 'line 1\nline 2\nline 3\nline 4\n',
      });
      git(projectDir, ['config', 'core.quotePath', String(quotePath)]);
      const head = git(projectDir, ['rev-parse', 'HEAD']);

      // Pre-run user edits: package.json collides with the old damaged suffix of project b/package.json,
      // and project b/user-only.txt must stay out of the run diff.
      writeRel(projectDir, 'package.json', '{"name":"root","v":2}\n');
      writeRel(projectDir, 'project b/user-only.txt', 'user edited before run\n');

      const ref = { projectDir, sessionId: `review-headers-${String(quotePath)}` };
      ensureSessionDir(projectDir, ref.sessionId);
      const { manifest } = await createSnapshot({ ...ref, phase: 'manual' });

      const subPkg = 'project b/package.json';
      const quotedUnicode = 'dir/café "quoted".txt';
      const unicodeWithB = 'café b/file.txt';
      const backslashOctal = 'dir/a\\101b.txt';
      const withTab = 'dir/has\ttab.txt';
      const withNewline = 'dir/has\nnewline.txt';
      const renamedDest = 'other b/new.txt';

      const task = makeTask({
        suggestedFiles: [subPkg],
        action: 'create',
        status: 'in_progress',
      });
      const since = await getChangedFilesSnapshot(projectDir);
      writeRel(projectDir, subPkg, '{"name":"sub","v":1}\n');
      await captureTaskReviewChanges({
        ref,
        workspaceDir: projectDir,
        task,
        since,
        files: await getChangedFilesSinceSnapshot(projectDir, since, ref),
      });

      // Simulate an Apply merge adding a second line to the promoted file.
      writeRel(projectDir, subPkg, '{"name":"sub","v":1}\n{"merged":true}\n');
      writeRel(projectDir, quotedUnicode, 'quoted unicode body\n');
      writeRel(projectDir, unicodeWithB, 'unicode b slash body\n');
      writeRel(projectDir, backslashOctal, 'backslash octal body\n');
      writeRel(projectDir, withTab, 'tab path body\n');
      writeRel(projectDir, withNewline, 'newline path body\n');
      mkdirSync(join(projectDir, 'other b'), { recursive: true });
      renameSync(join(projectDir, 'project b/old.txt'), join(projectDir, renamedDest));
      git(projectDir, ['add', 'project b/old.txt', renamedDest]);

      const baseline = {
        head,
        runStartChangedFiles: ['package.json', 'project b/user-only.txt'],
      };
      const universe = await resolveRunUniverse({
        workspaceDir: projectDir,
        baseline,
        runBase: { ...ref, snapshotId: manifest.id, head },
        toolFileStart: new Set<string>(),
      });

      const expectedRunFiles = [
        subPkg,
        quotedUnicode,
        unicodeWithB,
        backslashOctal,
        withTab,
        withNewline,
        renamedDest,
      ];
      for (const path of expectedRunFiles) {
        expect(universe.changedFiles).toContain(path);
      }
      expect(universe.fullDiff).toContain('{"merged":true}');
      expect(universe.fullDiff).toContain('quoted unicode body');
      expect(universe.fullDiff).toContain('unicode b slash body');
      expect(universe.fullDiff).toContain('backslash octal body');
      expect(universe.fullDiff).toContain('tab path body');
      expect(universe.fullDiff).toContain('newline path body');
      expect(universe.fullDiff).toContain('rename to other b/new.txt');
      expect(universe.fullDiff).not.toContain('user edited before run');
      expect(universe.fullDiff).not.toContain('"name":"root","v":2');
      expect(summarizeDiff(universe.fullDiff)).toEqual({
        files: 7,
        linesAdded: 7,
        linesRemoved: 0,
      });

      const scope = await resolveRunReviewScope({
        ref,
        workspaceDir: projectDir,
        tasks: [task],
        workspaceFiles: universe.changedFiles,
        workspaceDiff: universe.fullDiff,
        preRunFiles: universe.preRunFiles,
        setupFiles: universe.setupFiles,
        mergedPaths: [subPkg],
      });
      expect(scope.files.find((entry) => entry.path === subPkg)?.diff).toContain('{"merged":true}');
      expect(scope.workspaceContext.map((entry) => entry.path)).not.toContain(subPkg);
      expect(scope.workspaceContext.map((entry) => entry.path)).not.toContain('package.json');
      expect(scope.workspaceContext.map((entry) => entry.path)).toEqual(
        expect.arrayContaining([
          quotedUnicode,
          unicodeWithB,
          backslashOctal,
          withTab,
          withNewline,
          renamedDest,
        ]),
      );

      const apiPacket = buildApiReviewContext({
        feature: 'review special paths',
        pendingInputs: [],
        fixCycle: 1,
        writesFiles: 'direct',
        spec: 'All changed files reach review.',
        taskBriefs: 'T001 creates project b/package.json.',
        fullDiff: universe.fullDiff,
        changedFiles: universe.changedFiles,
        baseline,
        driftSection: 'Drift ok.',
        validation: { recorded: true, evidence: 'Checks passed.' },
        reviewScope: scope,
      });
      expect(apiPacket.kind).toBe('complete');
      if (apiPacket.kind !== 'complete') return;
      for (const path of expectedRunFiles) {
        expect(apiPacket.manifest).toContainEqual({ path, kind: 'required', state: 'included' });
      }
      expect(apiPacket.text).toContain('{"merged":true}');
      expect(apiPacket.text).toContain('quoted unicode body');
      expect(apiPacket.text).toContain('rename to other b/new.txt');
    },
  );

  it('attributes a binary change under project b/ to its real path instead of its suffix', async () => {
    const projectDir = createTempDir('diff-headers-binary');
    dirs.push(projectDir);
    createTestGitRepo(projectDir, { 'init.txt': 'init\n' });
    const head = git(projectDir, ['rev-parse', 'HEAD']);

    const binaryPath = 'project b/icon.png';
    writeRel(projectDir, binaryPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

    const universe = await resolveRunUniverse({
      workspaceDir: projectDir,
      baseline: { head, runStartChangedFiles: [] },
      runBase: undefined,
      toolFileStart: new Set<string>(),
    });
    const apiPacket = buildApiReviewContext({
      feature: 'add icon',
      pendingInputs: [],
      fixCycle: 1,
      writesFiles: 'direct',
      spec: 'Add icon.',
      taskBriefs: 'T001 adds icon.',
      fullDiff: universe.fullDiff,
      changedFiles: universe.changedFiles,
      baseline: { head, runStartChangedFiles: [] },
      driftSection: 'Drift ok.',
      validation: { recorded: true, evidence: 'Checks passed.' },
    });

    expect(apiPacket.kind).toBe('insufficient-context');
    if (apiPacket.kind !== 'insufficient-context') return;
    expect(apiPacket.cause).toBe('unsupported-required');
    expect(apiPacket.missingSections).toEqual([binaryPath]);
    expect(apiPacket.manifest).toContainEqual({
      path: binaryPath,
      kind: 'required',
      state: 'unsupported',
    });
  });

  it('keeps reconstructed dollar-token and tab paths intact through review universe, scope and API review input', async () => {
    const projectDir = createTempDir('diff-headers-reconstructed');
    dirs.push(projectDir);
    const doubleDollar = 'file$$.txt';
    const postMatchDollar = "file$'.txt";
    const tabFile = 'dir/has\ttab.txt';
    createTestGitRepo(projectDir, {
      [doubleDollar]: 'v1-double\n',
      [postMatchDollar]: 'v1-post\n',
      [tabFile]: 'v1-tab\n',
    });
    const head = git(projectDir, ['rev-parse', 'HEAD']);

    // Pre-run edits force resolveRunUniverse to reconstruct each diff via diffFileEntries.
    writeRel(projectDir, doubleDollar, 'v2-prerun-double\n');
    writeRel(projectDir, postMatchDollar, 'v2-prerun-post\n');
    writeRel(projectDir, tabFile, 'v2-prerun-tab\n');

    const ref = { projectDir, sessionId: 'review-headers-reconstructed' };
    ensureSessionDir(projectDir, ref.sessionId);
    const { manifest } = await createSnapshot({ ...ref, phase: 'manual' });

    const task = makeTask({
      suggestedFiles: [doubleDollar, postMatchDollar, tabFile],
      action: 'modify',
      status: 'in_progress',
    });
    const since = await getChangedFilesSnapshot(projectDir);
    writeRel(projectDir, doubleDollar, 'v3-run-double\n');
    writeRel(projectDir, postMatchDollar, 'v3-run-post\n');
    writeRel(projectDir, tabFile, 'v3-run-tab\n');
    await captureTaskReviewChanges({
      ref,
      workspaceDir: projectDir,
      task,
      since,
      files: await getChangedFilesSinceSnapshot(projectDir, since, ref),
    });

    const baseline = {
      head,
      runStartChangedFiles: [doubleDollar, postMatchDollar, tabFile],
    };
    const universe = await resolveRunUniverse({
      workspaceDir: projectDir,
      baseline,
      runBase: { ...ref, snapshotId: manifest.id, head },
      toolFileStart: new Set<string>(),
    });

    expect(universe.changedFiles).toEqual([tabFile, postMatchDollar, doubleDollar]);
    expect(universe.fullDiff).toContain('diff --git a/file$$.txt b/file$$.txt');
    expect(universe.fullDiff).toContain("diff --git a/file$'.txt b/file$'.txt");
    expect(universe.fullDiff).toContain('diff --git "a/dir/has\\ttab.txt" "b/dir/has\\ttab.txt"');
    expect(universe.fullDiff).not.toContain('diff --git a/file$.txt');
    expect(universe.fullDiff).not.toContain('diff --git "a/file$$.txt"');
    expect(universe.fullDiff).not.toContain('\\011');
    expect(summarizeDiff(universe.fullDiff)).toEqual({
      files: 3,
      linesAdded: 3,
      linesRemoved: 3,
    });

    const scope = await resolveRunReviewScope({
      ref,
      workspaceDir: projectDir,
      tasks: [task],
      workspaceFiles: universe.changedFiles,
      workspaceDiff: universe.fullDiff,
      preRunFiles: universe.preRunFiles,
      setupFiles: universe.setupFiles,
    });
    expect(scope.files.find((entry) => entry.path === doubleDollar)?.diff.split('\n')[0]).toBe(
      'diff --git a/file$$.txt b/file$$.txt',
    );
    expect(scope.files.find((entry) => entry.path === postMatchDollar)?.diff.split('\n')[0]).toBe(
      "diff --git a/file$'.txt b/file$'.txt",
    );
    expect(scope.files.find((entry) => entry.path === tabFile)?.diff.split('\n')[0]).toBe(
      'diff --git "a/dir/has\\ttab.txt" "b/dir/has\\ttab.txt"',
    );

    const apiPacket = buildApiReviewContext({
      feature: 'edit reconstructed special paths',
      pendingInputs: [],
      fixCycle: 1,
      writesFiles: 'direct',
      spec: 'All reconstructed special paths reach API review.',
      taskBriefs: 'T001 updates the three files.',
      fullDiff: universe.fullDiff,
      changedFiles: universe.changedFiles,
      baseline,
      driftSection: 'Drift ok.',
      validation: { recorded: true, evidence: 'Checks passed.' },
      reviewScope: scope,
    });
    expect(apiPacket.kind).toBe('complete');
    if (apiPacket.kind !== 'complete') return;
    for (const path of [doubleDollar, postMatchDollar, tabFile]) {
      expect(apiPacket.manifest).toContainEqual({ path, kind: 'required', state: 'included' });
    }
    expect(apiPacket.text).toContain('v3-run-double');
    expect(apiPacket.text).toContain('v3-run-post');
    expect(apiPacket.text).toContain('v3-run-tab');
  });
});
