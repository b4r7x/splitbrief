import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionsFor } from '#testing/helpers/factories/detection.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { teardownStores } from '../../../src/cli/bootstrap/init.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import * as discovery from '../../../src/engine/detection/store-publication.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

it('the REVIEW picker saves another CLI tool for a REVIEW that follows PLAN with a reviewer model flag', async () => {
  await withTempDir('picker-reviewer-other-cli', async (projectDir) => {
    createTestGitRepo(projectDir);
    const planCli = { kind: 'cli', tool: 'claude-code' } as const;
    writeConfig(projectDir, makeConfig({ planner: planCli, implementer: planCli }));
    resetAllStores();
    const detection = vi
      .spyOn(discovery, 'loadDetectionForCurrentConfig')
      .mockImplementation(async ({ publication, current }) => {
        const request = publication.beginRefresh({
          contexts: discovery.detectionContextsForCurrentConfig(current),
        });
        publication.publish({
          request,
          result: {
            cliTools: cliDetectionsFor('ready', ['claude-code', 'codex']),
            providers: [],
            cliModels: [],
            catalog: null,
          },
        });
      });
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const program = new Command();
      registerStartCommand(program, {
        ...defaultStartDeps,
        renderApp: async (app) => {
          const viewport = { cols: 160, rows: 40 };
          terminalSizeStore.__testReset(viewport);
          const ui = renderFeature(app, viewport);
          const frame = () => stripAnsiStyles(ui.lastFrame());
          const shows = (pattern: RegExp) => vi.waitFor(() => expect(frame()).toMatch(pattern));
          const press = async (key: string) => {
            await flushEffects();
            ui.stdin.write(key);
          };
          try {
            await vi.waitFor(
              () => expect(detectionStore.get().refresh.readiness.outcome).toBe('fresh'),
              { timeout: 10_000 },
            );
            await shows(/Describe your feature/);
            await shows(/REVIEW\s+Claude Code CLI · gpt-5\.5/i);
            await press('/crew review');
            await shows(/\/crew review/);
            await press('\r');
            await shows(/REVIEW · tool, model, effort/);
            await press('codex');
            await shows(new RegExp(`\\${glyph('liveBar')} OpenAI Codex CLI`));
            await press('\r');
            await shows(new RegExp(`\\${glyph('liveBar')} auto\\b`));
            await press('\r');
            await shows(/Saved REVIEW|Failed to save config|Invalid input/);
            expect(frame()).toMatch(/Saved REVIEW/);
            expect(loadConfig(projectDir).config.reviewer).toStrictEqual({
              kind: 'cli',
              tool: 'codex',
              model: 'auto',
            });
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['start', '--project', projectDir, '--reviewer-model', 'gpt-5.5'], {
        from: 'user',
      });
    } finally {
      teardownStores();
      detection.mockRestore();
      process.stdin.isTTY = wasTty;
      resetAllStores();
    }
  });
});
