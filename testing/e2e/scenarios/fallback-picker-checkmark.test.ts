import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { PINNED_CLAUDE_CODE_OPTIONS } from '#testing/helpers/factories/model-cache.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { registerInitCommand } from '../../../src/cli/commands/init.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { detectionContextsForCurrentConfig } from '../../../src/engine/detection/store-publication.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { modelCacheStore } from '../../../src/stores/discovery/model-cache/state.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { moveCursorTo } from '../helpers/move-cursor.js';

const VIEWPORT = { cols: 140, rows: 40 };
const DOWN = '\x1b[B';
const END = '\x1b[F';
const ENTER = '\r';

it('browses another fallback then saves it and reopens the picker', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  forceUnicodeGlyphs();
  try {
    await withTempDir('fallback-picker-e2e', async (projectDir) => {
      const build = { kind: 'cli', tool: 'claude-code', model: 'opus' } as const;
      const config = makeConfig({ planner: build, implementer: build });
      const cliTools = cliDetectionsFor('ready', ['claude-code', 'codex']);
      writeConfig(projectDir, config);
      const program = new Command();
      registerInitCommand(program, {
        initStores: async (dir) => {
          configStore.load(dir);
          terminalSizeStore.__testReset(VIEWPORT);
          modelCacheStore.__testSetClaudeCodeModelOptions(PINNED_CLAUDE_CODE_OPTIONS);
          await rememberDetectedTools(dir, cliTools);
          const request = detectionStore.beginRefresh({
            contexts: detectionContextsForCurrentConfig({ projectDir: dir, config }),
          });
          detectionStore.publish({
            request,
            result: { providers: [], cliTools, catalog: null, cliModels: [], generation: 1 },
          });
        },
        renderApp: async (app) => {
          const ui = renderFeature(app, VIEWPORT);
          const frame = () => stripAnsiStyles(ui.lastFrame());
          const checkedTools = () =>
            frame()
              .split('\n')
              .map((row) => row.split('│')[1]?.trim() ?? '')
              .filter((row) => row.endsWith('✓'));
          const shows = (text: string) => expect.poll(frame).toContain(text);
          const press = async (key: string) => {
            await flushEffects();
            ui.stdin.write(key);
            await flushEffects();
          };
          try {
            await shows('Set up your crew');
            await press(END);
            await shows('▌ Continue');
            await press(ENTER);
            await shows('Describe your feature');

            await press('/settings');
            await shows('▌ /settings');
            await press(ENTER);
            await shows('Settings');
            await moveCursorTo(frame, ui.stdin.write, DOWN, /▌ BUILD\s+none/u);
            await press(ENTER);
            await shows('BUILD fallback · tool, model, effort');
            expect(checkedTools()).toEqual([expect.stringContaining('None')]);
            const before = readFileSync(configPath(projectDir), 'utf8');

            await press('codex');
            await shows('▌ OpenAI Codex CLI');
            await press(ENTER);
            await expect.poll(frame).toMatch(/▌ auto\b/u);
            expect(readFileSync(configPath(projectDir), 'utf8')).toBe(before);
            expect(checkedTools()).toEqual([expect.stringContaining('None')]);

            await press(ENTER);
            await shows('⏎ change fallback');
            expect(loadConfig(projectDir).config.implementer).toMatchObject({
              ...build,
              fallback: { tool: 'codex' },
            });

            await press(ENTER);
            await shows('BUILD fallback · tool, model, effort');
            expect(checkedTools()).toEqual([expect.stringContaining('OpenAI Codex CLI')]);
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
