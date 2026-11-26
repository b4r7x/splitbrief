import { realpathSync } from 'node:fs';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { cliDetectionFor, failedDiscoveryResult } from '#testing/helpers/factories/detection.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { loadRememberedCatalog } from '../../../src/cli/bootstrap/discovery.js';
import { detectionContextsForCurrentConfig } from '../../../src/engine/detection/store-publication.js';
import { registerInitCommand } from '../../../src/cli/commands/init.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { overlayStore } from '../../../src/stores/ui/overlay.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { writeConfig } from '#testing/helpers/config-io.js';

it('chooses a crew after a later refresh fails and checks readiness on Continue', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  try {
    await withTempDir('init-remembered-crew', async (projectDir) => {
      const viewport = { cols: 120, rows: 40 };
      const program = new Command();
      const contexts = detectionContextsForCurrentConfig({
        projectDir: realpathSync(projectDir),
        config: loadConfig(projectDir).config,
      });
      const ready = [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')];
      registerInitCommand(program, {
        initStores: async (dir) => {
          configStore.load(dir);
          terminalSizeStore.__testReset(viewport);
          await loadRememberedCatalog(dir);
        },
        renderApp: async (app) => {
          const initial = detectionStore.beginRefresh({ contexts });
          expect(
            detectionStore.publish({
              request: initial,
              result: {
                providers: [],
                cliTools: ready,
                catalog: null,
                cliModels: [],
                generation: 1,
              },
            }),
          ).toBe(true);
          const request = detectionStore.beginRefresh({ contexts });
          const ui = renderFeature(app, viewport);
          const frame = () => stripAnsiStyles(ui.lastFrame());
          const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
          const focused = (label: string) => shows(`${glyph('liveBar')} ${label}`);
          try {
            await shows('Next: choose your crew.');
            expect(
              detectionStore.publish({ request, result: failedDiscoveryResult(request, 2) }),
            ).toBe(true);
            await shows('Refresh failed · remembered results');
            ui.stdin.write('\u001b[H');
            await focused('Claude crew, Codex review');
            ui.stdin.write('\r');
            await shows('Saved Claude crew, Codex review');
            expect(loadConfig(projectDir).config.reviewer).toMatchObject({
              kind: 'cli',
              tool: 'codex',
            });

            detectionStore.setDetection({
              providers: [],
              cliTools: [
                cliDetectionFor('ready', 'claude-code'),
                cliDetectionFor('unauthenticated', 'codex'),
              ],
            });
            const signedOutPreset = 'Unavailable · OpenAI Codex CLI · Needs sign-in';
            await shows(signedOutPreset);
            const panelTop = () =>
              frame()
                .split('\n')
                .findIndex((row) => row.includes('Set up your crew'));
            const beforeFocus = panelTop();
            ui.stdin.write('\u001b[H');
            await focused('Claude crew, Codex review');
            const selectedPreset = frame()
              .split('\n')
              .find((row) => row.includes(`${glyph('liveBar')} Claude crew, Codex review`));
            expect(selectedPreset).toContain(signedOutPreset);
            expect(panelTop()).toBe(beforeFocus);
            ui.stdin.write('\u001b[F');
            await focused('Continue');
            ui.stdin.write('\r');
            await shows('Choose a ready tool and model for each unavailable seat.');
            expect(frame()).toContain('Set up your crew');

            detectionStore.setDetection({ providers: [], cliTools: ready });
            await shows('⏎ continue');
            ui.stdin.write('\r');
            await shows('Describe your feature');
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['init', '--project', projectDir], { from: 'user' });
    });
  } finally {
    process.stdin.isTTY = wasTty;
    resetAllStores();
  }
});

it('offers retry in Setup after Esc cancels the cold seat picker', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  try {
    await withTempDir('init-cancelled-check', async (projectDir) => {
      const program = new Command();
      const viewport = { cols: 120, rows: 40 };
      registerInitCommand(program, {
        initStores: async (dir) => {
          configStore.load(dir);
          terminalSizeStore.__testReset(viewport);
        },
        renderApp: async (app) => {
          const contexts = detectionContextsForCurrentConfig({
            projectDir,
            config: loadConfig(projectDir).config,
          });
          const request = detectionStore.beginRefresh({
            contexts,
            cancel: () => {
              detectionStore.publishLane({
                request,
                lane: {
                  lane: 'readiness',
                  outcome: {
                    kind: 'not-run',
                    source: 'readiness',
                    contextKey: contexts.readiness,
                    reason: 'cancelled',
                  },
                },
              });
            },
          });
          const ui = renderFeature(app, viewport);
          const shows = (text: string) =>
            vi.waitFor(() => expect(stripAnsiStyles(ui.lastFrame())).toContain(text));
          try {
            await shows('Checking your tools…');
            overlayStore.open('planner-picker');
            await shows('esc cancel');
            ui.stdin.write('\u001b');
            await shows('Tool check cancelled');
            await shows('r retry');
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync(['node', 'splitbrief', 'init', '--project', projectDir]);
    });
  } finally {
    process.stdin.isTTY = wasTty;
    resetAllStores();
  }
});

it('keeps the picker refresh indicator while a configured server is still checking', async () => {
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  resetAllStores();
  try {
    await withTempDir('init-configured-api-pending', async (projectDir) => {
      const config = makeConfig({
        planner: { kind: 'cli', tool: 'codex' },
        implementer: {
          kind: 'api',
          provider: 'lm-studio',
          apiBase: 'http://127.0.0.1:1234/v1',
          model: 'local-model',
        },
      });
      writeConfig(projectDir, config);
      const program = new Command();
      const viewport = { cols: 120, rows: 40 };
      registerInitCommand(program, {
        initStores: async (dir) => {
          configStore.load(dir);
          terminalSizeStore.__testReset(viewport);
        },
        renderApp: async (app) => {
          const contexts = detectionContextsForCurrentConfig({ projectDir, config });
          const request = detectionStore.beginRefresh({ contexts });
          const stamp = { generation: 1, requestId: 1, fetchedAt: 1, validatedAt: 1, stale: false };
          detectionStore.publishLane({
            request,
            lane: {
              lane: 'readiness',
              outcome: {
                kind: 'fresh',
                origin: 'request',
                snapshot: {
                  ...stamp,
                  contextKey: contexts.readiness,
                  source: 'readiness',
                  value: { providers: [], cliTools: [cliDetectionFor('ready', 'codex')] },
                },
              },
            },
          });
          detectionStore.publishLane({
            request,
            lane: {
              lane: 'modelsDev',
              outcome: {
                kind: 'not-run',
                source: 'models-dev',
                contextKey: contexts.modelsDev,
                reason: 'uninitialized',
              },
            },
          });
          detectionStore.publishLane({
            request,
            lane: {
              lane: 'cliModels',
              outcome: {
                kind: 'not-run',
                source: 'cli-models',
                contextKey: contexts.cliModels,
                reason: 'uninitialized',
              },
            },
          });
          const ui = renderFeature(app, viewport);
          const frame = () => stripAnsiStyles(ui.lastFrame());
          try {
            overlayStore.open('implementer-picker', 'tool:codex');
            await vi.waitFor(() => expect(frame()).toContain('BUILD · tool, model, effort'));
            expect(frame()).toContain('refreshing…');
            expect(frame()).not.toContain('LM Studio');
            detectionStore.publishLane({
              request,
              lane: {
                lane: 'configuredProvider',
                connections: contexts.configuredProviders ?? [],
                outcome: {
                  kind: 'not-run',
                  source: 'configured-provider:implementer',
                  contextKey: contexts.configuredProviders?.[0]?.contextKey ?? '',
                  reason: 'cancelled',
                },
              },
            });
            await vi.waitFor(() => expect(frame()).not.toContain('refreshing…'));
          } finally {
            ui.unmount();
          }
        },
      });
      await program.parseAsync([
        'node',
        'splitbrief',
        'init',
        '--reconfigure',
        '--project',
        projectDir,
      ]);
    });
  } finally {
    process.stdin.isTTY = wasTty;
    resetAllStores();
  }
});
