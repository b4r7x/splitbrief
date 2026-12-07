import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { trustedShimGate, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig, defaultContext } from '#testing/helpers/factories/config.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { LineageRecordSchema } from '../../core/schemas/workflow/lineage.js';
import { taskDiff } from '../orchestrator/consult/task-diff.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir } from '../../core/sessions/spec-files.js';
import { createProcessScope, runInProcessScope } from '../../lib/process/registry.js';
import { readHeadSha } from '../../lib/git/repository.js';
import { captureChangeDetectorBaseline, readCallChanges } from '../change-detection.js';
import {
  captureChangedFilesBaseline,
  changedFilesSinceBaseline,
} from '../orchestrator/changed-files-baseline.js';
import {
  capturePlanningMutationBaseline,
  findUnexpectedPlanningMutations,
} from '../orchestrator/planning/mutation-guard.js';
import { writeRunPatch } from '../orchestrator/apply/patch.js';
import { candidateOf, captureWorkspaceComparison } from '../orchestrator/apply/states.js';
import { getChangedFilesSinceSnapshot } from '../orchestrator/approval/file-snapshots/changed-since.js';
import { resolveRunUniverse } from '../orchestrator/evidence/review-packet/sections-io.js';
import { captureWorkspaceSnapshot } from '../orchestrator/isolation/entry-snapshot.js';
import { bindCheckoutSandbox } from '../runners/sandbox/env.js';
import { createSnapshot } from '../snapshots/create.js';
import { createCliImplementer } from './cli.js';

const taste = '.commandcode/taste/taste.md';
const seed = { 'README.md': '' };

it.each([
  { kind: 'worktree', action: 'permit *.md' },
  { kind: 'worktree', action: 'staged deletion at run start' },
  { kind: 'worktree', action: 'other seat writes empty file' },
  { kind: 'staged-copy', action: 'clear new profile' },
  { kind: 'staged-copy', action: 'replace base link' },
  { kind: 'worktree', action: 'remove' },
  { kind: 'staged-copy', action: 'remove' },
  { kind: 'worktree', action: 'stage' },
  { kind: 'worktree', action: 'named cleanup' },
  { kind: 'worktree', action: 'replace new empty file' },
  { kind: 'staged-copy', action: 'replace new empty file' },
] as const)(
  '$kind: $action changes only the intended project entries',
  async ({ kind, action }) => {
    const tmp = createTempDir('cmd-state');
    onTestFinished(() => cleanupTempDir(tmp));
    const projectDir = join(tmp, 'project');
    const dir = join(tmp, 'workspace');
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    onTestFinished(activateSafeCliShimPath(bin));
    createTestGitRepo(projectDir, seed);
    if (action === 'staged deletion at run start') {
      createTestGitRepo(dir, { ...seed, [taste]: 'old profile' });
      unlinkSync(join(dir, taste));
      copyFileSync(join(projectDir, '.git/index'), join(dir, '.git/index'));
    } else if (kind === 'worktree') createTestGitRepo(dir, seed);
    else mkdirSync(dir);
    if (action === 'replace base link') {
      for (const root of [dir, projectDir]) {
        mkdirSync(join(root, '.commandcode/taste'), { recursive: true });
        symlinkSync('../../README.md', join(root, taste));
      }
    }
    const ref = { projectDir, sessionId: 'taste' };
    ensureSessionDir(projectDir, ref.sessionId);
    const { manifest } = await createSnapshot({ ...ref, phase: 'manual', name: 'run-baseline' });
    const base = {
      snapshotId: manifest.id,
      head: await readHeadSha(kind === 'worktree' ? dir : projectDir),
    };
    // Give the staged copy the same base files as the checkout.
    if (kind === 'staged-copy') {
      for (const file of ['init.txt', ...Object.keys(seed)])
        copyFileSync(join(projectDir, file), join(dir, file));
    }
    const scope = createProcessScope();
    onTestFinished(bindCheckoutSandbox(scope, ref));
    await runInProcessScope(scope, async () => {
      const runSeat = (tool: 'command-code' | 'claude-code', targetFile = 'README.md') => {
        const seat = { kind: 'cli', tool } as const;
        const cliSeat = admittedCliSeat(trustedShimGate({ dir: bin, tool }));
        return createCliImplementer(seat, { cliSeat }).implement({
          task: makeTask({
            suggestedFiles: [targetFile],
            scope: { inBounds: action === 'permit *.md' ? ['*.md'] : ['README.md'] },
          }),
          projectDir: dir,
          config: makeConfig({ implementer: seat }),
          context: { ...defaultContext, dir },
          onOutput: () => {},
        });
      };
      writeFakeNodeCli(
        bin,
        'cmd',
        `
      const fs = require('node:fs');
      fs.mkdirSync('.commandcode/taste', { recursive: true });
      if (fs.existsSync(${JSON.stringify(taste)})) fs.unlinkSync(${JSON.stringify(taste)});
      fs.writeFileSync(${JSON.stringify(taste)}, '');
      console.log(JSON.stringify({ type: 'result', subtype: 'success', finalText: 'Done.' }));
    `,
      );
      if (action === 'replace new empty file') {
        mkdirSync(join(dir, '.commandcode/taste'), { recursive: true });
        writeFileSync(join(dir, taste), '');
      } else if (action === 'clear new profile') {
        mkdirSync(join(dir, '.commandcode/taste'), { recursive: true });
        writeFileSync(join(dir, taste), 'A new profile');
      } else if (action === 'stage' || action === 'remove' || action === 'named cleanup') {
        expect(await runSeat('command-code')).toMatchObject({ outcome: 'no-staged-change' });
      }
      const before = await captureChangeDetectorBaseline(dir);
      const baseline = await captureChangedFilesBaseline(dir);
      const plan = await capturePlanningMutationBaseline(dir);
      const task = await captureWorkspaceSnapshot(dir, ref);
      if (action === 'replace new empty file') {
        unlinkSync(join(dir, taste));
        expect(await runSeat('command-code')).toMatchObject({ outcome: 'no-staged-change' });
      } else if (action === 'clear new profile' || action === 'replace base link') {
        if (action === 'replace base link') unlinkSync(join(dir, taste));
        writeFileSync(join(dir, taste), '');
      } else if (action === 'other seat writes empty file') {
        writeFakeNodeCli(
          bin,
          'claude',
          `
          const fs = require('node:fs');
          fs.mkdirSync('.commandcode/taste', { recursive: true });
          fs.writeFileSync(${JSON.stringify(taste)}, '');
          console.log(JSON.stringify({ type: 'result', result: 'Done.' }));
        `,
        );
        expect
          .soft(await runSeat('claude-code', taste))
          .toMatchObject({ outcome: 'no-staged-change' });
      } else if (action === 'remove') {
        writeFakeNodeCli(
          bin,
          'claude',
          `
        require('node:fs').unlinkSync(${JSON.stringify(taste)});
        console.log(JSON.stringify({ type: 'result', result: 'Removed.' }));
      `,
        );
        expect.soft(await runSeat('claude-code')).toMatchObject({ outcome: 'no-staged-change' });
      } else if (action === 'named cleanup') {
        expect
          .soft(await runSeat('command-code', taste))
          .toMatchObject({ outcome: 'no-staged-change' });
      } else if (action === 'stage') {
        // Only the index changes. The empty blob already exists in the workspace repository.
        const staged = join(tmp, 'staged');
        createTestGitRepo(staged, { ...seed, [taste]: '' });
        copyFileSync(join(staged, '.git/index'), join(dir, '.git/index'));
      } else {
        expect.soft(await runSeat('command-code')).toMatchObject({ outcome: 'no-staged-change' });
      }
      const expected = action === 'stage' || action === 'replace base link' ? [taste] : [];
      const taskChanges = action === 'clear new profile' ? [taste] : expected;
      expect.soft((await readCallChanges(dir, before)).files).toEqual(taskChanges);
      expect.soft(await getChangedFilesSinceSnapshot(dir, task, ref)).toEqual(taskChanges);
      expect.soft(await changedFilesSinceBaseline(dir, baseline)).toEqual(taskChanges);
      expect
        .soft(await findUnexpectedPlanningMutations({ projectDir: dir, baseline: plan }))
        .toEqual(taskChanges);
      const universe = await resolveRunUniverse({
        toolFileStart: ref,
        workspaceDir: dir,
        baseline: {
          ...base,
          runStartChangedFiles: action === 'staged deletion at run start' ? [taste] : [],
        },
        runBase: { ...ref, ...base },
      });
      expect.soft(universe.changedFiles).toEqual(expected);
      expect.soft(universe.fullDiff.includes(taste)).toBe(expected.includes(taste));
      const comparison = await captureWorkspaceComparison({
        ...ref,
        ...base,
        workspaceDir: dir,
        workspaceEntryOptions: { toolFileStart: ref, ignoreProjectDir: projectDir },
      });
      expect.soft(Object.keys(candidateOf(comparison))).toEqual(expected);
      const patch = await writeRunPatch(ref, { kind, path: dir, base });
      if (expected.includes(taste)) expect(patch && readFileSync(patch, 'utf8')).toContain(taste);
      else expect(patch).toBeNull();
    });
  },
);

it.each(['worktree', 'staged-copy'])(
  'a reopened %s compares task and run snapshots against the saved base',
  async (kind) => {
    const tmp = createTempDir('reopen-taste');
    onTestFinished(() => cleanupTempDir(tmp));
    const projectDir = join(tmp, 'project');
    const dir = join(tmp, 'workspace');
    createTestGitRepo(projectDir, seed);
    if (kind === 'worktree') createTestGitRepo(dir, seed);
    else mkdirSync(dir);
    const ref = { projectDir, sessionId: 'reopen' };
    const snapshot = { ...ref, phase: 'manual', sourceDir: dir } as const;
    ensureSessionDir(projectDir, ref.sessionId);
    await createSnapshot(snapshot);
    const before = await captureWorkspaceSnapshot(dir, ref);
    mkdirSync(join(dir, '.commandcode/taste'), { recursive: true });
    writeFileSync(join(dir, taste), '');
    const after = await captureWorkspaceSnapshot(dir, ref);
    expect.soft(after.files).not.toContain(taste);
    expect.soft(await getChangedFilesSinceSnapshot(dir, before, ref)).toEqual([]);
    const checkpoint = await createSnapshot(snapshot);
    expect(checkpoint.manifest.fileHashes).not.toHaveProperty([taste]);

    writeFileSync(join(dir, taste), 'This brief starts with content.');
    const startSnapshot = await captureWorkspaceSnapshot(dir, ref);
    writeFileSync(join(dir, taste), '');
    const task = makeTask({ suggestedFiles: [taste] });
    const state = makeWorkflowState({
      lineages: { [task.id]: LineageRecordSchema.parse({ attempts: 1, startSnapshot }) },
    });
    const consult = await taskDiff(dir, state, task, ref);
    expect(consult?.diffs[0]?.diff).toContain('deleted file mode');
  },
);

it('checks the exact index entry when the index holds a child of the taste path', async () => {
  const tmp = createTempDir('taste-index-child');
  onTestFinished(() => cleanupTempDir(tmp));
  const projectDir = join(tmp, 'project');
  createTestGitRepo(projectDir, seed);
  const ref = { projectDir, sessionId: 'index-child' };
  ensureSessionDir(projectDir, ref.sessionId);
  await createSnapshot({ ...ref, phase: 'manual' });
  const indexed = join(tmp, 'indexed');
  createTestGitRepo(indexed, { ...seed, [taste + '/child']: '' });
  copyFileSync(join(indexed, '.git/index'), join(projectDir, '.git/index'));
  mkdirSync(join(projectDir, '.commandcode/taste'), { recursive: true });
  writeFileSync(join(projectDir, taste), '');
  const patch = await writeRunPatch(ref, {
    kind: 'worktree',
    path: projectDir,
    base: { snapshotId: 'baseline', head: await readHeadSha(projectDir) },
  });
  expect(patch).toBeNull();
});
