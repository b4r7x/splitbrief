import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { listWorkspaceEntries } from './files.js';

it.each([
  {
    name: 'F1: keeps a file allowed inside a workspace-only directory',
    symlink: false,
    rules: 'cache/*\n!cache/local/\ncache/local/*\n!cache/local/keep.ts\n',
  },
  {
    name: 'F2: honors a directory exception when the checkout entry is an ignored symlink',
    symlink: true,
    rules: 'cache/local\n!cache/local/\n*.log\n',
  },
  {
    name: 'F3: excludes an ignored file beneath a replaced checkout symlink',
    symlink: true,
    rules: 'cache/*\n!cache/local\n*.log\n',
  },
])('review $name', async ({ symlink, rules }) => {
  await withTempDir('workspace-directory-rules', async (root) => {
    const checkout = join(root, 'checkout');
    const workspace = join(root, 'workspace');
    mkdirSync(join(checkout, 'cache'), { recursive: true });
    mkdirSync(join(workspace, 'cache/local'), { recursive: true });
    await simpleGit(checkout).init();
    if (symlink) symlinkSync('..', join(checkout, 'cache/local'));
    for (const dir of [checkout, workspace]) writeFileSync(join(dir, '.gitignore'), rules);
    writeFileSync(join(workspace, 'cache/local/keep.ts'), 'export {};\n');
    writeFileSync(join(workspace, 'cache/local/debug.log'), 'debug\n');

    const entries = await listWorkspaceEntries(workspace, { ignoreProjectDir: checkout });
    const git = simpleGit(workspace);
    await git.init();
    const visible = await git.raw(['ls-files', '--others', '--exclude-standard', '--', 'cache']);
    expect(visible.trimEnd()).toBe('cache/local/keep.ts');
    expect(entries.filter((path) => path.startsWith('cache/'))).toEqual(['cache/local/keep.ts']);
  });
});
