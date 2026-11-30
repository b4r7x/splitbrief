import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import {
  BOOT_MANIFEST_TITLE,
  DETECTING_TOOLS_STATUS,
  REFRESHING_TOOLS_TITLE,
} from '../../../src/core/discovery/copy.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { waitForStdinRead } from '../helpers/key-log.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';

const VIEWPORT = { cols: 100, rows: 30 };
const EMPTY_BOX = /^› +Describe your feature/;
const PREPARATION_BLOCKED = 'Git repository has no commits yet.';
const BRACKETED_PASTE_REPLY = '\x1b[?2004;1$y';

interface Home {
  readonly write: (keys: string) => void;
  /** Pastes `text` as a terminal does: in brackets while the app has bracketed paste on. */
  readonly paste: (text: string) => void;
  /** True while the app has bracketed paste on. */
  readonly pasteMode: () => boolean;
  readonly screen: () => string;
  readonly until: ReturnType<typeof ptyScreen>['until'];
  /** The rows of the composer box, joined. */
  readonly box: () => string;
  /** Waits until the key log shows that the CLI got `bytes` in one stdin read. */
  readonly waitForOneRead: (bytes: string) => Promise<void>;
  /** Sends `signal` to the CLI from outside, as `kill` does. */
  readonly signal: (signal: 'SIGTSTP' | 'SIGCONT') => void;
  /** The rows of the screen. */
  readonly rows: () => string[];
}

/**
 * Opens SPLITBRIEF home in a PTY, runs `drive`, then quits with Ctrl+Q. With
 * `pasteWord: false` the terminal gives no word on bracketed paste.
 */
async function withHome(
  label: string,
  fullscreen: boolean,
  drive: (home: Home) => Promise<void>,
  skip: (reason: string) => void,
  { pasteWord = true, history }: { pasteWord?: boolean; history?: string } = {},
): Promise<void> {
  await withTempDir(label, async (dir) => {
    const home = join(dir, 'home');
    const projectDir = join(dir, 'project');
    const binDir = join(dir, 'bin');
    mkdirSync(home);
    mkdirSync(binDir);
    if (history !== undefined) {
      mkdirSync(join(home, '.splitbrief'));
      writeFileSync(join(home, '.splitbrief', 'history'), history);
    }
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const runnerPath = join(dir, 'runner.mjs');
    writeFileSync(runnerPath, "throw new Error('No workflow may start in the composer E2E');\n");
    writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'shell', command: process.execPath, args: [runnerPath] },
        implementer: {
          kind: 'agent',
          command: process.execPath,
          args: [runnerPath],
          model: 'fixture',
        },
        workflow: { isolation: 'none' },
      }),
    );
    for (const tool of Object.values(CLI_TOOL_CATALOG)) {
      writeFakeNodeCli(binDir, tool.command, 'process.exit(1);');
    }
    const offlinePath = join(dir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Offline composer E2E'); };\n",
    );

    const restorePath = activateSafeCliShimPath(binDir);
    let environment: Readonly<Record<string, string>>;
    try {
      environment = safeChildEnvironment(home, [binDir]);
    } finally {
      restorePath();
    }
    const result = await runWithPtyChild(
      {
        requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
        argv: [
          '--import',
          'tsx',
          '--import',
          offlinePath,
          'src/cli.ts',
          '--project',
          projectDir,
          ...(fullscreen ? [] : ['--no-fullscreen']),
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: fileURLToPath(new URL('../../../', import.meta.url)),
          env: { ...environment, XDG_STATE_HOME: join(dir, 'state'), SPLITBRIEF_DEBUG_KEYS: '1' },
        },
      },
      async (child) => {
        const display = ptyScreen(child, VIEWPORT);
        const { terminal, screen } = display;
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const box = () =>
          screen()
            .split('\n')
            .filter((row) => row.includes('›'))
            .map((row) => row.replace(/[│]/g, '').trim())
            .join(' / ');
        const replyListener = forwardTerminalReplies(terminal, child, pasteWord);
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        try {
          await display.until(
            () => {
              const frame = screen();
              expect(frame).toContain('Describe your feature');
              // Finish the startup tool check before the replay so quit has no probes to drain.
              expect(frame).not.toContain(DETECTING_TOOLS_STATUS);
              expect(frame).not.toContain(BOOT_MANIFEST_TITLE);
              expect(frame).not.toContain(REFRESHING_TOOLS_TITLE);
              expect(terminal.modes.bracketedPasteMode).toBe(true);
            },
            { timeout: 30_000 },
          );
          // Keep the terminal reply out of the stdin read that carries the first key.
          if (pasteWord) await waitForStdinRead(projectDir, BRACKETED_PASTE_REPLY);
          await drive({
            write: (keys) => child.write(keys),
            paste: (text) =>
              child.write(terminal.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text),
            pasteMode: () => terminal.modes.bracketedPasteMode,
            screen,
            until: display.until,
            box,
            waitForOneRead: (bytes) => waitForStdinRead(projectDir, bytes),
            signal: (signal) => process.kill(child.pid, signal),
            rows: () => screen().split('\n'),
          });

          child.write('\x11');
          await vi.waitFor(() => expect(didExit).toBe(true), { timeout: 5_000 });
          expect(await exited.promise).toMatchObject({ exitCode: 0 });
        } finally {
          try {
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            replyListener.dispose();
            exitListener.dispose();
            display.dispose();
          }
        }
      },
    );
    if (result) skip(result.reason);
  });
}

it.for([true, false])(
  'deletes one character per backspace byte of one terminal read and the word after the caret on Ctrl+Delete, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-backspace-run',
      fullscreen,
      async ({ write, screen, until }) => {
        const showsDraft = async (draft: string) => {
          await until(
            () => {
              const line = screen()
                .split('\n')
                .find((row) => row.includes('draft'));
              expect(line?.match(/draft\S*/)?.[0], screen()).toBe(draft);
            },
            { timeout: 10_000 },
          );
        };
        write('draft-xyz');
        await showsDraft('draft-xyz');
        write('\x7f\x7f');
        await showsDraft('draft-x');
        write('\x7f\x7fQ');
        await showsDraft('draftQ');
        write(' one two');
        await until(() => expect(screen()).toContain('draftQ one two'), {
          timeout: 10_000,
        });
        for (let step = 0; step < ' one two'.length; step++) write('\x1b[D');
        write('\x1b[3;5~\x05');
        await until(() => expect(screen()).toContain('draftQ two'), { timeout: 10_000 });
      },
      (reason) => context.skip(reason),
    );
  },
);

function shows(
  until: Home['until'],
  screen: () => string,
  expected: string | RegExp,
): Promise<void> {
  return until(
    () =>
      typeof expected === 'string'
        ? expect(screen()).toContain(expected)
        : expect(screen()).toMatch(expected),
    { timeout: 10_000 },
  );
}

it.for([true, false])(
  'keeps the letters typed in the same read as ↑ as the draft that ↓ brings back, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-recall-one-read',
      fullscreen,
      async ({ write, screen, box, until }) => {
        write('/help');
        await shows(until, screen, '/help  Show help');
        write('\r');
        await shows(until, screen, 'Help · commands & shortcuts');
        write('\x1b');
        await until(() => expect(screen()).not.toContain('Help · commands & shortcuts'), {
          timeout: 10_000,
        });
        write('draft');
        await until(() => expect(box()).toBe('› draft'), { timeout: 10_000 });

        write('-new\x1b[A');
        await until(() => expect(box()).toBe('› /help'), { timeout: 10_000 });
        write('\x1b[B');
        await until(() => expect(box()).toBe('› draft-new'), { timeout: 10_000 });
      },
      (reason) => context.skip(reason),
    );
  },
);

it.for([true, false])(
  'runs no command when ⏎ follows in the same read the Backspaces that delete it, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-deleted-command-one-read',
      fullscreen,
      async ({ write, screen, box, waitForOneRead, until }) => {
        write('/he');
        await shows(until, screen, '/help  Show help');

        write('\x7f\x7f\x7f\rok');
        await waitForOneRead('\x7f\x7f\x7f\rok');
        await shows(until, screen, /› ok|Help · commands & shortcuts/);

        expect(screen()).not.toContain('Help · commands & shortcuts');
        expect(box()).toBe('› ok');
        write('\x7f'.repeat('ok'.length));
        await until(() => expect(box()).toMatch(EMPTY_BOX), { timeout: 10_000 });
      },
      (reason) => context.skip(reason),
    );
  },
);

it.for([true, false])(
  'runs the command that ↓ selects when ⏎ follows in the same read, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-selected-command-one-read',
      fullscreen,
      async ({ write, screen, until }) => {
        write('/se');
        await shows(until, screen, '/settings');

        write('\x1b[B\r');
        await shows(until, screen, /Settings|Sessions · \d/);

        expect(screen()).not.toMatch(/Sessions · \d/);
        write('\x1b');
        await shows(until, screen, 'Describe your feature');
      },
      (reason) => context.skip(reason),
    );
  },
);

it.for([true, false])(
  'sends the text that one read types with its ⏎, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-text-enter-one-read',
      fullscreen,
      async ({ write, screen, waitForOneRead, until }) => {
        write('hello\r');
        await waitForOneRead('hello\r');
        // The project has no commit, so the start that the sent text asks for stops at its check.
        await shows(until, screen, PREPARATION_BLOCKED);
        write('\x1b');
        await until(() => expect(screen()).not.toContain(PREPARATION_BLOCKED), {
          timeout: 10_000,
        });
      },
      (reason) => context.skip(reason),
    );
  },
);

// A terminal that gives no word on bracketed paste may send a paste as typed keys, so a pasted
// line break and a typed Enter of one read are the same bytes there.
it.for([true, false])(
  'keeps ok and ⏎ of one read as a draft of two rows on a terminal that gives no word on bracketed paste, and sends it on the next ⏎, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-no-word-one-read',
      fullscreen,
      async ({ write, screen, rows, pasteMode, waitForOneRead, until }) => {
        await until(() => expect(pasteMode()).toBe(true), { timeout: 10_000 });
        write('ok\r');
        await waitForOneRead('ok\r');
        await until(
          () => {
            const all = rows();
            const first = all.findIndex((row) => row.includes('› ok'));
            expect(first, screen()).toBeGreaterThanOrEqual(0);
            expect(all[first + 1]?.replace(/[│\s]/g, ''), screen()).toBe('');
          },
          { timeout: 10_000 },
        );
        expect(screen()).not.toContain(PREPARATION_BLOCKED);

        write('\r');
        await shows(until, screen, PREPARATION_BLOCKED);
        write('\x1b');
        await until(() => expect(screen()).not.toContain(PREPARATION_BLOCKED), {
          timeout: 10_000,
        });
      },
      (reason) => context.skip(reason),
      { pasteWord: false },
    );
  },
);

const legacyPrompt = '{"version":"1.0.0"} update the entry point';
const invalidEnvelope = '{"version":1,"entries":[{"version":2,"parts":[]}]}';
const truncatedEnvelope = '{"entries":[null],"version":1';

it.for([
  {
    kind: 'old prompt beginning with JSON',
    history: legacyPrompt + '\nan older prompt',
    prompt: legacyPrompt,
  },
  {
    kind: 'damaged history envelope',
    history: invalidEnvelope,
    prompt: invalidEnvelope,
  },
  {
    kind: 'malformed JSON followed by an instruction and an older prompt',
    history: '{"version":1,} fix the trailing comma\nship the docs',
    prompt: '{"version":1,} fix the trailing comma',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'JSON array followed by an older prompt',
    history: '["src","docs"]\nship the docs',
    prompt: '["src","docs"]',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'prompt with an unclosed JSON object',
    history: '{"version":1 fix the missing brace\nship the docs',
    prompt: '{"version":1 fix the missing brace',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'prompt with a numeric Markdown link',
    history: '[1](docs/setup.md) needs an update\nship the docs',
    prompt: '[1](docs/setup.md) needs an update',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'prompt with an unclosed JSON object with multiple fields',
    history: '{"version":1,"entries":[] fix the missing brace\nship the docs',
    prompt: '{"version":1,"entries":[] fix the missing brace',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'prompt with a numeric Markdown link with a leading zero',
    history: '[01](docs/setup.md) needs an update\nship the docs',
    prompt: '[01](docs/setup.md) needs an update',
    olderPrompt: 'ship the docs',
  },
  {
    kind: 'truncated entries-first envelope',
    history: truncatedEnvelope,
    prompt: truncatedEnvelope,
  },
  {
    kind: 'version 1 history envelope with extra fields',
    history: JSON.stringify({
      version: 1,
      extra: true,
      entries: [
        { ...createDraftDocument('A recent prompt'), extra: true },
        createDraftDocument('An earlier prompt'),
      ],
    }),
    prompt: 'A recent prompt',
    olderPrompt: 'An earlier prompt',
  },
])('recalls a prompt with Up from a $kind', async ({ history, prompt, olderPrompt }, context) => {
  await withHome(
    'composer-history-recall',
    true,
    async ({ write, box, until }) => {
      write('\x1b[A');
      await until(() => expect(box()).toBe('› ' + prompt), { timeout: 5_000 });
      if (olderPrompt !== undefined) {
        write('\x1b[A');
        await until(() => expect(box()).toBe('› ' + olderPrompt), { timeout: 5_000 });
      }
    },
    (reason) => context.skip(reason),
    { history },
  );
});

// A stop from outside gives the terminal back to the shell, and `fg` sends the SIGCONT that takes
// it again.
it.for([true, false])(
  'reads keys again with bracketed paste on after an outside stop and fg, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-stop-fg',
      fullscreen,
      async ({ write, box, pasteMode, signal, until }) => {
        await until(() => expect(pasteMode()).toBe(true), { timeout: 10_000 });
        write('before');
        await until(() => expect(box()).toBe('› before'), { timeout: 10_000 });

        signal('SIGTSTP');
        await until(() => expect(pasteMode()).toBe(false), { timeout: 10_000 });
        signal('SIGCONT');
        await until(() => expect(pasteMode()).toBe(true), { timeout: 10_000 });
        write(' after');
        await until(() => expect(box()).toBe('› before after'), { timeout: 10_000 });
      },
      (reason) => context.skip(reason),
    );
  },
);

it.for([true, false])(
  'turns bracketed paste on and keeps a pasted text of three lines in the composer, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-paste-three-lines',
      fullscreen,
      async ({ paste, pasteMode, screen, until }) => {
        await until(() => expect(pasteMode()).toBe(true), { timeout: 10_000 });
        paste('line one\rline two\rline three');
        await until(
          () => {
            const rows = screen().split('\n');
            const first = rows.findIndex((row) => row.includes('› line one'));
            expect(first, screen()).toBeGreaterThanOrEqual(0);
            expect(rows[first + 1]).toContain('line two');
            expect(rows[first + 2]).toContain('line three');
          },
          { timeout: 10_000 },
        );
        expect(screen()).not.toContain(PREPARATION_BLOCKED);
      },
      (reason) => context.skip(reason),
    );
  },
);

it.for([true, false])(
  'folds a pasted text of four lines into one paste item, fullscreen=%s',
  async (fullscreen, context) => {
    await withHome(
      'composer-paste-four-lines',
      fullscreen,
      async ({ paste, pasteMode, screen, box, until }) => {
        await until(() => expect(pasteMode()).toBe(true), { timeout: 10_000 });
        paste('line one\rline two\rline three\rline four');
        await until(() => expect(box(), screen()).toContain('› [Pasted #1 +4 lines]'), {
          timeout: 10_000,
        });
        expect(screen()).not.toContain(PREPARATION_BLOCKED);
      },
      (reason) => context.skip(reason),
    );
  },
);
