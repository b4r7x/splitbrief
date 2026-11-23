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
import { saveSummary } from '../../../src/core/sessions/io.js';
import {
  createDetectionService,
  getDefaultDetectionService,
} from '../../../src/engine/detection/service/create.js';
import type { DetectionDeps } from '../../../src/engine/detection/service/types.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { closeApprovalPrompt, openApprovalPrompt } from '../../../src/stores/prompts/approval.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { overlayStore } from '../../../src/stores/ui/overlay.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

const VIEWPORTS = [
  { cols: 80, rows: 24 },
  { cols: 120, rows: 40 },
  { cols: 160, rows: 45 },
];
const HOME_PROMPT = 'Describe your feature…';
const SKILL_ID = 'terminal-layout';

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

const HOME_STATES = [
  ['Tool check failed', true, true],
  ['Tools not checked', true, false],
  ['Tool check failed', false, false],
  ['Tools not checked', false, true],
] as const;

const RETRY_OUTCOMES = [
  { succeeds: true, outcome: 'Tool detection refreshed' },
  { succeeds: false, outcome: 'Tool detection refresh failed' },
];

const cases = VIEWPORTS.flatMap((viewport) =>
  HOME_STATES.flatMap(([notice, sessions, selected]) =>
    RETRY_OUTCOMES.map((retry) => ({
      size: `${viewport.cols}×${viewport.rows}`,
      viewport,
      notice,
      sessions,
      selected,
      ...retry,
    })),
  ),
);

it.each(cases)(
  'follows the Home hints at $size ($notice, sessions=$sessions, selected skill=$selected, $outcome)',
  async ({ viewport, notice, sessions, selected, succeeds, outcome }) => {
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
      if (sessions) {
        const session = makeSession({ feature: 'Refine navigation', startedAt: 1_735_732_800_000 });
        saveSummary({ projectDir: project, sessionId: session.id }, session);
      }
      const skillDir = join(project, '.claude', 'skills', SKILL_ID);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: Terminal layout\ndescription: Check terminal layout.\n---\n\nCheck the text fits.\n',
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
      const settleDiscovery = observeBackgroundDiscovery();
      vi.spyOn(service, 'loadDetection').mockImplementation((input) =>
        replay.loadDetection({
          ...input,
          deps: { ...input.deps, ...startup, offline: notice === 'Tools not checked' },
        }),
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
          terminalSizeStore.__testReset({ ...viewport, isSmall: viewport.cols < 120 });
          const ui = renderFeature(app, viewport);
          const screen = () => stripAnsiStyles(ui.lastFrame());
          const shows = (message: string) => vi.waitFor(() => expect(screen()).toContain(message));
          const press = async (keys: string) => {
            await flushEffects();
            ui.stdin.write(keys);
          };
          const directRetry = `${notice} · /refresh to retry`;
          const listRetry = `${notice} · esc back, then /refresh to retry`;
          const summary = () =>
            screen()
              .split('\n')
              .find((line) => line.includes('skills:'));
          try {
            await shows(directRetry);
            const label = selected ? 'Terminal layout' : 'none';
            const skillsCommand = summary()?.match(/skills:[^/]*(\/[a-z-]+)/u)?.[1];
            expect.soft(summary()).toContain(`skills: ${label} (/skills) · seats: /crew`);
            if (skillsCommand === undefined) throw new Error('The skills summary has no command');
            await press(skillsCommand);
            await press('\r');
            await vi.waitFor(() => expect(overlayStore.get().active).not.toBe('none'));
            await shows(
              overlayStore.get().active === 'skills' ? 'Skills for every seat' : 'Settings',
            );
            expect.soft(screen()).toContain(`Skills for every seat · ${selected ? 1 : 0} selected`);
            expect.soft(screen()).not.toContain(notice);
            await press('\u001b');
            await shows(directRetry);

            const crewCommand = summary()?.match(/(\/crew)\b/u)?.[1];
            if (crewCommand === undefined) throw new Error('The seat summary has no command');
            await press(crewCommand);
            await press('\r');
            await shows('Settings');
            expect(overlayStore.get()).toMatchObject({ active: 'settings', focus: 'seat:plan' });
            expect(screen()).not.toContain(notice);
            await press('\u001b');
            await shows(HOME_PROMPT);
            await shows(directRetry);

            const approval = openApprovalPrompt({
              tier: 'confirm',
              actionClass: 'runner_trust',
              actionDescription: 'Run the configured planner',
              phase: 'planning',
            });
            try {
              await shows('Deny');
              expect.soft(screen()).not.toContain(notice);

              const now = Date.now;
              const clock = vi
                .spyOn(Date, 'now')
                .mockImplementation(() => now() + PROMPT_TYPEAHEAD_GRACE_MS);
              try {
                await press('\u001b');
                await vi.waitFor(() => expect(screen()).not.toContain('Deny'));
              } finally {
                clock.mockRestore();
              }
              await shows(directRetry);
              await expect(approval).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
            } finally {
              closeApprovalPrompt();
            }

            if (sessions) {
              await press('\u0012');
              await shows('Type to filter…');
              expect.soft(screen()).toContain(listRetry);
              expect.soft(summary()).toContain(`skills: ${label} (/skills) · seats: /crew`);
              await press('navigation');
              const activeFilter = /navigation[▏|]/u;
              await vi.waitFor(() => expect(screen()).toMatch(activeFilter));
              expect.soft(screen()).toContain(listRetry);
              await press('\u001b');
              await vi.waitFor(() => expect(screen()).not.toMatch(activeFilter));
              await shows(directRetry);
            } else {
              expect(screen()).not.toContain('Recent sessions');
            }

            const command = screen().match(/(\/[a-z-]+) to retry/u)?.[1];
            expect(command).toBe('/refresh');
            if (command === undefined) throw new Error('The Home notice has no retry command');
            await press(command);
            await shows('Re-detect available tools');
            await press('\r');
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
        await program.parseAsync([
          'node',
          'splitbrief',
          '--project',
          project,
          ...(selected ? ['--skills', SKILL_ID] : []),
        ]);
      } finally {
        retry.resolve();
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
