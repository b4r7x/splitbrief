import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import {
  pruneClipboardImages,
  registerClipboardProject,
} from '../../../../core/attachments/clipboard-retention.js';

it('removes the Command Code review screenshot copy after the owner is killed', async () => {
  const home = useTrustHome('interrupted-render-home');
  try {
    await withTempDir('interrupted-render-project', async (dir) => {
      const checkout = join(realpathSync(dir), 'checkout');
      const workspace = join(realpathSync(dir), 'workspace');
      mkdirSync(checkout);
      mkdirSync(workspace);
      const source = join(checkout, 'render.png');
      writeFileSync(source, TUI_SHOTS_PNG);
      const owner = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
          import { readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
          import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
          import { storeCallImage } from './src/core/attachments/clipboard-image.ts';
          import { resolveAttachment } from './src/core/attachments/resolve.ts';
          import { withCommandCodeImages } from './src/engine/runners/cli-tools/command-code/images.ts';
          const [checkout, cwd, path] = process.argv.slice(1);
          await registerClipboardProject(checkout);
          const image = resolveAttachment({ path, projectDir: checkout });
          if (!image.ok) throw Error(image.reason);
          const bytes = readFileSync(path);
          const control = await storeCallImage(image.attachment, bytes);
          const binary = realpathSync(process.execPath);
          const { dev, ino, size, mtimeMs } = statSync(binary);
          const executable = { path: binary, fingerprint: { dev, ino, size, mtimeMs } };
          const invocation = { executable, args: [], cwd, images: [image.attachment], environment: {}, signal: undefined };
          await withCommandCodeImages(invocation, async (call) => {
            const delivered = call.images[0].path;
            if (!readFileSync(delivered).equals(bytes)) throw Error('Reviewer received different bytes');
            writeSync(1, JSON.stringify({ control, delivered }));
            process.kill(process.pid, 'SIGKILL');
          });`,
          checkout,
          workspace,
          source,
        ],
        { encoding: 'utf8' },
      );
      expect(owner.signal, owner.stderr).toBe('SIGKILL');
      const { control, delivered } = JSON.parse(owner.stdout);
      await registerClipboardProject(checkout);
      await pruneClipboardImages(() => true);
      expect(existsSync(control), 'sweep must remove the registered call copy').toBe(false);
      expect(readFileSync(source)).toEqual(TUI_SHOTS_PNG);
      if (source !== delivered) expect(existsSync(delivered), delivered).toBe(false);
    });
  } finally {
    home.restore();
  }
});
