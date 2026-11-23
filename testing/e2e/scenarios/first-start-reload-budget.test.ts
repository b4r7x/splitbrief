import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { teardownStores } from '../../../src/cli/bootstrap/init.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { detectionContextsForCurrentConfig } from '../../../src/engine/detection/store-publication.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

vi.mock('../../../src/cli/bootstrap/discovery.js', async (original) => ({
  ...(await original<typeof import('../../../src/cli/bootstrap/discovery.js')>()),
  loadDiscovery: async () => {},
}));

it('review F1: Settings shows a hand-edited BUILD budget with invocation args', async () => {
  await withTempDir('setup-hand-edited-budget', async (dir) => {
    const projectDir = realpathSync(dir);
    createTestGitRepo(projectDir);
    resetAllStores();
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const program = new Command();
      registerStartCommand(program, {
        ...defaultStartDeps,
        renderApp: async (app) => {
          const viewport = { cols: 140, rows: 45 };
          terminalSizeStore.__testReset(viewport);
          const contexts = detectionContextsForCurrentConfig({
            projectDir,
            config: loadConfig(projectDir).config,
          });
          const request = detectionStore.beginRefresh({ contexts });
          expect(
            detectionStore.publish({
              request,
              result: {
                providers: [],
                cliTools: [cliDetectionFor('ready', 'claude-code')],
                cliModels: [],
                catalog: null,
                generation: 1,
              },
            }),
          ).toBe(true);

          const ui = renderFeature(app, viewport);
          const frame = () => stripAnsiStyles(ui.lastFrame());
          const shows = (label: string) => vi.waitFor(() => expect(frame()).toContain(label));
          try {
            await shows('Set up your crew');
            ui.stdin.write('\u001b[F');
            await shows(`${glyph('liveBar')} Continue`);
            await shows('⏎ continue');
            ui.stdin.write('\r');
            await shows('Describe your feature');
            const saved = loadConfig(projectDir).config;
            expect(saved.implementer).toEqual({ kind: 'cli', tool: 'claude-code' });
            writeConfig(projectDir, {
              ...saved,
              implementer: { ...saved.implementer, contextLength: 8192 },
            });
            ui.stdin.write('/settings');
            await shows('/settings');
            ui.stdin.write('\r');
            await shows('esc close');
            await shows('Prompt budget');
            expect(
              frame()
                .split('\n')
                .find((row) => row.includes('Prompt budget')),
            ).toMatch(/Prompt budget\s+8192\b/);
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['start', '--project', projectDir, '--implementer-args=--verbose'], {
        from: 'user',
      });
    } finally {
      teardownStores();
      process.stdin.isTTY = wasTty;
      resetAllStores();
    }
  });
});
