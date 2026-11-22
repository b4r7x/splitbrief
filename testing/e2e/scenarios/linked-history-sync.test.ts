import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { sha256Hex } from '../../../src/utils/sha256.js';
import type { PtyProcess } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';

const local = 'Check the printer status';
const synced = 'Restore the printer settings';
const earlier = 'List the printer models';
const wait = { timeout: 10_000 };

function envelope(...entries: string[]) {
  return JSON.stringify({ version: 1, entries: entries.map(createDraftDocument) });
}

async function withHome(run: (home: string, target: string) => Promise<void>) {
  await withTempDir('linked-history-sync', async (directory) => {
    const home = realpathSync(directory);
    const project = join(home, 'project');
    mkdirSync(join(project, '.git', 'objects'), { recursive: true });
    mkdirSync(join(project, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const runner = { kind: 'shell', command: '/usr/bin/true' } as const;
    writeConfig(
      project,
      makeConfig({
        planner: runner,
        implementer: { ...runner, model: 'fixture' },
        reviewer: 'none',
      }),
    );
    mkdirSync(join(home, '.splitbrief'));
    const target = join(home, 'saved-history');
    symlinkSync(target, join(home, '.splitbrief', 'history'));
    await run(home, target);
  });
}

async function quitFromHome(
  home: string,
  setup = '',
  drive?: (child: PtyProcess, output: () => string) => Promise<void>,
) {
  const preload = join(home, 'sync.mjs');
  writeFileSync(
    preload,
    "globalThis.fetch = async () => { throw new Error('Offline replay'); };\n" + setup,
  );
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: ['--import', preload, 'dist/cli.js', '--project', join(home, 'project')],
      spawnOptions: {
        name: 'xterm-256color',
        cols: 100,
        rows: 30,
        cwd: join(import.meta.dirname, '../../..'),
        env: {
          ...safeChildEnvironment(home),
          SPLITBRIEF_DEBUG: '1',
          XDG_STATE_HOME: join(home, 'state'),
        },
      },
    },
    async (child) => {
      let output = '';
      const data = child.onData((text) => {
        output += text;
      });
      const exited = Promise.withResolvers<{ exitCode: number }>();
      const exit = child.onExit(exited.resolve);
      try {
        await expect.poll(() => output, wait).toContain('Describe your feature');
        await drive?.(child, () => output);
        child.write('\x11');
        expect((await exited.promise).exitCode).toBe(0);
      } finally {
        await terminatePtyProcessGroup(child, exited.promise);
        exit.dispose();
        data.dispose();
      }
    },
  );
}

async function submit(child: PtyProcess, output: () => string) {
  child.write(local);
  await expect.poll(output, wait).toContain(local);
  child.write('\r');
  await expect.poll(output, wait).toMatch(/no commits|make the first commit/iu);
}

it('review F1: Home saves both the submitted prompt and the synced prompt', async () => {
  await withHome(async (home, target) => {
    writeFileSync(target, envelope(earlier));
    writeFileSync(target + '.new', envelope(synced, earlier));
    await quitFromHome(home, '', async (child, output) => {
      renameSync(target + '.new', target);
      await submit(child, output);
    });
    expect(readFileSync(target, 'utf8')).toContain(synced);
  });
});

it('review F2: quitting after the target returns saves the last submission', async () => {
  await withHome(async (home, target) => {
    writeFileSync(target, envelope(earlier));
    await quitFromHome(home, '', async (child, output) => {
      renameSync(target, target + '.away');
      await submit(child, output);
      const log = join(home, 'project', '.splitbrief', 'logs', 'debug.log');
      await expect
        .poll(() => existsSync(log) && readFileSync(log, 'utf8'), wait)
        .toContain('Could not save ~/.splitbrief/history');
      renameSync(target + '.away', target);
    });
    expect(readFileSync(target, 'utf8')).toContain(local);
  });
});

it('review F3: a sync update while Home saves a restored target remains on disk', async () => {
  await withHome(async (home, target) => {
    writeFileSync(target + '.new', envelope(synced, earlier));
    const setup = `
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const target = ${JSON.stringify(target)};
const write = fs.writeFileSync;
fs.writeFileSync = (...args) => {
  const result = write(...args);
  if (typeof args[0] === 'string' && basename(args[0]).startsWith('.saved-history.tmp.') && fs.existsSync(target + '.new')) {
    fs.renameSync(target + '.new', target);
  }
  return result;
};
syncBuiltinESMExports();
`;
    await quitFromHome(home, setup, async (child, output) => {
      writeFileSync(target, envelope(earlier));
      await submit(child, output);
    });
    expect(existsSync(target + '.new'), 'sync published its replacement').toBe(false);
    expect(readFileSync(target, 'utf8')).toContain(synced);
  });
});

it('review F4: quitting preserves an image referenced after the first deletion', async () => {
  await withHome(async (home, target) => {
    writeFileSync(target, envelope());
    const clipboard = join(home, '.splitbrief', 'clipboard');
    mkdirSync(clipboard);
    const images = [
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    ].map((png) => {
      const bytes = Buffer.from(png, 'base64');
      const path = join(clipboard, sha256Hex(bytes) + '.png');
      writeFileSync(path, bytes);
      return path;
    });
    const replacements = images.map((image) => envelope('@' + image));
    const retention = new URL(
      '../../../dist/core/attachments/clipboard-retention.js',
      import.meta.url,
    ).href;
    const setup = `
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { recordClipboardImage, registerClipboardProject } from ${JSON.stringify(retention)};
const images = ${JSON.stringify(images)};
const target = ${JSON.stringify(target)};
await registerClipboardProject(${JSON.stringify(join(home, 'project'))});
for (const image of images) recordClipboardImage(process.env.HOME, basename(image), fs.statSync(image, { bigint: true }));
const remove = fs.unlinkSync;
let updated = false;
fs.unlinkSync = (path) => {
  remove(path);
  if (updated || !images.includes(path)) return;
  updated = true;
  const remaining = images.findIndex(image => image !== path);
  fs.writeFileSync(target + '.new', ${JSON.stringify(replacements)}[remaining]);
  fs.renameSync(target + '.new', target);
};
syncBuiltinESMExports();
`;
    await quitFromHome(home, setup);
    const history = readFileSync(target, 'utf8');
    const referenced = images.find((image) => history.includes(image));
    expect(referenced).toBeDefined();
    expect(referenced && existsSync(referenced), 'image in the synced prompt').toBe(true);
  });
});
