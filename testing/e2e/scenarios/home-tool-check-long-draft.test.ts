import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { observeBackgroundDiscovery } from '#testing/helpers/discovery-observer.js';
import { expect, it, vi } from 'vitest';
import { teardownDiscovery } from '../../../src/cli/bootstrap/discovery.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import {
  createDetectionService,
  getDefaultDetectionService,
} from '../../../src/engine/detection/service/create.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

const SIGN = 'Checking your tools…';
const ALT_ENTER = '\u001b\r';
// Seven lines: the composer shows six, so the last line types past its tallest box.
const DRAFT_LINES = [
  'Show the last three pallets on the scanner screen.',
  'Put the weight of each pallet beside its scan time.',
  'Keep the receiving flow as it is.',
  'Do not change the label printer.',
  'Read docs/specs/receiving/scanner-screen.md first.',
  'Add a test for an empty pallet list.',
  'Keep the old layout under sixty columns.',
];

// The row above, the row and the row below each place the screen shows the check.
function checkPlaces(frame: string): string[][] {
  const rows = frame.split('\n').map((row) => row.trim());
  return rows.flatMap((row, index) =>
    row.includes(SIGN) ? [[rows[index - 1] ?? '', row, rows[index + 1] ?? '']] : [],
  );
}

const BOXED_CHECK = [
  [
    expect.stringMatching(/^╭─+╮$/u),
    expect.stringMatching(/^│ \S Checking your tools… │$/u),
    expect.stringMatching(/^╰─+╯$/u),
  ],
];

it.each([
  { cols: 80, rows: 24 },
  { cols: 120, rows: 24 },
])(
  'keeps the first tool check in its box while the draft of a project with no runs grows at $cols×$rows',
  async (viewport) => {
    await withTempDir('home-tool-check-long-draft', async (project) => {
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

      // The first tool check runs until the draft is typed.
      const check = Promise.withResolvers<void>();
      const service = getDefaultDetectionService();
      const replay = createDetectionService();
      const offline = async () => {
        await check.promise;
        throw new Error('Fixture tool check is offline');
      };
      const settleDiscovery = observeBackgroundDiscovery();
      vi.spyOn(service, 'loadDetection').mockImplementation((input) =>
        replay.loadDetection({
          ...input,
          deps: {
            ...input.deps,
            detectAll: async () => {
              await check.promise;
              return { providers: [], cliTools: [] };
            },
            discoverAllCliTools: async () => {
              await check.promise;
              return [];
            },
            fetchModelsDevCatalog: offline,
          },
        }),
      );
      vi.stubGlobal('fetch', offline);
      const { restore } = useTrustHome('home-tool-check-long-draft');
      const wasTty = process.stdin.isTTY;
      process.stdin.isTTY = true;
      resetAllStores();
      forceUnicodeGlyphs();

      const program = new Command();
      registerStartCommand(program, {
        ...defaultStartDeps,
        renderApp: async (app) => {
          terminalSizeStore.__testReset({ ...viewport, isSmall: viewport.cols < 120 });
          const ui = renderFeature(app, viewport);
          const screen = () => stripAnsiStyles(ui.lastFrame());
          try {
            await vi.waitFor(() => expect(checkPlaces(screen())).toEqual(BOXED_CHECK));
            for (const [index, line] of DRAFT_LINES.entries()) {
              await flushEffects();
              if (index > 0) ui.stdin.write(ALT_ENTER);
              await flushEffects();
              ui.stdin.write(line);
              // The dock grows in the render that paints the line, so both are read in one frame.
              await vi.waitFor(() => {
                const frame = screen();
                expect(frame).toContain(line);
                expect(checkPlaces(frame), `${index + 1} draft lines`).toEqual(BOXED_CHECK);
              });
            }
            expect(screen()).not.toContain('Recent sessions');
          } finally {
            ui.unmount();
          }
        },
      });

      try {
        await program.parseAsync(['node', 'splitbrief', '--project', project]);
      } finally {
        check.resolve();
        teardownDiscovery();
        await settleDiscovery();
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
