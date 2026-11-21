import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import {
  awaitBackgroundDiscovery,
  teardownDiscovery,
} from '../../../src/cli/bootstrap/discovery.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import {
  createDetectionService,
  getDefaultDetectionService,
} from '../../../src/engine/detection/service/create.js';
import type { DetectionDeps } from '../../../src/engine/detection/service/types.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

const VIEWPORT = { cols: 120, rows: 40 };

function discoveryInputs(
  settle: () => Promise<void>,
): Pick<DetectionDeps, 'detectAll' | 'discoverAllCliTools' | 'fetchModelsDevCatalog'> {
  const result = async <T>(value: T) => {
    await settle();
    return value;
  };
  return {
    detectAll: () => result({ providers: [], cliTools: [] }),
    discoverAllCliTools: () => result([]),
    fetchModelsDevCatalog: () =>
      result({
        kind: 'fresh',
        snapshot: {
          sourceUrl: 'https://models.dev/api.json',
          parserVersion: 'fixture',
          catalog: {},
          catalogState: 'empty',
          fetchedAt: 100,
          validatedAt: 100,
        },
      }),
  };
}

it.each([
  ['success', true, 'Tool detection refreshed'],
  ['failure', false, 'Tool detection refresh failed'],
] as const)(
  'runs the tool check named in the Home notice (%s)',
  async (_case, succeeds, outcome) => {
    await withTempDir('home-tool-check-retry', async (project) => {
      mkdirSync(join(project, '.git', 'objects'), { recursive: true });
      mkdirSync(join(project, '.git', 'refs', 'heads'), { recursive: true });
      writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeConfig(
        project,
        makeConfig({
          planner: { kind: 'shell', command: process.execPath },
          implementer: { kind: 'agent', command: process.execPath, model: 'fixture' },
        }),
      );

      const retry = Promise.withResolvers<void>();
      const service = getDefaultDetectionService();
      const replay = createDetectionService();
      const fail = async () => {
        throw new Error('Fixture tool check failed');
      };
      const startup = discoveryInputs(fail);
      const manual = discoveryInputs(async () => {
        await retry.promise;
        if (!succeeds) await fail();
      });
      vi.spyOn(service, 'loadDetection').mockImplementation((input) =>
        replay.loadDetection({ ...input, deps: { ...input.deps, ...startup } }),
      );
      vi.spyOn(service, 'refreshDetection').mockImplementation((input) => {
        if (input === undefined) throw new Error('Expected a configured tool check');
        return replay.refreshDetection({ ...input, deps: { ...input.deps, ...manual } });
      });
      vi.stubGlobal('fetch', fail);
      const { restore } = useTrustHome('home-tool-check-retry');
      const wasTty = process.stdin.isTTY;
      process.stdin.isTTY = true;
      resetAllStores();

      const program = new Command();
      registerStartCommand(program, {
        ...defaultStartDeps,
        renderApp: async (app) => {
          terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
          const ui = renderFeature(app, VIEWPORT);
          const screen = () => stripAnsiStyles(ui.lastFrame());
          const shows = (message: string) => vi.waitFor(() => expect(screen()).toContain(message));
          try {
            await shows('Tool check failed · ');
            const command = screen().match(
              /Tool check failed · (?:open )?(\/[a-z-]+) to retry/u,
            )?.[1];
            expect(command).toBe('/refresh');
            if (command === undefined) throw new Error('The Home notice has no retry command');
            await flushEffects();
            ui.stdin.write(command);
            await shows('Re-detect available tools');
            await flushEffects();
            ui.stdin.write('\r');
            await shows('Refreshing tool detection…');
            retry.resolve();
            await shows(outcome);
            expect(screen()).not.toContain('Refreshing tool detection…');
          } finally {
            ui.unmount();
          }
        },
      });

      try {
        await program.parseAsync(['node', 'splitbrief', '--project', project]);
      } finally {
        retry.resolve();
        teardownDiscovery();
        await awaitBackgroundDiscovery();
        await replay.shutdown();
        resetAllStores();
        process.stdin.isTTY = wasTty;
        restore();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    });
  },
);
