import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { pruneClipboardImages, registerClipboardProject } from './clipboard-retention.js';

it('review F2: retention reclaims a private call image after its writer exits mid-call', async () => {
  const home = useTrustHome('private-call-image-owner');
  try {
    await withTempDir('private-call-image-project', async (dir) => {
      const project = realpathSync(dir);
      const paths = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
        import { readFileSync, writeSync } from 'node:fs';
        import { execFileSync } from 'node:child_process';
        import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
        import { withClipboardCallDirectory, storeCallImage } from './src/core/attachments/clipboard-image.ts';
        await registerClipboardProject(process.argv[1]);
        await withClipboardCallDirectory(async (directory) => {
          const bytes = Buffer.from('image');
          const image = { id: 'layout', kind: 'image', path: 'layout.png', mimeType: 'image/png', sizeBytes: bytes.length };
          const privatePath = await storeCallImage(image, bytes, directory);
          const flatPath = await storeCallImage(image, bytes);
          execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
            "import { registerClipboardProject, pruneClipboardImages } from './src/core/attachments/clipboard-retention.ts';" +
            "await registerClipboardProject(process.argv[1]); await pruneClipboardImages(() => true);", process.argv[1]]);
          for (const path of [privatePath, flatPath]) {
            if (!readFileSync(path).equals(bytes)) throw new Error('Active image changed: ' + path);
          }
          writeSync(1, JSON.stringify([flatPath, privatePath]));
          process.exit(0);
        });
      `,
          project,
        ],
        { encoding: 'utf8' },
      );
      await registerClipboardProject(project);
      await pruneClipboardImages(() => true);
      const [flatPath, privatePath] = JSON.parse(paths);
      expect(existsSync(flatPath), flatPath).toBe(false);
      expect(existsSync(privatePath), privatePath).toBe(false);
    });
  } finally {
    home.restore();
  }
});
