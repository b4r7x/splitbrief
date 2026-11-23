import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import type { ReactElement } from 'react';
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
import type { CliToolId } from '../../../src/core/runners/cli-tool/types.js';
import { detectionContextsForCurrentConfig } from '../../../src/engine/detection/store-publication.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

vi.mock('../../../src/cli/bootstrap/discovery.js', async (original) => ({
  ...(await original<typeof import('../../../src/cli/bootstrap/discovery.js')>()),
  loadDiscovery: async () => {},
}));

const viewport = { cols: 140, rows: 45 };

async function startWithTools(
  flags: string[],
  tools: CliToolId[],
  drive: (app: ReactElement, projectDir: string) => Promise<void>,
) {
  await withTempDir('first-start-kept-seat-edit', async (dir) => {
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
                cliTools: tools.map((tool) => cliDetectionFor('ready', tool)),
                catalog: null,
                cliModels: [],
                generation: 1,
              },
            }),
          ).toBe(true);
          await drive(app, projectDir);
        },
      });
      await program.parseAsync(['start', '--project', projectDir, ...flags], { from: 'user' });
    } finally {
      teardownStores();
      process.stdin.isTTY = wasTty;
      resetAllStores();
    }
  });
}

it('review F1: applies the effort a hand edit writes on the saved REVIEW runner', async () => {
  await startWithTools(
    ['--reviewer-model', 'gpt-5.5'],
    ['claude-code', 'codex'],
    async (app, projectDir) => {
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
        expect(saved.reviewer).toEqual({ kind: 'cli', tool: 'codex' });
        writeConfig(projectDir, {
          ...saved,
          reviewer: { kind: 'cli', tool: 'codex', effort: 'high' },
        });
        ui.stdin.write('/settings');
        await shows('/settings');
        ui.stdin.write('\r');
        await shows('esc close');
        ui.stdin.write('\u001b');
        await vi.waitFor(() =>
          expect(frame()).toMatch(/REVIEW\s+OpenAI Codex CLI · GPT-5\.5.*high/i),
        );
      } finally {
        ui.unmount();
      }
    },
  );
});
