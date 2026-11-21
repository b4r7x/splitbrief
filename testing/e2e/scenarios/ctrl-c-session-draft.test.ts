import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { readSessionDraft, writeSessionDraft } from '../../../src/core/sessions/draft.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { saveState } from '../../../src/core/state/persistence.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const viewport = { cols: 120, rows: 40 };
const paint = { timeout: 15_000 };
const feature = 'Keep the parked run';
const draft = 'These words are unsent';
const hint = 'Press ctrl+c again to quit';
const ctrlC = '\x03';

function delayClipboard(release: string): string {
  const clipboard = `
import { existsSync, watchFile, unwatchFile } from 'node:fs';
const release = ${JSON.stringify(release)};
export async function readClipboardImageData() {
  await new Promise((resolve) => {
    const onRelease = () => {
      if (!existsSync(release)) return;
      unwatchFile(release, onRelease);
      resolve();
    };
    watchFile(release, { persistent: false, interval: 20 }, onRelease);
    onRelease();
  });
  return { ok: false, reason: 'no-image' };
}
`;
  const loader = `
export function resolve(specifier, context, nextResolve) {
  if (specifier === '../../lib/clipboard/image.js') {
    return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(clipboard)}`)}, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;
  return `import { register } from 'node:module';
register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
`;
}

async function fromHome(
  dir: string,
  projectDir: string,
  drive: (
    screen: () => string,
    write: (keys: string) => void,
    exited: Promise<PtyExitEvent>,
    openParked: () => Promise<void>,
  ) => Promise<void>,
) {
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: ['--import', join(dir, 'offline.mjs'), 'dist/cli.js', '--project', projectDir],
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: resolve(import.meta.dirname, '../../..'),
        env: { ...safeChildEnvironment(join(dir, 'home')), XDG_STATE_HOME: join(dir, 'state') },
      },
    },
    async (child) => {
      const terminal = new XtermHeadless.Terminal({
        ...viewport,
        allowProposedApi: true,
        scrollback: 0,
        logLevel: 'off',
      });
      const exited = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      const output = child.onData((data) => terminal.write(data));
      const replies = forwardTerminalReplies(terminal, child);
      const exit = child.onExit((event) => {
        outcome = event;
        exited.resolve(event);
      });
      const screen = () =>
        Array.from(
          { length: viewport.rows },
          (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
        ).join('\n');
      try {
        await expect.poll(screen, paint).toContain('Describe your feature');
        await expect.poll(screen, paint).toContain(feature);
        const openParked = async () => {
          child.write('\x12');
          await expect.poll(screen, paint).toMatch(/▌.*Keep the parked run/);
          child.write('\r');
          await expect.poll(screen, paint).toContain('Stopped at the plan');
        };
        await drive(screen, (keys) => child.write(keys), exited.promise, openParked);
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exited.promise);
        output.dispose();
        replies.dispose();
        exit.dispose();
        terminal.dispose();
      }
    },
  );
}

it.each(['mixed keys', 'covered draft', 'completed paste', 'delayed paste', 'parked draft'])(
  'Ctrl+C handles %s in the terminal',
  async (state) => {
    await withTempDir('ctrl-c-session-draft', async (dir) => {
      const projectDir = join(dir, 'project');
      mkdirSync(projectDir);
      createTestGitRepo(projectDir);
      mkdirSync(join(dir, 'home'));
      const clipboardReply = join(dir, 'clipboard-reply');
      const delayedPaste = state === 'delayed paste';
      writeFileSync(
        join(dir, 'offline.mjs'),
        "globalThis.fetch = async () => { throw new Error('offline'); };\n" +
          (delayedPaste ? delayClipboard(clipboardReply) : ''),
      );
      writeConfig(
        projectDir,
        makeConfig({
          planner: delayedPaste
            ? { kind: 'cli', tool: 'claude-code' }
            : { kind: 'shell', command: '/usr/bin/true' },
          implementer: { kind: 'agent', command: '/usr/bin/true', model: 'fixture' },
        }),
      );
      const ref = { projectDir, sessionId: 'parked-draft' };
      saveState(ref, {
        ...createInitialState(feature),
        interruptedStep: {
          step: { kind: 'planner', call: 'plan' },
          source: 'user',
          cut: 'mid-step',
          at: '2026-11-20T12:00:00.000Z',
        },
      });
      writeSessionDraft(ref, createDraftDocument(draft));

      await fromHome(dir, projectDir, async (screen, write, exited, openParked) => {
        if (state === 'mixed keys') {
          write(draft + ctrlC + ctrlC);
          await expect.poll(screen, { timeout: 1500 }).toContain(hint);
          expect(screen()).not.toContain(draft);
          write(ctrlC);
          await expect(exited).resolves.toMatchObject({ exitCode: 0 });
          return;
        }
        if (state === 'covered draft') {
          write(draft);
          await expect.poll(screen, paint).toContain(draft);
          write('\x0b');
          await expect.poll(screen, paint).toContain('Type a command');
          write(ctrlC + '\x1b[27u');
          await expect.poll(screen, paint).not.toContain('Type a command');
          expect(screen()).toContain(draft);
          return;
        }
        if (state === 'completed paste' || delayedPaste) {
          write(ctrlC);
          await expect.poll(screen, { timeout: 1500 }).toContain(hint);
          write(`\x1b[200~${draft}\x1b[201~`);
          if (delayedPaste) {
            await expect.poll(screen, paint).toContain('Pasting…');
            write(ctrlC);
            await expect.poll(screen, { timeout: 1500 }).toContain(hint);
            writeFileSync(clipboardReply, '');
          }
          await expect.poll(screen, { timeout: 1500 }).toContain(draft);
          expect(screen()).not.toContain(hint);
          write(ctrlC);
          await expect.poll(screen, { timeout: 1500 }).not.toContain(draft);
          expect(screen()).toContain('Describe your feature');
          return;
        }

        await openParked();
        await expect.poll(screen, paint).toContain(draft);
        write(ctrlC);
        await expect
          .poll(() => screen().includes(hint) || !screen().includes(draft), paint)
          .toBe(true);
        expect(screen()).not.toContain(hint);
        expect(screen()).not.toContain(draft);
        expect(readSessionDraft(ref)).toBeNull();
        write(ctrlC);
        await expect.poll(screen, { timeout: 1500 }).toContain(hint);
        write(ctrlC);
        await expect
          .poll(async () => Promise.race([exited, Promise.resolve(null)]), paint)
          .toMatchObject({ exitCode: 0 });
      });

      if (state === 'parked draft')
        await fromHome(dir, projectDir, async (screen, _write, _exited, openParked) => {
          await openParked();
          expect(screen()).not.toContain(draft);
          expect(screen()).not.toContain(hint);
        });
    });
  },
);
