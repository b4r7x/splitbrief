import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionsFor } from '#testing/helpers/factories/detection.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { teardownStores } from '../../../src/cli/bootstrap/init.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import * as discovery from '../../../src/engine/detection/store-publication.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { moveCursorTo } from '../helpers/move-cursor.js';

const bar = () => `\\${glyph('liveBar')}`;
const right = '\x1b[C';
const down = '\x1b[B';

type Drive = (ui: {
  frame: () => string;
  shows: (pattern: RegExp) => Promise<void>;
  press: (key: string) => Promise<void>;
  write: (key: string) => void;
}) => Promise<void>;

/** REVIEW is None in the file and `--reviewer claude-code` shows Claude Code for the session. */
function startOnReviewNone(drive: Drive) {
  return withTempDir('review-none-flag-confirm', async (projectDir) => {
    createTestGitRepo(projectDir);
    const codex = { kind: 'cli', tool: 'codex' } as const;
    writeConfig(projectDir, {
      ...makeConfig({ planner: codex, implementer: codex }),
      reviewer: 'none',
    });
    const before = readFileSync(configPath(projectDir), 'utf8');
    resetAllStores();
    forceUnicodeGlyphs();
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
          try {
            await vi.waitFor(
              () => expect(detectionStore.get().refresh.readiness.outcome).toBe('fresh'),
              { timeout: 10_000 },
            );
            await vi.waitFor(() => expect(frame()).toMatch(/Describe your feature/));
            await drive({
              frame,
              shows: (pattern) => vi.waitFor(() => expect(frame()).toMatch(pattern)),
              press: async (key) => {
                await flushEffects();
                ui.stdin.write(key);
              },
              write: (key) => ui.stdin.write(key),
            });
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['start', '--project', projectDir, '--reviewer', 'claude-code'], {
        from: 'user',
      });
      return {
        saved: loadConfig(projectDir).config.reviewer,
        unchanged: readFileSync(configPath(projectDir), 'utf8') === before,
      };
    } finally {
      teardownStores();
      detection.mockRestore();
      process.stdin.isTTY = wasTty;
      resetAllStores();
    }
  });
}

it('review F1: confirming the Auto row the reviewer tool flag shows keeps REVIEW None in the file', async () => {
  const result = await startOnReviewNone(async ({ shows, press }) => {
    await shows(/REVIEW\s+Claude Code CLI/);
    await press('/crew review');
    await shows(/\/crew review/);
    await press('\r');
    await shows(/REVIEW · tool, model, effort/);
    await shows(new RegExp(`${bar()} Claude Code CLI`));
    await press(right);
    await shows(new RegExp(`${bar()} auto +tool decides`));
    await press('\r');
    await shows(/Saved REVIEW|Failed to save config/);
  });
  expect(result.saved).toBe('none');
  expect(result.unchanged).toBe(true);
});

it('review F2: a REVIEW fallback saved again after the None refusal is not named as a command-line tool', async () => {
  let notice = '';
  await startOnReviewNone(async ({ frame, shows, press, write }) => {
    await press('/settings');
    await shows(/\/settings/);
    await press('\r');
    await shows(/Settings/);
    await moveCursorTo(frame, write, down, new RegExp(`${bar()} REVIEW\\s+none`));
    await press('\r');
    await shows(/REVIEW fallback · tool, model, effort/);
    await press('codex');
    await shows(new RegExp(`${bar()} OpenAI Codex CLI`));
    await press('\r');
    await shows(new RegExp(`${bar()} auto\\b`));
    await press('\r');
    await shows(/Failed to save config/);
    await press('\r');
    await shows(/Saved REVIEW/);
    notice = feedbackStore.get().message ?? '';
  });
  expect(notice).not.toContain('keeps OpenAI Codex CLI from the command line');
});
