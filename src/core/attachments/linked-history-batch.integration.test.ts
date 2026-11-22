import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../composer/document.js';
import { sha256Hex } from '../../utils/sha256.js';
import {
  pruneClipboardImages,
  recordClipboardImage,
  registerClipboardProject,
} from './clipboard-retention.js';

const sync = vi.hoisted<{ afterRemove?: (path: string) => void }>(() => ({}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    unlinkSync(path: import('node:fs').PathLike) {
      fs.unlinkSync(path);
      if (typeof path === 'string') sync.afterRemove?.(path);
    },
  };
});

it('review F4: cleanup preserves an image added to history between deletions', async () => {
  await withTempDir('linked-history-batch', async (dir) => {
    const home = realpathSync(dir);
    const project = join(home, 'project');
    const clipboard = join(home, '.splitbrief', 'clipboard');
    const target = join(home, 'saved-history');
    const link = join(home, '.splitbrief', 'history');
    mkdirSync(project);
    mkdirSync(clipboard, { recursive: true });
    symlinkSync(target, link);
    writeFileSync(target, JSON.stringify({ version: 1, entries: [] }));
    vi.stubEnv('SPLITBRIEF_CLIPBOARD_HOME', home);
    try {
      await registerClipboardProject(project);
      const images = ['first', 'second'].map((data) => {
        const path = join(clipboard, sha256Hex(data) + '.png');
        writeFileSync(path, data);
        recordClipboardImage(home, basename(path), statSync(path, { bigint: true }));
        return path;
      });
      let referenced: string | undefined;
      sync.afterRemove = (path) => {
        if (!images.includes(path)) return;
        delete sync.afterRemove;
        referenced = images.find((image) => image !== path);
        expect(referenced && existsSync(referenced)).toBe(true);
        writeFileSync(
          target + '.new',
          JSON.stringify({
            version: 1,
            entries: [createDraftDocument('@' + referenced)],
          }),
        );
        renameSync(target + '.new', target);
      };

      await pruneClipboardImages(() => true);

      expect(referenced).toBeDefined();
      expect(readFileSync(link, 'utf8')).toContain(referenced);
      expect(referenced && existsSync(referenced), 'image in the synced prompt').toBe(true);
    } finally {
      delete sync.afterRemove;
      vi.unstubAllEnvs();
    }
  });
});
