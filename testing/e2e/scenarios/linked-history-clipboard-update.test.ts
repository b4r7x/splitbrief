import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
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
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';

it('review F2: quitting keeps a clipboard image referenced by a history update during cleanup', async () => {
  await withTempDir('linked-history-clipboard', async (dir) => {
    const home = realpathSync(dir);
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

    const clipboard = join(home, '.splitbrief', 'clipboard');
    mkdirSync(clipboard, { recursive: true });
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
      'base64',
    );
    const image = join(clipboard, sha256Hex(bytes) + '.png');
    writeFileSync(image, bytes);
    const note = join(project, 'shopping-list.txt');
    writeFileSync(note, 'Shopping list');
    const history = join(home, 'prompt-history');
    const envelope = (path: string) =>
      JSON.stringify({ version: 1, entries: [createDraftDocument('@' + path)] });
    writeFileSync(history, envelope(note));
    writeFileSync(history + '.new', envelope(image));
    symlinkSync(history, join(home, '.splitbrief', 'history'));

    const setup = join(home, 'sync-history.mjs');
    const retention = new URL(
      '../../../dist/core/attachments/clipboard-retention.js',
      import.meta.url,
    ).href;
    writeFileSync(
      setup,
      `
import fs from 'node:fs/promises';
import { renameSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { registerClipboardProject, recordClipboardImage } from ${JSON.stringify(retention)};
globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };
await registerClipboardProject(${JSON.stringify(project)});
const image = ${JSON.stringify(image)};
recordClipboardImage(process.env.HOME, basename(image), statSync(image, { bigint: true }));
const resolve = fs.realpath;
let updated = false;
fs.realpath = async (...args) => {
  if (!updated && args[0] === ${JSON.stringify(note)}) {
    updated = true;
    renameSync(${JSON.stringify(history + '.new')}, ${JSON.stringify(history)});
  }
  return resolve(...args);
};
syncBuiltinESMExports();
`,
    );

    await runWithPtyChild(
      {
        requirement: 'required',
        argv: ['--import', setup, 'dist/cli.js', '--project', project],
        spawnOptions: {
          name: 'xterm-256color',
          cols: 100,
          rows: 30,
          cwd: join(import.meta.dirname, '../../..'),
          env: { ...safeChildEnvironment(home), XDG_STATE_HOME: join(home, 'state') },
        },
      },
      async (child) => {
        const exited = Promise.withResolvers<PtyExitEvent>();
        const exit = child.onExit(exited.resolve);
        let output = '';
        const data = child.onData((text) => {
          output += text;
        });
        try {
          await expect.poll(() => output, { timeout: 10_000 }).toContain('Describe your feature');
          child.write('\x11');
          expect((await exited.promise).exitCode).toBe(0);
        } finally {
          await terminatePtyProcessGroup(child, exited.promise);
          exit.dispose();
          data.dispose();
        }
      },
    );
    expect(readFileSync(history, 'utf8')).toBe(envelope(image));
    expect(existsSync(image), 'image referenced at quit').toBe(true);
  });
});
