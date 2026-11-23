import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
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
import * as discovery from '../../../src/engine/detection/store-publication.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

it.each([
  ['--reviewer-output-format', 'text'],
  ['--reviewer-effort', 'high'],
])(
  'review F2: the REVIEW picker keeps the saved command when it refuses = PLAN with %s',
  async (flag, value) => {
    await withTempDir('saved-reviewer-picker', async (projectDir) => {
      createTestGitRepo(projectDir);
      const ignore = join(projectDir, '.gitignore');
      const originalIgnore = Buffer.from('build/\r\n');
      writeFileSync(ignore, originalIgnore);
      const before = writeConfig(
        projectDir,
        makeConfig({
          planner: { kind: 'shell', command: 'node' },
          implementer: { kind: 'shell', command: 'node', model: 'fixture' },
          reviewer: { kind: 'shell', command: './review.sh' },
        }),
      );
      resetAllStores();
      const detection = vi
        .spyOn(discovery, 'loadDetectionForCurrentConfig')
        .mockImplementation(async ({ publication, current }) => {
          const request = publication.beginRefresh({
            contexts: discovery.detectionContextsForCurrentConfig(current),
          });
          publication.publish({
            request,
            result: { cliTools: [], providers: [], cliModels: [], catalog: null },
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
              await press('/crew review');
              await shows(/\/crew review/);
              await press('\r');
              await shows(/REVIEW · tool, model, effort/);
              await press('= PLAN');
              await shows(/[›>] = PLAN/);
              await press('\r');
              await shows(new RegExp(flag));
              expect.soft(readFileSync(configPath(projectDir), 'utf8'), frame()).toBe(before);
              expect(readFileSync(ignore)).toEqual(originalIgnore);
            } finally {
              ui.unmount();
            }
          },
        });
        await program.parseAsync(['start', '--project', projectDir, flag, value], { from: 'user' });
      } finally {
        teardownStores();
        detection.mockRestore();
        process.stdin.isTTY = wasTty;
        resetAllStores();
      }
    });
  },
);
