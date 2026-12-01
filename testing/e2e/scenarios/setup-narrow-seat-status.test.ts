import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { registerInitCommand } from '../../../src/cli/commands/init.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { detectionContextsForCurrentConfig } from '../../../src/engine/detection/store-publication.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

const SEATS = [
  ['PLAN', 'Claude Code CLI', 'Needs sign-in'],
  ['BUILD', 'Ollama', 'Unavailable'],
  ['REVIEW', '= PLAN', 'Needs sign-in'],
] as const;

/** A panel row's text between its borders, with the cursor bar of the focused row taken off. */
function panelText(row: string): string {
  return row
    .replace(/^ *[|│]|[|│] *$/gu, '')
    .trim()
    .replace(/^[|▌]\s/u, '');
}

it('names the tool of each seat and keeps its status whole on the row under it in a 39x24 pane', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  try {
    await withTempDir('init-narrow-seat-status', async (projectDir) => {
      const viewport = { cols: 39, rows: 24 };
      writeConfig(
        projectDir,
        makeConfig({
          planner: { kind: 'cli', tool: 'claude-code', model: 'claude-sonnet-4' },
          implementer: {
            kind: 'api',
            provider: 'ollama',
            service: 'ollama',
            offering: 'local',
            model: 'qwen2.5-coder:7b',
            apiBase: 'http://127.0.0.1:11434/v1',
          },
        }),
      );
      const program = new Command();
      registerInitCommand(program, {
        initStores: async (dir) => {
          configStore.load(dir);
          terminalSizeStore.__testReset(viewport);
        },
        renderApp: async (app) => {
          const request = detectionStore.beginRefresh({
            contexts: detectionContextsForCurrentConfig({
              projectDir: realpathSync(projectDir),
              config: loadConfig(projectDir).config,
            }),
          });
          expect(
            detectionStore.publish({
              request,
              result: {
                providers: [],
                cliTools: [
                  cliDetectionFor('unauthenticated', 'claude-code'),
                  cliDetectionFor('unauthenticated', 'codex'),
                  cliDetectionFor('ready', 'opencode'),
                ],
                catalog: null,
                cliModels: [],
                generation: 1,
              },
            }),
          ).toBe(true);
          const ui = renderFeature(app, viewport);
          const rows = () => stripAnsiStyles(ui.lastFrame()).split('\n');
          try {
            await vi.waitFor(() => {
              const shown = rows().join('\n');
              expect(shown).toContain('Sign in to');
              expect(shown).toContain('Continue');
            });

            const shown = rows();
            const inner = shown.map(panelText);
            expect(
              SEATS.map(([label]) => {
                const at = inner.findIndex((row) => row.startsWith(`${label} `));
                return [inner[at], inner[at + 1]];
              }),
              shown.join('\n'),
            ).toEqual(SEATS.map(([label, tool, status]) => [`${label.padEnd(10)}${tool}`, status]));
            // The status ends where a status beside its identity ends: 2 cells before the panel edge.
            for (const [, , status] of SEATS) {
              expect(shown.some((row) => new RegExp(` ${status} {4}[|│]$`, 'u').test(row))).toBe(
                true,
              );
            }
            expect(shown.some((row) => /[↑↓] (\d+ )?more/u.test(row))).toBe(false);
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['init', '--reconfigure', '--project', projectDir], {
        from: 'user',
      });
    });
  } finally {
    process.stdin.isTTY = wasTty;
    resetAllStores();
  }
});
