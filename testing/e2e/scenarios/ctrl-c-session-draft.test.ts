import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { readSessionDraft, writeSessionDraft } from '../../../src/core/sessions/draft.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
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
    display: Pick<ReturnType<typeof ptyScreen>, 'screen' | 'until'>,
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
      const display = ptyScreen(child, viewport);
      const { screen } = display;
      const exited = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      const replies = forwardTerminalReplies(display.terminal, child);
      const exit = child.onExit((event) => {
        outcome = event;
        exited.resolve(event);
      });
      try {
        await display.until(() => expect(screen()).toContain('Describe your feature'), paint);
        await display.until(() => expect(screen()).toContain(feature), paint);
        const openParked = async () => {
          child.write('\x12');
          await display.until(() => expect(screen()).toMatch(/▌.*Keep the parked run/), paint);
          child.write('\r');
          await display.until(() => expect(screen()).toContain('Stopped at the plan'), paint);
        };
        await drive(display, (keys) => child.write(keys), exited.promise, openParked);
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exited.promise);
        replies.dispose();
        exit.dispose();
        display.dispose();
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

      await fromHome(dir, projectDir, async ({ screen, until }, write, exited, openParked) => {
        if (state === 'mixed keys') {
          write(draft + ctrlC + ctrlC);
          await until(() => expect(screen()).toContain(hint), { timeout: 1500 });
          expect(screen()).not.toContain(draft);
          write(ctrlC);
          await expect(exited).resolves.toMatchObject({ exitCode: 0 });
          return;
        }
        if (state === 'covered draft') {
          write(draft);
          await until(() => expect(screen()).toContain(draft), paint);
          write('\x10');
          await until(() => expect(screen()).toContain('Type a command'), paint);
          write(ctrlC + '\x1b[27u');
          await until(() => expect(screen()).not.toContain('Type a command'), paint);
          expect(screen()).toContain(draft);
          return;
        }
        if (state === 'completed paste' || delayedPaste) {
          write(ctrlC);
          await until(() => expect(screen()).toContain(hint), { timeout: 1500 });
          write(`\x1b[200~${draft}\x1b[201~`);
          if (delayedPaste) {
            await until(() => expect(screen()).toContain('Pasting…'), paint);
            write(ctrlC);
            await until(() => expect(screen()).toContain(hint), { timeout: 1500 });
            writeFileSync(clipboardReply, '');
          }
          await until(() => expect(screen()).toContain(draft), { timeout: 1500 });
          expect(screen()).not.toContain(hint);
          write(ctrlC);
          await until(() => expect(screen()).not.toContain(draft), { timeout: 1500 });
          expect(screen()).toContain('Describe your feature');
          return;
        }

        await openParked();
        await until(() => expect(screen()).toContain(draft), paint);
        write(ctrlC);
        await until(
          () => expect(screen().includes(hint) || !screen().includes(draft)).toBe(true),
          paint,
        );
        expect(screen()).not.toContain(hint);
        expect(screen()).not.toContain(draft);
        expect(readSessionDraft(ref)).toBeNull();
        write(ctrlC);
        await until(() => expect(screen()).toContain(hint), { timeout: 1500 });
        write(ctrlC);
        await expect
          .poll(async () => Promise.race([exited, Promise.resolve(null)]), paint)
          .toMatchObject({ exitCode: 0 });
      });

      if (state === 'parked draft')
        await fromHome(dir, projectDir, async ({ screen }, _write, _exited, openParked) => {
          await openParked();
          expect(screen()).not.toContain(draft);
          expect(screen()).not.toContain(hint);
        });
    });
  },
);
