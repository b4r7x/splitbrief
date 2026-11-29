import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { attachmentFailureText } from '../../../src/core/attachments/failure.js';
import { configPath, readConfigDocument } from '../../../src/core/config/load/document.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { sessionDir } from '../../../src/core/paths.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { saveSummary } from '../../../src/core/sessions/io.js';
import { LONG_COMPOSER_DRAFT } from '../../visual/fixtures/common.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';

type Viewport = Readonly<{ cols: number; rows: number }>;
type Screen = Readonly<{
  rows: () => string[];
  until: ReturnType<typeof ptyScreen>['until'];
  write: (keys: string) => void;
  dir: string;
}>;

/** Starts SPLITBRIEF on Home in a project whose tools answer offline, then hands over the screen. */
async function onHome(
  viewport: Viewport,
  drive: (screen: Screen) => Promise<void>,
  skip: (reason: string) => void,
  seedProject?: (projectDir: string) => void,
): Promise<void> {
  await withTempDir('home-notice', async (dir) => {
    const home = join(dir, 'home');
    const projectDir = join(dir, 'project');
    const binDir = join(dir, 'bin');
    mkdirSync(home);
    mkdirSync(binDir);
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const runnerPath = join(dir, 'runner.mjs');
    writeFileSync(runnerPath, "throw new Error('No workflow may start in the Home notice E2E');\n");
    if (seedProject) seedProject(projectDir);
    writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'shell', command: process.execPath, args: [runnerPath] },
        implementer: {
          kind: 'shell',
          command: process.execPath,
          args: [runnerPath],
          model: 'auto',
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
      "globalThis.fetch = async () => { throw new Error('Offline Home notice E2E'); };\n",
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
        argv: ['--import', 'tsx', '--import', offlinePath, 'src/cli.ts', '--project', projectDir],
        spawnOptions: {
          name: 'xterm-256color',
          ...viewport,
          cwd: fileURLToPath(new URL('../../../', import.meta.url)),
          env: { ...environment, XDG_STATE_HOME: join(dir, 'state') },
        },
      },
      async (child) => {
        const display = ptyScreen(child, viewport);
        const rows = () => display.screen().split('\n');
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        try {
          await display.until(() => expect(rows().join('\n')).toContain('Describe your feature'), {
            timeout: 30_000,
          });
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          await drive({ rows, until: display.until, write: (keys) => child.write(keys), dir });
        } finally {
          try {
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            exitListener.dispose();
            display.dispose();
          }
        }
      },
    );
    if (result) skip(result.reason);
  });
}

const REFUSAL = `Cannot send: ${attachmentFailureText('not-a-file')} File: folder.`;

/** The notice that stands on the composer box: its rows, from the top frame row to the composer. */
function noticeAbove(rows: readonly string[], phrase: string) {
  const first = rows.findIndex((row) => row.includes(phrase));
  const bottom = rows.findIndex((row, index) => index > first && row.trim().startsWith('╰'));
  const body = rows.slice(first, bottom).map((row) => row.trim());
  // Each row is the frame, a padding cell, the glyph or its hanging indent, then the text.
  const texts = body.map((row) => row.slice(4, -2).trimEnd());
  return {
    top: rows[first - 1] ?? '',
    body,
    texts,
    bottom: rows[bottom] ?? '',
    composer: rows[bottom + 1] ?? '',
  };
}

describe('e2e: a refused attachment on Home', { timeout: 120_000 }, () => {
  it.for([
    { cols: 120, rows: 40 },
    { cols: 80, rows: 24 },
    { cols: 60, rows: 18 },
  ])(
    'frames the refusal above the composer, as wide as its text, at $cols columns',
    async (viewport, context) => {
      await onHome(
        viewport,
        async ({ rows, until, write, dir }) => {
          const folder = join(dir, 'folder');
          mkdirSync(folder);
          const draft = `smoke @${folder}`;
          write(draft);
          await until(
            () => {
              const input = rows()
                .filter((row) => row.trim().startsWith('│'))
                .map((row) => row.trim().slice(1, -1).trim().replace(/^›\s*/u, ''))
                .join('');
              expect(input.replaceAll(' ', '')).toContain(draft.replaceAll(' ', ''));
            },
            { timeout: 1_000 },
          );
          write(PTY_SUBMIT_INPUT);

          await until(
            () => {
              const notice = noticeAbove(rows(), 'Cannot send:');
              expect(notice.body[0]?.startsWith('│ ⚠ Cannot send:')).toBe(true);
              for (const row of notice.body) {
                expect(row.startsWith('│ ') && row.endsWith(' │')).toBe(true);
              }
              expect(notice.texts.join(' ')).toBe(REFUSAL);
              const width = Math.max(...notice.texts.map((text) => text.length)) + 6;
              expect(notice.top.trim()).toBe(`╭${'─'.repeat(width - 2)}╮`);
              expect(notice.bottom.trim()).toBe(`╰${'─'.repeat(width - 2)}╯`);
              expect(notice.composer.trim()).toMatch(/^╭─+╮$/u);
              const left = notice.top.indexOf('╭') - notice.composer.indexOf('╭');
              const right = notice.composer.indexOf('╮') - notice.top.indexOf('╮');
              expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
              expect(width).toBeLessThan(notice.composer.trim().length);
            },
            { timeout: 15_000 },
          );
        },
        (reason) => context.skip(reason),
      );
    },
  );
});

describe('e2e: a config edit that does not load on Home', { timeout: 120_000 }, () => {
  it('marks the rows the error hides at 60x18 and opens it whole on ctrl+d', async (context) => {
    await onHome(
      { cols: 60, rows: 18 },
      async ({ rows, until, write, dir }) => {
        const projectDir = join(dir, 'project');
        const { document } = readConfigDocument(projectDir);
        document.setIn(['implementer'], { model: 'sonnet' });
        writeFileSync(configPath(projectDir), document.toString());
        await until(
          () => {
            const lines = rows().map((row) => row.trim());
            expect(lines.join('\n')).toContain('Configuration errors');
            expect(lines.some((row) => /^▌ +… \d+ more lines +▐$/u.test(row))).toBe(true);
            expect(lines).toContain('ctrl+d details');
          },
          { timeout: 15_000 },
        );
        write('\x04');
        await until(
          () => {
            const text = rows()
              .map((row) => row.replace(/[│▐▌█┃]/gu, ' ').trim())
              .join(' ')
              .replace(/\s+/gu, ' ');
            expect(text).toContain('Notice details');
            expect(text).toContain('Remove the implementer block to use the default.');
          },
          { timeout: 1_000 },
        );
      },
      (reason) => context.skip(reason),
    );
  });
});

function seedEightSessions(projectDir: string): void {
  for (let index = 0; index < 8; index++) {
    const id = `recent-${index}`;
    mkdirSync(sessionDir(projectDir, id), { recursive: true });
    saveSummary(
      { projectDir, sessionId: id },
      makeSession({ id, feature: `Feature ${index}`, startedAt: 1000 + index }),
    );
  }
}

it('shows all eight sessions when /sessions opens at 60x18', async (context) => {
  await onHome(
    { cols: 60, rows: 18 },
    async ({ rows, until, write }) => {
      write('/sessions');
      await until(() => expect(rows().join('\n')).toContain('› /sessions'), { timeout: 1_000 });
      write(PTY_SUBMIT_INPUT);
      const frame = await until(
        () => {
          const shown = rows().join('\n');
          expect(shown).toContain('Sessions · 8');
          return shown;
        },
        { timeout: 1_000 },
      );
      expect(frame.match(/Feature \d/gu)).toHaveLength(8);
      expect(frame).not.toContain('↓ more');
    },
    (reason) => context.skip(reason),
    seedEightSessions,
  );
});

describe('e2e: the Home heading on a small terminal', { timeout: 120_000 }, () => {
  it('keeps the wordmark above the crew over a long draft and eight sessions at 60x18', async (context) => {
    await onHome(
      { cols: 60, rows: 18 },
      async ({ rows, until, write, dir }) => {
        // A first launch without a config opens Setup. Home reloads a config removed after launch.
        unlinkSync(join(dir, 'project', '.splitbrief', 'config.yaml'));
        await until(() => expect(rows().join('\n')).toContain('No config.'), {
          timeout: 15000,
        });
        for (let start = 0; start < LONG_COMPOSER_DRAFT.length; start += 32) {
          const chunk = LONG_COMPOSER_DRAFT.slice(start, start + 32);
          write(chunk);
          const tail = chunk.replaceAll(' ', '');
          await until(() => expect(rows().join('').replace(/[│ ]/gu, '')).toContain(tail), {
            timeout: 1_000,
          });
        }
        await until(
          () => {
            const lines = rows().map((row) => row.trim());
            expect(lines[0]).toBe('splitbrief');
            expect(lines[1]).toMatch(/^PLAN .*BUILD .*REVIEW /u);
            expect(lines).toContain('7 more');
            expect(lines.join(' ')).toContain('label printer.');
          },
          { timeout: 1_000 },
        );
      },
      (reason) => context.skip(reason),
      seedEightSessions,
    );
  });

  it('keeps the model names of a project with no runs over a long draft at 60x18', async (context) => {
    await onHome(
      { cols: 60, rows: 18 },
      async ({ rows, until, write, dir }) => {
        writeConfig(join(dir, 'project'), makeConfig({ workflow: { isolation: 'none' } }));
        const names = 'PLAN Claude Code CLI · BUILD Qwen2.5 Coder 7B';
        await until(() => expect(rows().map((row) => row.trim())).toContain(names), {
          timeout: 15_000,
        });
        for (let start = 0; start < LONG_COMPOSER_DRAFT.length; start += 32) {
          const chunk = LONG_COMPOSER_DRAFT.slice(start, start + 32);
          write(chunk);
          const tail = chunk.replaceAll(' ', '');
          await until(() => expect(rows().join('').replace(/[│ ]/gu, '')).toContain(tail), {
            timeout: 1_000,
          });
        }
        await until(
          () => {
            const lines = rows().map((row) => row.trim());
            expect(lines.join(' ')).toContain('label printer.');
            expect(lines.find((line) => line.startsWith('PLAN '))).toBe(names);
            expect(lines).toContain('REVIEW = PLAN');
          },
          { timeout: 1_000 },
        );
      },
      (reason) => context.skip(reason),
    );
  });

  it('heads a 40-column Home with the one-row wordmark and names every seat', async (context) => {
    const viewport = { cols: 40, rows: 18 };
    await onHome(
      viewport,
      async ({ rows, until }) => {
        await until(
          () => {
            const lines = rows();
            const filled = lines.map((row) => row.trim()).filter((row) => row !== '');
            expect(filled[0]).toBe('splitbrief');
            expect(filled[1]?.startsWith('PLAN ')).toBe(true);
            const crew = lines.join('\n');
            expect(crew.match(/\bBUILD /gu)).toHaveLength(1);
            expect(crew.match(/\bREVIEW /gu)).toHaveLength(1);
            for (const row of lines) expect(row.length).toBeLessThanOrEqual(viewport.cols);
          },
          { timeout: 15_000 },
        );
      },
      (reason) => context.skip(reason),
    );
  });
});

it('spans the workflow composer with one matching slash command in a reopened run', {
  timeout: 60_000,
}, async (context) => {
  const feature = 'Check the word count';
  await onHome(
    { cols: 120, rows: 40 },
    async ({ rows, until, write }) => {
      write('\x12');
      await until(() => expect(rows().join('\n')).toContain('⏎ open · y copy'), { timeout: 1_000 });
      write('\r');
      await until(() => expect(rows().join('\n')).toContain('/ for a command'), {
        timeout: 10_000,
      });
      write('/scr');
      const lines = await until(
        () => {
          const shown = rows();
          expect(shown.join('\n')).toContain('Scroll conversation');
          return shown;
        },
        { timeout: 1_000 },
      );
      const option = lines.findIndex((line) => line.includes('Scroll conversation'));
      const input = lines.findIndex((line) => line.includes('› /scr'));
      expect(input).toBeGreaterThan(option);
      const composer = lines[input - 1];
      expect(composer).toMatch(/^ +╭─+╮$/u);
      expect(lines[option - 1]).toBe(composer);
    },
    (reason) => context.skip(reason),
    (projectDir) => {
      const ref = { projectDir, sessionId: 'word-count' };
      const at = '2026-10-11T00:00:00.000Z';
      saveState(ref, { ...createInitialState(feature), closed: { as: 'ended', at } });
      saveSummary(
        ref,
        makeSession({ id: ref.sessionId, feature, status: 'ended', completedAt: Date.parse(at) }),
      );
    },
  );
});
