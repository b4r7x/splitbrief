import { createElement } from 'react';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { HomeScreen } from '../../app/screens/home.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { configPath, readConfigDocument } from '../../core/config/load/document.js';
import { collectReadiness } from '../../core/readiness/collect.js';
import { flattenReadinessChecks } from '../../core/readiness/status.js';
import { loadOwnerWorkflowState } from '../../core/state/resume-hydration.js';
import type { PrepareExecutionInput } from '../../engine/runners/prepare-execution/prepare.js';
import type { PreparationOutcome } from '../../engine/runners/prepare-execution/prepared.js';
import { configStore } from '../../stores/project/config.js';

const KEY = '\u001bc';
const VIEWPORT = { cols: 90, rows: 24 };
const WORKSPACE = '{"workspaces":["packages/*"]}';

afterEach(() => {
  vi.restoreAllMocks();
  resetAllStores();
});

async function workspace(run: (projectDir: string, path: string) => Promise<void>) {
  await withTempDir('isolation-repair', async (projectDir) => {
    createTestGitRepo(projectDir, { 'package.json': WORKSPACE });
    writeConfig(
      projectDir,
      makeConfig({
        planner: { kind: 'shell', command: process.execPath },
        implementer: { kind: 'agent', command: process.execPath, model: 'fixture' },
      }),
    );
    const path = configPath(projectDir);
    appendFileSync(path, '\n# Preserve this comment.\n');
    configStore.load(projectDir);
    await run(projectDir, path);
  });
}

async function renderBlocked(projectDir: string) {
  const prepare = vi.fn(async (input: PrepareExecutionInput): Promise<PreparationOutcome> => {
    const { report } = await collectReadiness({
      projectDir,
      config: input.effectiveConfig,
      seatImageFact: () => undefined,
    });
    if (report.status === 'blocked') return { kind: 'blocked', report };
    return { kind: 'failed', report, error: new Error('Stopped at the test runner boundary.') };
  });
  const ui = renderFeature(
    createElement(HomeScreen, {
      commands: [],
      onRuntimeCommand: () => {},
      deps: {
        prepareExecution: prepare,
        sessionSelect: {
          applying: () => false,
          loadResumeState: loadOwnerWorkflowState,
          prepareResume: async (): Promise<PreparationOutcome> => ({ kind: 'aborted' }),
          hydrateRun: async () => {},
        },
      },
    }),
    VIEWPORT,
  );
  await flushEffects();
  ui.stdin.write('Keep the request');
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('Keep the request'));
  ui.stdin.write('\r');
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('The project links workspace packages'));
  await flushEffects();
  return { ui, prepare };
}

it.each(['a rejected save', 'a durability warning'] as const)(
  'keeps recovery available after %s',
  async (problem) => {
    await workspace(async (projectDir, path) => {
      const { ui, prepare } = await renderBlocked(projectDir);
      const save = configStore.save;
      const result = vi.spyOn(configStore, 'save').mockImplementationOnce(async (updated) => {
        if (problem === 'a rejected save') {
          return { kind: 'failure', ok: false, error: new Error('Permission denied by the test') };
        }
        const saved = await save(updated);
        if (saved.kind !== 'saved') throw new Error('Expected the write to reach disk.');
        return {
          kind: 'durability-uncertain',
          ok: false,
          observedRevision: saved.revision,
          warning: 'Directory sync failed',
        };
      });
      try {
        ui.stdin.write(KEY);
        await vi.waitFor(() =>
          expect(ui.lastFrame()).toContain(
            problem === 'a rejected save'
              ? 'Permission denied by the test'
              : 'Directory sync failed',
          ),
        );
        expect(prepare).toHaveBeenCalledOnce();
        expect(ui.lastFrame()).toContain('Alt+C use your checkout');
        expect(readFileSync(path, 'utf8')).toContain('# Preserve this comment.');
        expect(readConfigDocument(projectDir).document.getIn(['workflow', 'isolation'])).toBe(
          problem === 'a rejected save' ? undefined : 'none',
        );
        ui.stdin.write(KEY);
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
        expect(result).toHaveBeenCalledTimes(problem === 'a rejected save' ? 2 : 1);
      } finally {
        ui.unmount();
      }
    });
  },
);

it('a repeated repair key saves once', async () => {
  await workspace(async (projectDir) => {
    const { ui, prepare } = await renderBlocked(projectDir);
    const pending = Promise.withResolvers<void>();
    const saveSpy = vi.spyOn(configStore, 'save').mockImplementationOnce(async () => {
      await pending.promise;
      return { kind: 'failure', ok: false, error: new Error('First save failed') };
    });
    try {
      ui.stdin.write(KEY);
      await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledOnce());
      ui.stdin.write(KEY);
      await flushEffects();
      pending.resolve();
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('First save failed'));
      await flushEffects();
      expect(saveSpy).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledOnce();
      expect(
        readConfigDocument(projectDir).document.getIn(['workflow', 'isolation']),
      ).toBeUndefined();

      ui.stdin.write(KEY);
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect(readConfigDocument(projectDir).document.getIn(['workflow', 'isolation'])).toBe('none');
    } finally {
      ui.unmount();
    }
  });
});

it('a saved isolation choice still reports the remaining blocker', async () => {
  await workspace(async (projectDir) => {
    const { ui, prepare } = await renderBlocked(projectDir);
    try {
      // An absent repository was not part of the original report. The next check must see it.
      writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/missing\n');
      ui.stdin.write(KEY);
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
      const latest = await prepare.mock.results[1]?.value;
      expect(latest?.kind).toBe('blocked');
      if (latest?.kind !== 'blocked') throw new Error('Expected a remaining blocker.');
      expect(flattenReadinessChecks(latest.report.sections)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'repo.no-commits', severity: 'blocker' }),
        ]),
      );
      await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('Alt+C use your checkout'));
    } finally {
      ui.unmount();
    }
  });
});

it.each([
  ['checkout', KEY],
  ['worktree', '\u001bw'],
] as const)('keeps a choice written during the %s save', async (_choice, key) => {
  await workspace(async (projectDir, path) => {
    const { ui, prepare } = await renderBlocked(projectDir);
    const save = configStore.save;
    const inFlight = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    vi.spyOn(configStore, 'save').mockImplementationOnce(async (updated) => {
      inFlight.resolve();
      await written.promise;
      return save(updated);
    });
    try {
      ui.stdin.write(key);
      await inFlight.promise;
      const { document } = readConfigDocument(projectDir);
      document.setIn(['workflow', 'isolation'], 'staged-copy');
      writeFileSync(path, document.toString());
      written.resolve();
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Config changed on disk.'));
      expect(prepare).toHaveBeenCalledOnce();
      expect(readConfigDocument(projectDir).document.getIn(['workflow', 'isolation'])).toBe(
        'staged-copy',
      );
    } finally {
      written.resolve();
      ui.unmount();
    }
  });
});
