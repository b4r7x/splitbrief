import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { walkProjectEntries } from './files.js';

it.each([
  { finding: 'F1', entry: 'missing' },
  { finding: 'F2', entry: 'symlink' },
])(
  'review $finding: skips a wildcard-excluded directory when the checkout entry is $entry',
  async ({ entry }) => {
    await withTempDir('workspace-ignore', async (root) => {
      const checkout = join(root, 'checkout');
      const workspace = join(root, 'workspace');
      mkdirSync(join(checkout, 'cache'), { recursive: true });
      await simpleGit(checkout).init();
      const rules = 'cache/*\n!cache/keep.txt\n';
      writeFileSync(join(checkout, '.gitignore'), rules);
      if (entry === 'symlink') symlinkSync('../', join(checkout, 'cache/local'));
      mkdirSync(join(workspace, 'cache/local'), { recursive: true });
      writeFileSync(join(workspace, '.gitignore'), rules);
      writeFileSync(join(workspace, 'cache/local/report.txt'), 'ignored\n');
      writeFileSync(join(workspace, 'cache/debug.log'), 'ignored\n');
      writeFileSync(join(workspace, 'cache/keep.txt'), 'visible\n');

      const visible: string[] = [];
      for await (const item of walkProjectEntries(workspace, { ignoreProjectDir: checkout })) {
        visible.push(item.path);
      }
      expect(visible.sort()).toEqual(['.gitignore', 'cache', 'cache/keep.txt']);
    });
  },
);
