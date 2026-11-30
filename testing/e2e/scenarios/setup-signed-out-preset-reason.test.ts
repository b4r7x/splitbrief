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
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

it('keeps the reason of a focused signed-out crew on one row in a 60x18 terminal', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  try {
    await withTempDir('init-signed-out-preset', async (projectDir) => {
      const viewport = { cols: 60, rows: 18 };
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
            await vi.waitFor(() => expect(rows().join('\n')).toContain('Sign in to'));
            ui.stdin.write('\u001b[H');
            const label = `${glyph('liveBar')} Claude crew, Codex review`;
            await vi.waitFor(() => expect(rows().some((row) => row.includes(label))).toBe(true));

            const shown = rows();
            const at = shown.findIndex((row) => row.includes(label));
            expect(shown[at]).toContain('Unavailable');
            // The same border closes the row, so no scrollbar runs beside the list.
            expect(shown[at + 1]).toMatch(
              /^ {2}(\S) {4}Claude Code CLI, \+1 more · Needs sign-in +\1 *$/u,
            );
            expect(shown[at + 2]).toContain('Codex crew, Claude review');
            // The model does not fit beside the status and the 2 end cells, so the identity drops it whole.
            expect(
              shown.some((row) => /^ {2}\S {4}BUILD {5}Ollama {2,}Unavailable /u.test(row)),
            ).toBe(true);
            expect(shown.some((row) => /^ {2}\S {4}REVIEW /u.test(row))).toBe(true);
            expect(shown.some((row) => row.includes('Continue · choose ready seats'))).toBe(true);
            expect(shown.filter((row) => row.includes(' more'))).toEqual([shown[at + 1]]);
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
