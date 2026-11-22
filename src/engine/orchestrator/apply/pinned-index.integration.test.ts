import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createSnapshot } from '../../snapshots/create.js';
import { captureReviewedCandidate } from './states.js';

it('review F1: a checkout branch switch preserves the edit to a file tracked by the pinned commit', async () => {
  await withTempDir('pinned-index', async (root) => {
    const projectDir = join(root, 'checkout');
    const path = join(root, 'workspace');
    mkdirSync(path);
    const rules = { '.gitignore': '*.log\n' };
    createTestGitRepo(projectDir, rules);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' }).trim();
    const other = git('rev-parse', 'HEAD');
    createTestGitRepo(projectDir, { ...rules, 'sample.log': 'original\n' });
    const head = git('rev-parse', 'HEAD');
    const ref = { projectDir, sessionId: 'pinned-index' };
    const { manifest } = await createSnapshot({ ...ref, phase: 'manual' });
    writeFileSync(join(path, '.gitignore'), rules['.gitignore']);
    writeFileSync(join(path, 'init.txt'), 'init');
    writeFileSync(join(path, 'sample.log'), 'edited\n');
    const workspace = {
      kind: 'staged-copy' as const,
      path,
      base: { snapshotId: manifest.id, head },
    };
    const before = await captureReviewedCandidate({ ...ref, workspace });
    expect(before['sample.log']).toMatch(/^file:/);
    git('switch', '--quiet', '--detach', other);
    expect(await captureReviewedCandidate({ ...ref, workspace })).toEqual(before);
  });
});

it('keeps tracked paths in ignored directories after the checkout switches branches', async () => {
  await withTempDir('pinned-directory', async (root) => {
    const projectDir = join(root, 'checkout');
    const path = join(root, 'workspace');
    mkdirSync(join(path, 'cache'), { recursive: true });
    const rules = { '.gitignore': 'cache/\n*.log\n' };
    createTestGitRepo(projectDir, { ...rules, 'generated.log': 'other branch\n' });
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' }).trim();
    const other = git('rev-parse', 'HEAD');
    createTestGitRepo(projectDir, {
      ...rules,
      'cache/unchanged.txt': 'original\n',
      'cache/edited.txt': 'original\n',
      'cache/deleted.txt': 'original\n',
    });
    const head = git('rev-parse', 'HEAD');
    const ref = { projectDir, sessionId: 'pinned-directory' };
    const { manifest } = await createSnapshot({ ...ref, phase: 'manual' });
    for (const [file, contents] of Object.entries({
      ...rules,
      'init.txt': 'init',
      'cache/unchanged.txt': 'original\n',
      'cache/edited.txt': 'edited\n',
      'cache/generated.txt': 'generated\n',
      'generated.log': 'generated\n',
    })) {
      writeFileSync(join(path, file), contents);
    }
    git('switch', '--quiet', '--detach', other);

    const candidate = await captureReviewedCandidate({
      ...ref,
      workspace: { kind: 'staged-copy', path, base: { snapshotId: manifest.id, head } },
    });

    expect(candidate).toEqual({
      'cache/deleted.txt': 'absent',
      'cache/edited.txt': expect.stringMatching(/^file:/),
    });
  });
});
