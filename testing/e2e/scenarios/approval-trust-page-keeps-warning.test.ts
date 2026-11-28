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
import { formatCustomRunnerDisclosure } from '../../../src/engine/runners/custom/disclosure.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { closeApprovalPrompt, openApprovalPrompt } from '../../../src/stores/prompts/approval.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

const VIEWPORT = { cols: 40, rows: 20 };
const WARNING = 'Trust and run a configured runner:';
const PAGE_UP = '\u001b[5~';
const TRUST_DISCLOSURE = `${formatCustomRunnerDisclosure({
  executable: '"tools/review-bot"',
  argv: ['"--diff"'],
  contract: 'direct',
  cwd: 'Project directory',
  stage: 'None',
  environment: ['"REVIEW_BOT_TOKEN"'],
  environmentAccess: 'Declared environment references only',
  filesystem: 'Not an OS sandbox; the process can access files available to the current user',
  network: 'Network access is not restricted',
  result: 'Reviewed workspace diff; it writes directly into the project directory',
})}\n\nExact confirmation stores an owner-only reusable receipt.`;

it('keeps the runner trust warning above Confirm after pgup turns to the first page on a 40 x 20 terminal', async () => {
  await withTempDir('approval-trust-page-keeps-warning', async (project) => {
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

    const service = getDefaultDetectionService();
    const replay = createDetectionService();
    const offline = async () => {
      throw new Error('Fixture tool check is offline');
    };
    const settleDiscovery = observeBackgroundDiscovery();
    vi.spyOn(service, 'loadDetection').mockImplementation((input) =>
      replay.loadDetection({
        ...input,
        deps: {
          ...input.deps,
          detectAll: async () => ({ providers: [], cliTools: [] }),
          discoverAllCliTools: async () => [],
          fetchModelsDevCatalog: offline,
          offline: true,
        },
      }),
    );
    vi.stubGlobal('fetch', offline);
    const { restore } = useTrustHome('approval-trust-page-keeps-warning');
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    resetAllStores();

    const program = new Command();
    registerStartCommand(program, {
      ...defaultStartDeps,
      renderApp: async (app) => {
        terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: true });
        const ui = renderFeature(app, VIEWPORT);
        const screen = () => stripAnsiStyles(ui.lastFrame());
        try {
          await vi.waitFor(() => expect(screen()).toContain('/crew'));
          const approval = openApprovalPrompt({
            tier: 'confirm',
            actionClass: 'runner_trust',
            actionDescription: TRUST_DISCLOSURE,
            phase: 'planning',
          });
          try {
            await vi.waitFor(() => expect(screen()).toContain(WARNING));
            expect(screen()).toContain('pgup');

            const now = Date.now;
            const clock = vi
              .spyOn(Date, 'now')
              .mockImplementation(() => now() + PROMPT_TYPEAHEAD_GRACE_MS);
            try {
              const opening = screen();
              await flushEffects();
              ui.stdin.write(PAGE_UP);
              await vi.waitFor(() => expect(screen()).not.toBe(opening));
              expect(screen()).toContain('runner command from the project');
              expect(screen()).toMatch(/y {2}Confirm/u);
              expect(screen(), 'y confirms here, so the warning must be on screen').toContain(
                WARNING,
              );
              ui.stdin.write('y');
              await expect(approval).resolves.toMatchObject({ decision: 'confirm' });
            } finally {
              clock.mockRestore();
            }
          } finally {
            closeApprovalPrompt();
          }
        } finally {
          ui.unmount();
        }
      },
    });

    try {
      await program.parseAsync(['node', 'splitbrief', '--project', project]);
    } finally {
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
});
