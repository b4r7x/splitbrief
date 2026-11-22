import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { readApplyEntry } from './entry-read.js';

it('review F2: classifies a child of a circular symlink as a conflict', async () => {
  await withTempDir('undo-symlink-parent', async (dir) => {
    symlinkSync('src', join(dir, 'src'));
    await expect(readApplyEntry(dir, 'src/greet.ts')).resolves.toBeNull();
  });
});
