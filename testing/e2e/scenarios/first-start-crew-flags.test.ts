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
  await withTempDir('first-start-crew-flags', async (dir) => {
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

it.each([
  { flag: '--reviewer-effort', tools: ['claude-code', 'codex'], row: /REVIEW.*Codex.*high/i },
  { flag: '--planner-effort', tools: ['codex'], row: /PLAN.*Codex.*high/i },
] satisfies { flag: string; tools: CliToolId[]; row: RegExp }[])(
  'shows $flag on the detected seat in Setup',
  async ({ flag, tools, row }) => {
    await startWithTools([flag, 'high'], tools, async (app) => {
      const ui = renderFeature(app, viewport);
      try {
        await vi.waitFor(() => {
          const frame = stripAnsiStyles(ui.lastFrame());
          expect(frame).toContain('Set up your crew');
          expect(frame).toMatch(row);
        });
      } finally {
        ui.unmount();
      }
    });
  },
);

it('shows a hand edit in Settings after Setup saves the detected crew', async () => {
  await startWithTools(
    [
      '--planner-command',
      process.execPath,
      '--reviewer-args',
      'review.mjs',
      '--reviewer-output-format',
      'jsonl',
    ],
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
          validation: { ...saved.validation, endChecks: false },
        });
        ui.stdin.write('/settings');
        await shows('/settings');
        ui.stdin.write('\r');
        await shows('esc close');
        await vi.waitFor(() => expect(frame()).toMatch(/End-of-run checks\s+off/i));
        expect(frame()).not.toContain('SPLITBRIEF keeps the config it loaded before');
      } finally {
        ui.unmount();
      }
    },
  );
});

it('keeps the PLAN tool a hand edit picks and applies the planner model flag to it', async () => {
  await startWithTools(
    ['--planner-model', 'gpt-5.5'],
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
        expect(saved.planner).toEqual({ kind: 'cli', tool: 'claude-code' });
        writeConfig(projectDir, { ...saved, planner: { kind: 'cli', tool: 'codex' } });
        ui.stdin.write('/settings');
        await shows('/settings');
        ui.stdin.write('\r');
        await shows('esc close');
        ui.stdin.write('\u001b');
        await vi.waitFor(() => expect(frame()).toMatch(/PLAN\s+OpenAI Codex CLI · GPT-5\.5/));
        expect(loadConfig(projectDir).config.planner).toEqual({ kind: 'cli', tool: 'codex' });
      } finally {
        ui.unmount();
      }
    },
  );
});
