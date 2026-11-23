import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Command } from 'commander';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderFeature, flushEffects } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import {
  activateCompatibleCliShim,
  activateSafeCliShimPath,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeCtx } from '#testing/helpers/runtime-commands.js';
import { setupFetchMock } from '#testing/helpers/fetch-mock.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { App, type AppProps } from '../../../app/root.js';
import { sessionSelectDeps } from '../../../app/prepare-resume.js';
import { refreshSkills } from '../../../app/refresh-skills.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { MODELS_DEV_CATALOG_URL } from '../../../engine/providers/models-dev/store.js';
import { configStore } from '../../../stores/project/config.js';
import { skillsStore } from '../../../stores/project/skills.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { glyph } from '../../../lib/glyphs.js';
import { observeBackgroundDiscovery } from '#testing/helpers/discovery-observer.js';
import { teardownStores } from '../../bootstrap/init.js';
import { defaultStartDeps, registerStartCommand } from './register.js';
import type { StartDeps } from './types.js';

setupFetchMock();

describe('interactive start --skills', () => {
  const viewport = { cols: 120, rows: 40 };
  const config = makeConfig({
    planner: { kind: 'shell', command: 'true', outputFormat: 'text' },
    implementer: { kind: 'shell', command: 'true', outputFormat: 'text', model: 'fixture' },
  });
  let tmp: string;
  let home: ReturnType<typeof useTrustHome>;
  let restorePath: () => void;
  const wasTty = process.stdin.isTTY;

  let settleDiscovery: () => Promise<void>;

  beforeEach(() => {
    settleDiscovery = observeBackgroundDiscovery();
    home = useTrustHome('interactive-start-skills-home');
    tmp = realpathSync(createTempDir('interactive-start-skills'));
    restorePath = activateSafeCliShimPath(tmp);
    createTestGitRepo(tmp);
    process.stdin.isTTY = true;
    resetAllStores();
    vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('{}'));
  });

  afterEach(async () => {
    await settleDiscovery();
    teardownStores();
    vi.restoreAllMocks();
    resetAllStores();
    restorePath();
    home.restore();
    cleanupTempDir(tmp);
    if (wasTty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
    else process.stdin.isTTY = wasTty;
  });

  function fixture(needsSetup = false) {
    if (!needsSetup) writeConfig(tmp, config);
    const root = join(tmp, '.splitbrief', 'skills');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'chosen.md'), '---\nname: Chosen skill\n---\n');
    writeFileSync(join(root, 'extra.md'), '---\nname: Extra skill\n---\n');
    const globalRoot = join(homedir(), '.splitbrief', 'skills');
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(join(globalRoot, 'global.md'), '---\nname: Global skill\n---\n');
    terminalSizeStore.__testReset({ ...viewport, isSmall: false });
    const prepared = makePreparedExecution({
      projectDir: tmp,
      sessionId: 'skill-run',
      feature: 'use selected skills',
      config,
    });
    const prepareExecution: NonNullable<StartDeps['prepareExecution']> = async () => ({
      kind: 'prepared',
      execution: prepared,
    });
    const firstEntry = Promise.withResolvers<string[]>();
    const mount = () =>
      renderFeature(
        createElement<AppProps>(App, {
          workflowDeps: {
            runWorkflow: async ({ selectedSkills }) => {
              firstEntry.resolve(
                Array.isArray(selectedSkills)
                  ? selectedSkills.map(({ id }) => id)
                  : [...(selectedSkills?.ids ?? [])],
              );
              return makeSummary();
            },
          },
          interactionDeps: {
            home: { prepareExecution, sessionSelect: sessionSelectDeps },
            setup: {
              prepareExecution,
              readRunRecord: (ref) => makeRunRecord({ ref }),
              refreshPickerDetection: async () => {},
            },
            runtimeContext: () => makeCtx(),
            keys: {
              requestQuit: () => {},
              requestStopNow: () => false,
              refreshSkills,
            },
            picker: {
              refresh: async () => {},
              checkConnection: async () => {
                throw new Error('No connection expected');
              },
              saveConfig: configStore.save,
            },
            readClipboardImage: async () => ({ ok: false, reason: 'no-image' }),
            listProjectFiles: async () => [],
          },
        }),
        viewport,
      );
    const start = (
      feature: string[],
      interact: (ui: ReturnType<typeof mount>) => Promise<void>,
    ) => {
      const renderApp: StartDeps['renderApp'] = async () => {
        const ui = mount();
        try {
          await interact(ui);
        } finally {
          ui.unmount();
        }
      };
      const program = new Command().exitOverride();
      registerStartCommand(program, { ...defaultStartDeps, renderApp, prepareExecution });
      return program.parseAsync([
        'node',
        'splitbrief',
        'start',
        '--project',
        tmp,
        '--skills',
        'global,global,chosen,global',
        ...feature,
      ]);
    };
    return { start, firstEntry: firstEntry.promise };
  }

  async function press(ui: ReturnType<typeof renderFeature>, input: string) {
    await flushEffects();
    ui.stdin.write(input);
    await flushEffects();
  }

  function frame(ui: ReturnType<typeof renderFeature>) {
    return stripAnsiStyles(ui.lastFrame());
  }

  it('configured interactive start uses the requested order before discovery settles', async () => {
    const { start, firstEntry } = fixture();
    const discoveryRequested = Promise.withResolvers<void>();
    const discovery = Promise.withResolvers<Response>();
    vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
      if (String(url) !== MODELS_DEV_CATALOG_URL) return new Response('{}');
      discoveryRequested.resolve();
      return discovery.promise;
    });

    try {
      await start(['use selected skills'], async () => {
        await discoveryRequested.promise;
        const entry = await firstEntry;
        expect(skillsStore.get().available.map(({ id }) => id)).toContain('extra');
        skillsStore.setSelected(new Set(['extra']));
        discovery.resolve(new Response('{}'));
        expect(entry).toEqual(['global', 'chosen']);
      });
    } finally {
      discovery.resolve(new Response('{}'));
    }

    await settleDiscovery();
    expect([...skillsStore.get().selected]).toEqual(['extra']);
    expect(skillsStore.get().available.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['chosen', 'extra', 'global']),
    );
  });

  it('first-run setup carries the requested order into its first workflow', async () => {
    const toolsDir = createTempDir('interactive-start-skills-tools');
    const restoreCli = activateCompatibleCliShim(
      installCompatibleCliShim({ directory: toolsDir, tool: 'claude-code' }),
    );
    try {
      const { start, firstEntry } = fixture(true);
      await start(['use selected skills'], async (ui) => {
        await vi.waitFor(() => expect(frame(ui)).toContain('Set up your crew'));
        const continueRow = `${glyph('liveBar')} Continue`;
        for (let step = 0; step < 16 && !frame(ui).includes(continueRow); step++) {
          await press(ui, '\x1b[B');
        }
        expect(frame(ui)).toContain(continueRow);
        await vi.waitFor(() => expect(frame(ui)).toContain('⏎ continue'));
        await press(ui, '\r');
        await vi.waitFor(() => expect(frame(ui)).not.toContain('Set up your crew'));
        expect(await firstEntry).toEqual(['global', 'chosen']);
      });
    } finally {
      await settleDiscovery();
      restoreCli();
      cleanupTempDir(toolsDir);
    }
  });

  it('Home starts with each requested skill once, in order', async () => {
    const { start, firstEntry } = fixture();
    await start([], async (ui) => {
      await vi.waitFor(() => expect(frame(ui)).toContain('Describe your feature'));
      await press(ui, 'use the requested skills');
      await vi.waitFor(() => expect(frame(ui)).toContain('use the requested skills'));
      await press(ui, '\r');
      expect(await firstEntry).toEqual(['global', 'chosen']);
    });
  });

  it.each([true, false])(
    'home launch uses the picker after a clear and rescan, with a new selection %s',
    async (replaceSelection) => {
      const { start, firstEntry } = fixture();
      await start([], async (ui) => {
        await vi.waitFor(() => expect(frame(ui)).toContain('Describe your feature'));
        await press(ui, '\x13');
        await vi.waitFor(() => expect(frame(ui)).toContain('2 selected'));
        expect([...skillsStore.get().selected]).toEqual(['global', 'chosen']);
        await press(ui, '\x01');
        await vi.waitFor(() => expect(frame(ui)).toContain('3 selected'));
        await press(ui, '\x01');
        await vi.waitFor(() => expect(frame(ui)).toContain('0 selected'));
        await press(ui, '\r');
        await vi.waitFor(() => expect(frame(ui)).toContain('Describe your feature'));

        writeFileSync(
          join(homedir(), '.splitbrief', 'skills', 'recent.md'),
          '---\nname: Recent skill\n---\n',
        );
        await press(ui, '\x13');
        await vi.waitFor(() => expect(frame(ui)).toContain('Recent skill'));
        await vi.waitFor(() => expect(frame(ui)).toContain('0 selected'));
        if (replaceSelection) {
          await press(ui, 'Recent skill');
          await press(ui, '\x01');
          await vi.waitFor(() => expect(frame(ui)).toContain('1 selected'));
          await press(ui, '\r');
          await vi.waitFor(() => expect(frame(ui)).toContain('Describe your feature'));
          await press(ui, '\x13');
          await vi.waitFor(() => expect(frame(ui)).toContain('1 selected'));
          await press(ui, 'Extra skill');
          await press(ui, '\x01');
          await vi.waitFor(() => expect(frame(ui)).toContain('2 selected'));
        }
        await press(ui, '\r');
        await vi.waitFor(() => expect(frame(ui)).toContain('Describe your feature'));
        await press(ui, 'use the edited skills');
        await vi.waitFor(() => expect(frame(ui)).toContain('use the edited skills'));
        await press(ui, '\r');
        expect(await firstEntry).toEqual(replaceSelection ? ['recent', 'extra'] : []);
      });
    },
  );
});
