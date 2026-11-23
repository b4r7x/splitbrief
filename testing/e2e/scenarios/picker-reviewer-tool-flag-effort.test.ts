import { readFileSync } from 'node:fs';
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
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import * as discovery from '../../../src/engine/detection/store-publication.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

const bar = `\\${glyph('liveBar')}`;

/**
 * Starts with REVIEW flags over a saved REVIEW, moves to a model row in the REVIEW picker, confirms
 * the effort row the model opens (stepped to low or kept at auto), and returns the notice and file.
 */
function pickReviewer(
  reviewer: Config['reviewer'],
  flags: string[],
  toRow: readonly string[],
  row: RegExp,
  effort?: 'auto' | 'low',
) {
  return withTempDir('picker-reviewer-tool-flag-effort', async (projectDir) => {
    createTestGitRepo(projectDir);
    const codex = { kind: 'cli', tool: 'codex' } as const;
    writeConfig(projectDir, { ...makeConfig({ planner: codex, implementer: codex }), reviewer });
    const before = readFileSync(configPath(projectDir), 'utf8');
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
    const seen = { notice: '', crewRow: '' };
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
            await shows(/REVIEW\s+Claude Code CLI/);
            await press('/crew review');
            await shows(/\/crew review/);
            await press('\r');
            await shows(/REVIEW · tool, model, effort/);
            await shows(new RegExp(`${bar} Claude Code CLI`));
            for (const key of toRow) await press(key);
            await shows(/Type to filter….*> Type to filter…/);
            await shows(new RegExp(`${bar} ${row.source}`));
            await press('\r');
            if (effort !== undefined) {
              await shows(new RegExp(`${bar} .*effort +auto`));
              if (effort === 'low') {
                await press(' ');
                await shows(new RegExp(`${bar} .*effort +low`));
              }
              await press('\r');
            }
            await shows(/Saved REVIEW|Failed to save config/);
            seen.notice = feedbackStore.get().message ?? '';
            if (/Failed to save config/.test(frame())) {
              await press('\x1b');
              await shows(/⏎ expand · esc cancel/);
              await press('\x1b');
              await vi.waitFor(() => expect(frame()).not.toMatch(/REVIEW · tool, model, effort/));
            }
            await shows(/REVIEW\s+Claude Code CLI/);
            seen.crewRow =
              frame()
                .match(/REVIEW {2,}(.*)/)?.[1]
                ?.trim() ?? '';
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['start', '--project', projectDir, ...flags], { from: 'user' });
      return {
        ...seen,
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

const codexReview = { kind: 'cli', tool: 'codex' } as const;
const reviewerTool = ['--reviewer', 'claude-code'];
const reviewerSonnet = [...reviewerTool, '--reviewer-model', 'sonnet'];
const right = '\x1b[C';
const down = '\x1b[B';
const sonnetRow = /Sonnet 5\.5 /;

it('the REVIEW picker saves an effort change on the saved REVIEW tool that reviewer tool and model flags replace', async () => {
  const result = await pickReviewer(codexReview, reviewerSonnet, [right], sonnetRow, 'low');
  expect(result.saved).toStrictEqual({ kind: 'cli', tool: 'codex', effort: 'low' });
  expect(result.notice).toBe(
    'Saved REVIEW · OpenAI Codex CLI · auto · low to .splitbrief/config.yaml · this session keeps Claude Code CLI from the command line',
  );
  expect(result.crewRow).toBe('Claude Code CLI · Sonnet 5.5 · low');
});

it('the REVIEW picker writes the tool that a reviewer tool flag shows with the model the user picks for it', async () => {
  const result = await pickReviewer(codexReview, reviewerTool, [right, down], sonnetRow, 'low');
  expect(result.saved).toStrictEqual({
    kind: 'cli',
    tool: 'claude-code',
    model: 'sonnet',
    effort: 'low',
  });
  expect(result.notice).toBe(
    'Saved REVIEW · Claude Code CLI · Sonnet 5.5 · low to .splitbrief/config.yaml',
  );
});

it('the REVIEW picker keeps an effort change for the session when REVIEW is None in the file and a flag shows its tool', async () => {
  const result = await pickReviewer('none', reviewerSonnet, [right], sonnetRow, 'low');
  expect(result.unchanged).toBe(true);
  expect(result.saved).toBe('none');
  expect(result.notice).toBe(
    'Failed to save config: REVIEW is None in the config file. Pick a tool for REVIEW to save it.',
  );
  expect(result.crewRow).toBe('Claude Code CLI · Sonnet 5.5 · low');
});

it('the REVIEW picker keeps REVIEW None in the file when the user confirms the Auto row of the tool a flag shows', async () => {
  const result = await pickReviewer('none', reviewerTool, [right], /auto +tool decides/);
  expect(result.unchanged).toBe(true);
  expect(result.saved).toBe('none');
  expect(result.notice).toBe(
    'Saved REVIEW None to .splitbrief/config.yaml · this session keeps Claude Code CLI from the command line',
  );
});

it('the REVIEW picker keeps REVIEW None in the file when the user confirms the seat the flags show', async () => {
  const result = await pickReviewer('none', reviewerSonnet, [right], sonnetRow, 'auto');
  expect(result.unchanged).toBe(true);
  expect(result.notice).toBe(
    'Saved REVIEW None to .splitbrief/config.yaml · this session keeps Claude Code CLI from the command line',
  );
  expect(result.crewRow).toBe('Claude Code CLI · Sonnet 5.5');
});
