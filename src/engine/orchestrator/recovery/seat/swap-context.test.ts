import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { emitRecoveryAndFailIfPending, recordWriterFor } from '../../../../cli/headless/outcome.js';
import { getSplitbriefPath } from '../../../../core/paths.js';
import { configPath } from '../../../../core/config/load/document.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { formatRecoveryPrompt } from '../../../../features/workflow/recovery/prompt-text.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import * as detectionService from '../../../detection/service/create.js';
import { buildSeatDownIssue } from '../builders/seat-down.js';
import { switchSeatOffer } from '../builders/switch-offer.js';
import { readSeatOfRecord } from './of-record.js';
import { loadSeatDownSwapContext, loadSeatSwapContext } from './swap-context.js';
import type { CliProviderAuth } from '../../../../core/discovery/detection/auth.js';

const evidence = vi.hoisted(() => ({ detectRunnerEvidence: vi.fn() }));
vi.mock('../../../detection/runner-evidence/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/runner-evidence/detect.js')>()),
  ...evidence,
}));
const live = vi.hoisted(() => ({ detectAvailableCliTools: vi.fn() }));
vi.mock('../../../detection/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/detect.js')>()),
  ...live,
}));

let dirs: string[] = [];

beforeEach(() => {
  vi.stubEnv('PATH', '');
  live.detectAvailableCliTools.mockResolvedValue([]);
});

/** The project remembers OpenCode with this credential listing and this saved model list. */
async function projectRememberingOpencode(
  name: string,
  providerAuth: CliProviderAuth,
  models: readonly string[],
): Promise<string> {
  const projectDir = createTempDir(name);
  dirs.push(projectDir);
  mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
  await rememberDetectedTools(
    projectDir,
    [cliDetectionFor('ready', 'opencode', { providerAuth })],
    [
      {
        tool: 'opencode',
        models: models.map((id) => ({ id })),
        namesProject: true,
        probedAt: Date.now(),
      },
    ],
  );
  return projectDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
  evidence.detectRunnerEvidence.mockReset();
  live.detectAvailableCliTools.mockReset();
});

async function projectWithRememberedTools(
  name: string,
  cliTools: Parameters<typeof rememberDetectedTools>[1],
): Promise<string> {
  const projectDir = createTempDir(name);
  dirs.push(projectDir);
  await rememberDetectedTools(projectDir, cliTools);
  return projectDir;
}

describe('loadSeatSwapContext', () => {
  it('returns a read failure for invalid config instead of throwing', () => {
    const projectDir = createTempDir('seat-fallback-invalid-config');
    dirs.push(projectDir);
    const config = makeConfig();
    writeConfig(projectDir, config);
    writeFileSync(configPath(projectDir), 'version: 3\nplanner:\n  kind: cli\n  tool: invalid\n');
    expect(readSeatOfRecord({ projectDir, seat: 'build', config })).toEqual({
      kind: 'read-failed',
    });
  });

  it('reads the single BUILD fallback when a halt carries a former profile name', async () => {
    const projectDir = await projectWithRememberedTools('seat-fallback-former-profile', [
      cliDetectionFor('ready', 'claude-code'),
    ]);
    const runner = { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } } as const;
    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner,
      config: makeConfig({ implementer: runner }),
      implementerProfile: 'former-profile',
    });
    expect(context?.fallback).toEqual(runner.fallback);
  });

  it("reads the seat's route against its own tool's credential listing, which tells a route sign-out from a model it cannot run", async () => {
    const projectDir = await projectRememberingOpencode(
      'seat-swap-provider-auth',
      { kind: 'read', facts: [{ provider: 'OpenCode Go', source: 'api' }] },
      ['opencode-go/kimi-k3'],
    );
    const runner = {
      kind: 'cli',
      tool: 'opencode',
      model: 'ollama-cloud/deepseek-v4.1-flash',
    } as const;

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner,
      config: makeConfig({ implementer: runner }),
    });

    expect(context?.routeAuth).toEqual({
      kind: 'needs-sign-in',
      tool: 'opencode',
      provider: 'ollama-cloud',
    });
  });

  it('reads the remembered tools regardless of the context they were probed under', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-remembered', [
      cliDetectionFor('ready', 'codex'),
      cliDetectionFor('ready', 'claude-code'),
    ]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex' },
      config: makeConfig(),
    });

    expect(context).toEqual({
      seat: 'build',
      currentTool: 'codex',
      from: { tool: 'codex' },
      detectedTools: [
        { tool: 'codex', ready: true },
        { tool: 'claude-code', ready: true },
      ],
      routeAuth: { kind: 'unchecked' },
    });
    expect(switchSeatOffer(context)).toEqual({
      seat: 'build',
      from: { tool: 'codex' },
      candidates: [{ tool: 'claude-code', readiness: 'ready' }],
    });
  });

  it('omits an unavailable tool from the offer', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-unready', [
      cliDetectionFor('ready', 'codex'),
      cliDetectionFor('unavailable', 'claude-code'),
    ]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex' },
      config: makeConfig(),
    });

    expect(context?.detectedTools).not.toContainEqual(
      expect.objectContaining({ tool: 'claude-code' }),
    );
    expect(switchSeatOffer(context)).toBeUndefined();
  });

  it('leaves currentTool empty for a seat no CLI tool hosts', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-api-seat', [
      cliDetectionFor('ready', 'codex'),
    ]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: makeConfig().implementer,
      config: makeConfig(),
    });

    expect(context?.currentTool).toBe('');
    expect(switchSeatOffer(context)).toEqual({
      seat: 'build',
      from: { tool: 'ollama', model: 'qwen2.5-coder:7b' },
      candidates: [{ tool: 'codex', readiness: 'ready' }],
    });
  });

  it('keeps the halted route when no other tool is installed', async () => {
    const projectDir = createTempDir('seat-swap-no-cache');
    dirs.push(projectDir);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex' },
      config: makeConfig(),
    });

    expect(context).toEqual({
      seat: 'build',
      currentTool: 'codex',
      from: { tool: 'codex' },
      detectedTools: [],
      routeAuth: { kind: 'unchecked' },
    });
    expect(switchSeatOffer(context)).toBeUndefined();
  });

  it('offers no Copilot from a version-6 cache that remembered it ready', async () => {
    const projectDir = createTempDir('seat-swap-v6-copilot');
    dirs.push(projectDir);
    mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
    writeFileSync(
      getSplitbriefPath(projectDir, 'detection-cache.json'),
      JSON.stringify({
        version: 6,
        contextKey: 'readiness-remembered',
        fetchedAt: 1_786_000_000_000,
        validatedAt: 1_786_000_001_000,
        generation: 1,
        requestId: 1,
        providers: [],
        cliTools: [
          {
            tool: 'copilot',
            trust: 'trusted',
            installedVersion: '1.0.77',
            testedVersion: '1.0.77',
            compatibility: 'compatible',
            auth: 'authenticated',
            diagnosticState: 'ready',
            probedAt: 1_786_000_000_000,
            fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
          },
        ],
      }),
    );

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex' },
      config: makeConfig(),
    });

    expect(switchSeatOffer(context)).toBeUndefined();
    expect(context?.detectedTools).toEqual([]);
  });

  it.each([
    {
      label: 'a list that names the project and serves it as configured',
      namesProject: true,
      models: ['ollama-cloud/glm-5'],
      expected: { kind: 'configured', source: 'listed' },
    },
    {
      label: 'a list that did not name the project but serves it as configured',
      namesProject: false,
      models: ['ollama-cloud/glm-5'],
      expected: { kind: 'configured', source: 'listed' },
    },
    {
      label: 'a list that did not name the project and does not serve it as unread',
      namesProject: false,
      models: ['ollama/llama3'],
      expected: { kind: 'unknown', reason: 'catalog-not-read' },
    },
  ])(
    "reads a route against the tool's saved model list: $label",
    async ({ namesProject, models, expected }) => {
      const projectDir = createTempDir('seat-swap-remembered-catalog');
      dirs.push(projectDir);
      mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
      const route = 'ollama-cloud/glm-5';
      await rememberDetectedTools(
        projectDir,
        [
          cliDetectionFor('ready', 'opencode', {
            providerAuth: { kind: 'read', facts: [{ provider: 'OpenCode Go', source: 'api' }] },
          }),
        ],
        [
          {
            tool: 'opencode',
            models: models.map((id) => ({ id })),
            namesProject,
            probedAt: Date.now(),
          },
        ],
      );
      const runner = { kind: 'cli', tool: 'opencode', model: route } as const;

      const context = await loadSeatSwapContext({
        modelCache: undefined,
        signal: undefined,
        projectDir,
        seat: 'build',
        runner,
        config: makeConfig({ implementer: runner }),
      });

      expect(context?.routeAuth).toEqual(expected);
    },
  );

  describe('a model refusal re-reads the route fresh', () => {
    const route = 'ollama-cloud/glm-5';
    const runner = { kind: 'cli', tool: 'opencode', model: route } as const;
    const refusal = 'provider.no-route: no route for ollama-cloud/glm-5';
    const signedInToGo: CliProviderAuth = {
      kind: 'read',
      facts: [{ id: 'opencode-go', provider: 'OpenCode Go', source: 'stored' }],
    };
    // Saved before the sign-out: the model list still serves ollama-cloud.
    const staleProject = (name: string) =>
      projectRememberingOpencode(name, signedInToGo, [route, 'opencode-go/kimi-k3']);
    const halt = (
      projectDir: string,
      haltRunner: typeof runner | { kind: 'cli'; tool: 'opencode' },
    ) =>
      loadSeatSwapContext({
        modelCache: undefined,
        signal: undefined,
        projectDir,
        seat: 'build',
        runner: haltRunner,
        config: makeConfig({ implementer: haltRunner }),
        refusal,
      });

    it('reads a sign-out the saved model list predates from the fresh model list', async () => {
      evidence.detectRunnerEvidence.mockResolvedValue({
        providerAuth: signedInToGo,
        catalog: { kind: 'success', value: [{ id: 'opencode-go/kimi-k3' }] },
      });
      const context = await halt(await staleProject('seat-swap-fresh-signed-out'), runner);

      expect(evidence.detectRunnerEvidence).toHaveBeenCalledWith(
        expect.objectContaining({ includeCatalog: true }),
      );
      expect(context?.routeAuth).toEqual({
        kind: 'needs-sign-in',
        tool: 'opencode',
        provider: 'ollama-cloud',
      });
    });

    it('names both causes when the fresh model list cannot be read', async () => {
      evidence.detectRunnerEvidence.mockResolvedValue({
        providerAuth: signedInToGo,
        catalog: { kind: 'command-failed', cause: 'exit 1' },
      });
      const context = await halt(await staleProject('seat-swap-fresh-unread'), runner);

      expect(context?.routeAuth).toEqual({ kind: 'unknown', reason: 'catalog-not-read' });
    });

    it('never reads a tool that stores no credential as signed out when the fresh model list cannot be read', async () => {
      evidence.detectRunnerEvidence.mockResolvedValue({
        providerAuth: { kind: 'empty' },
        catalog: { kind: 'command-failed', cause: 'exit 1' },
      });
      const context = await halt(await staleProject('seat-swap-fresh-empty-unread'), runner);

      expect(context?.routeAuth).toEqual({ kind: 'unknown', reason: 'catalog-not-read' });
    });

    it('stops the fresh read when its signal aborts', async () => {
      const projectDir = await staleProject('seat-swap-fresh-stopped');
      let reading: () => void = () => {};
      const read = new Promise<void>((resolve) => {
        reading = resolve;
      });
      // A model list read that never ends unless its signal stops it.
      evidence.detectRunnerEvidence.mockImplementation(
        (options: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(options.signal?.reason));
            reading();
          }),
      );
      const controller = new AbortController();

      let outcome = 'pending';
      void loadSeatSwapContext({
        modelCache: undefined,
        signal: controller.signal,
        projectDir,
        seat: 'build',
        runner,
        config: makeConfig({ implementer: runner }),
        refusal,
      }).then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = error instanceof Error ? error.message : 'rejected';
        },
      );
      await read;
      controller.abort(new Error('stopped'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(outcome).toBe('stopped');
    });

    it('probes nothing for a seat that names no model', async () => {
      const context = await halt(await staleProject('seat-swap-fresh-no-model'), {
        kind: 'cli',
        tool: 'opencode',
      });

      expect(evidence.detectRunnerEvidence).not.toHaveBeenCalled();
      expect(context?.routeAuth).toEqual({ kind: 'unchecked' });
    });
  });

  it("leads with the seat's declared fallback when its tool checks ready", async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-fallback-ready', [
      cliDetectionFor('ready', 'codex'),
      cliDetectionFor('ready', 'claude-code'),
    ]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      config: makeConfig({
        implementer: {
          kind: 'cli',
          tool: 'codex',
          fallback: { tool: 'claude-code', model: 'sonnet', effort: 'high' },
        },
      }),
      runner: {
        kind: 'cli',
        tool: 'codex',
        fallback: { tool: 'claude-code', model: 'sonnet', effort: 'high' },
      },
    });

    expect(context?.fallbackBlockedReason).toBeUndefined();
    expect(context?.detectedTools[0]).toEqual({
      tool: 'claude-code',
      model: 'sonnet',
      effort: 'high',
      ready: true,
    });
    expect(switchSeatOffer(context)).toEqual({
      seat: 'build',
      from: { tool: 'codex' },
      candidates: [{ tool: 'claude-code', model: 'sonnet', effort: 'high', readiness: 'ready' }],
    });
    expect(live.detectAvailableCliTools).not.toHaveBeenCalled();
  });

  it.each([
    { snapshot: 'fresh', ageMs: undefined },
    { snapshot: 'expired', ageMs: 600_001 },
  ])('offers an unverified fallback once as ready with a $snapshot snapshot', async ({ ageMs }) => {
    const projectDir = createTempDir('seat-swap-fallback-unverified');
    dirs.push(projectDir);
    const readiness = vi.spyOn(detectionService, 'readCliToolReadiness').mockReturnValue({
      tools: [cliDetectionFor('ready', 'codex'), cliDetectionFor('unverified', 'claude-code')],
      ageMs,
    });
    onTestFinished(() => readiness.mockRestore());

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code', model: 'sonnet' } },
      config: makeConfig({
        implementer: {
          kind: 'cli',
          tool: 'codex',
          fallback: { tool: 'claude-code', model: 'sonnet' },
        },
      }),
    });

    expect(context?.detectedTools.filter((tool) => tool.tool === 'claude-code')).toEqual([
      {
        tool: 'claude-code',
        model: 'sonnet',
        ready: true,
        readinessState: 'unverified',
        ...(ageMs !== undefined && { readinessAgeMs: ageMs }),
      },
    ]);
  });

  it.each(['recovery prompt', 'headless text', 'headless JSON'] as const)(
    'keeps an eligible fallback unverified in the display and eligible in JSON (%s)',
    async (surface) => {
      const projectDir = createTempDir('seat-swap-fallback-output');
      dirs.push(projectDir);
      const fallback = { tool: 'claude-code' };
      const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex', fallback } });
      writeConfig(projectDir, config);
      live.detectAvailableCliTools.mockResolvedValue([
        cliDetectionFor('unverified', 'claude-code'),
      ]);
      const seatSwap = await loadSeatDownSwapContext(
        {
          projectDir,
          config,
          seat: 'build',
          runner: config.implementer,
          modelCache: undefined,
          signal: undefined,
        },
        undefined,
      );
      const issue = buildSeatDownIssue({
        seat: 'build',
        runner: config.implementer,
        phase: 'implementing',
        classification: { class: 'account', cause: 'balance' },
        words: 'payment required',
        seatSwap,
        createdAt: '2026-10-22T12:00:00.000Z',
      });
      expect(issue.switchSeat?.auto?.candidate).toEqual(fallback);
      const line = 'Claude Code CLI · Unverified';
      if (surface === 'recovery prompt') {
        expect(formatRecoveryPrompt(issue).split('\n')).toContain(line);
        return;
      }

      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      onTestFinished(() => stdout.mockRestore());
      const plain = surface === 'headless text';
      expect(() =>
        emitRecoveryAndFailIfPending({
          state: makeWorkflowState({ pendingRecovery: issue }),
          sessionId: 'seat-halt',
          reviewNone: false,
          writeRecord: recordWriterFor(plain),
        }),
      ).toThrow(plain ? `Recommended tool · ${line}\n` : 'Seat down');
      if (!plain) {
        const record = JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(''));
        expect(record).toMatchObject({
          type: 'recovery_required',
          recommendedTool: { ...fallback, readiness: 'ready' },
        });
      }
    },
  );

  it('keeps a signed-out fallback tool as a manual choice', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-fallback-blocked', [
      cliDetectionFor('ready', 'codex'),
      cliDetectionFor('unauthenticated', 'claude-code'),
    ]);
    live.detectAvailableCliTools.mockResolvedValue([
      cliDetectionFor('unauthenticated', 'claude-code'),
    ]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } },
      config: makeConfig({
        implementer: { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } },
      }),
    });

    expect(context?.fallbackBlockedReason).toBe('unauthenticated');
    expect(context?.detectedTools).toContainEqual({
      tool: 'claude-code',
      ready: false,
      readinessState: 'unauthenticated',
    });
    expect(switchSeatOffer(context)?.candidates).toEqual([
      { tool: 'claude-code', readiness: 'not-ready', readinessState: 'unauthenticated' },
    ]);
    expect(live.detectAvailableCliTools).not.toHaveBeenCalled();
  });

  it('stops the live fallback check when its signal aborts', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-fallback-stopped', [
      cliDetectionFor('ready', 'codex'),
    ]);
    let checking: () => void = () => {};
    const checked = new Promise<void>((resolve) => {
      checking = resolve;
    });
    // A sign-in check that never ends unless its signal stops it.
    live.detectAvailableCliTools.mockImplementation(
      (options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal?.reason));
          checking();
        }),
    );
    const controller = new AbortController();
    const runner = { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } } as const;

    const config = makeConfig({ implementer: runner });
    writeConfig(projectDir, config);
    let outcome = 'pending';
    void loadSeatDownSwapContext(
      {
        modelCache: undefined,
        signal: controller.signal,
        projectDir,
        seat: 'build',
        runner,
        config,
      },
      undefined,
    ).then(
      () => {
        outcome = 'resolved';
      },
      (error: unknown) => {
        outcome = error instanceof Error ? error.message : 'rejected';
      },
    );
    await checked;
    controller.abort(new Error('stopped'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(outcome).toBe('stopped');
  });

  it.each([
    ['takes', ['ollama/llama3'], true, undefined],
    ['takes, from a list that did not name the project,', ['ollama/llama3'], false, undefined],
    ['names why it does not take', ['lmstudio/qwen3'], true, 'route-sign-in'],
  ])(
    'reads a fallback tool that stores no credential against its saved model list: %s it',
    async (_case, models, namesProject, blocked) => {
      const projectDir = createTempDir('seat-swap-fallback-no-credential');
      dirs.push(projectDir);
      mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
      await rememberDetectedTools(
        projectDir,
        [
          cliDetectionFor('ready', 'codex'),
          cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
        ],
        [
          {
            tool: 'opencode',
            models: models.map((id) => ({ id })),
            namesProject,
            probedAt: Date.now(),
          },
        ],
      );
      const fallback = { tool: 'opencode', model: 'ollama/llama3' };
      live.detectAvailableCliTools.mockResolvedValue([
        cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
      ]);

      const context = await loadSeatSwapContext({
        modelCache: undefined,
        signal: undefined,
        projectDir,
        seat: 'build',
        runner: { kind: 'cli', tool: 'codex', fallback },
        config: makeConfig({ implementer: { kind: 'cli', tool: 'codex', fallback } }),
      });

      expect(context?.fallbackBlockedReason).toBe(blocked);
      expect(switchSeatOffer(context)?.candidates).toEqual(
        blocked === undefined
          ? [{ ...fallback, readiness: 'ready' }]
          : [{ tool: fallback.tool, readiness: 'not-ready', readinessState: 'ready' }],
      );
    },
  );

  describe.each(['opencode', 'kilo-code'] as const)('an automatic %s fallback', (tool) => {
    it.each([
      { model: undefined, saved: true },
      { model: undefined, saved: false },
      { model: 'AuTo', saved: true },
      { model: 'AuTo', saved: false },
    ])(
      'checks the selected route for model $model with saved detection $saved',
      async ({ model, saved }) => {
        const projectDir = createTempDir('seat-swap-fallback-auto');
        dirs.push(projectDir);
        const fallback = { tool, ...(model !== undefined && { model }) };
        const runner = { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', fallback } as const;
        const config = makeConfig({ implementer: runner });
        writeConfig(projectDir, config);
        const models = [{ id: 'ollama/llama3' }];
        evidence.detectRunnerEvidence.mockResolvedValue({
          catalog: { kind: 'success', value: models },
        });

        for (const selectedModel of ['ollama/llama3', undefined]) {
          for (const status of ['unauthenticated', 'ready'] as const) {
            const detection = {
              ...cliDetectionFor(status, tool, {
                providerAuth:
                  status === 'ready'
                    ? {
                        kind: 'read' as const,
                        facts: [
                          { id: 'anthropic', provider: 'Anthropic', source: 'oauth' as const },
                        ],
                      }
                    : { kind: 'empty' },
              }),
              ...(selectedModel !== undefined && { selectedModel }),
            };
            if (saved) {
              await rememberDetectedTools(
                projectDir,
                [cliDetectionFor('ready', 'codex'), detection],
                [
                  {
                    tool,
                    models,
                    namesProject: true,
                    probedAt: Date.now(),
                  },
                ],
              );
            }
            live.detectAvailableCliTools.mockResolvedValue([detection]);
            const context = await loadSeatDownSwapContext(
              {
                modelCache: undefined,
                signal: undefined,
                projectDir,
                seat: 'build',
                runner,
                config,
              },
              undefined,
            );
            const issue = buildSeatDownIssue({
              seat: 'build',
              runner,
              phase: 'implementing',
              classification: { class: 'account', cause: 'balance' },
              words: 'Insufficient Balance',
              seatSwap: context,
              createdAt: '2026-10-22T12:00:00.000Z',
            });
            const ready = status === 'ready' || selectedModel !== undefined;
            expect(context?.fallbackBlockedReason, `host model ${selectedModel}, ${status}`).toBe(
              ready ? undefined : 'model-required',
            );
            expect(issue.switchSeat?.auto?.candidate).toEqual(ready ? fallback : undefined);
          }
        }
        expect(evidence.detectRunnerEvidence).toHaveBeenCalledTimes(saved ? 0 : 2);
      },
    );
  });

  it.each([
    ['moves to it', ['ollama-cloud/glm-5'], undefined],
    ['does not move to it', ['anthropic/claude-sonnet-4'], 'route-sign-in'],
  ])(
    'reads a fallback on a ready tool signed in to another provider against its saved model list: an account halt %s',
    async (_case, models, blocked) => {
      const projectDir = await projectRememberingOpencode(
        'seat-swap-fallback-ready-route',
        { kind: 'read', facts: [{ id: 'anthropic', provider: 'Anthropic', source: 'oauth' }] },
        models,
      );
      const fallback = { tool: 'opencode', model: 'ollama-cloud/glm-5' };
      const runner = { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', fallback } as const;
      const config = makeConfig({ implementer: runner });
      writeConfig(projectDir, config);

      const context = await loadSeatSwapContext({
        modelCache: undefined,
        signal: undefined,
        projectDir,
        seat: 'build',
        runner,
        config,
      });
      const issue = buildSeatDownIssue({
        seat: 'build',
        runner,
        phase: 'implementing',
        classification: { class: 'account', cause: 'balance' },
        words: 'Insufficient Balance',
        seatSwap: context,
        createdAt: '2026-10-10T12:00:00.000Z',
      });

      expect(context?.fallbackBlockedReason).toBe(blocked);
      expect(issue.switchSeat?.auto?.candidate).toEqual(
        blocked === undefined ? fallback : undefined,
      );
    },
  );

  it('calls a declared fallback with no executable unavailable', async () => {
    const projectDir = await projectWithRememberedTools('seat-swap-fallback-absent', [
      cliDetectionFor('ready', 'codex'),
      cliDetectionFor('unavailable', 'claude-code'),
    ]);
    live.detectAvailableCliTools.mockResolvedValue([cliDetectionFor('unavailable', 'claude-code')]);

    const context = await loadSeatSwapContext({
      modelCache: undefined,
      signal: undefined,
      projectDir,
      seat: 'build',
      runner: { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } },
      config: makeConfig({
        implementer: { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } },
      }),
    });

    expect(context?.fallbackBlockedReason).toBe('unavailable');
  });
  describe('the declared automatic fallback is checked before it is used', () => {
    const runner = { kind: 'cli', tool: 'codex', fallback: { tool: 'claude-code' } } as const;

    async function contextIn(projectDir: string) {
      const config = makeConfig({ implementer: runner });
      writeConfig(projectDir, config);
      return loadSeatDownSwapContext(
        {
          modelCache: undefined,
          signal: undefined,
          projectDir,
          seat: 'build',
          runner,
          config,
        },
        undefined,
      );
    }

    it('offers the fallback a live check finds ready when the project remembers no detection', async () => {
      const projectDir = createTempDir('seat-swap-fallback-live-ready');
      dirs.push(projectDir);
      live.detectAvailableCliTools.mockResolvedValue([cliDetectionFor('ready', 'claude-code')]);

      const context = await contextIn(projectDir);

      expect(context?.fallbackBlockedReason).toBeUndefined();
      expect(context?.detectedTools[0]?.tool).toBe('claude-code');
      expect(switchSeatOffer(context)).toEqual({
        seat: 'build',
        from: { tool: 'codex' },
        candidates: [{ tool: 'claude-code', readiness: 'ready' }],
      });
    });

    it('offers the fallback a live check finds ready over a stale row that saw it missing', async () => {
      const projectDir = await projectWithRememberedTools('seat-swap-fallback-live-stale', [
        cliDetectionFor('ready', 'codex'),
        cliDetectionFor('unavailable', 'claude-code'),
      ]);
      live.detectAvailableCliTools.mockResolvedValue([cliDetectionFor('ready', 'claude-code')]);

      const context = await contextIn(projectDir);

      expect(context?.fallbackBlockedReason).toBeUndefined();
      expect(switchSeatOffer(context)?.candidates).toEqual([
        { tool: 'claude-code', readiness: 'ready' },
      ]);
    });

    it('checks only the fallback and reports it missing', async () => {
      const projectDir = createTempDir('seat-swap-fallback-live-missing');
      dirs.push(projectDir);
      live.detectAvailableCliTools.mockResolvedValue([
        cliDetectionFor('unavailable', 'claude-code'),
      ]);

      const context = await contextIn(projectDir);

      expect(live.detectAvailableCliTools).toHaveBeenCalledTimes(1);
      expect(live.detectAvailableCliTools).toHaveBeenCalledWith(
        expect.objectContaining({ projectDir, tools: ['claude-code'] }),
      );
      expect(context?.fallbackBlockedReason).toBe('unavailable');
      expect(switchSeatOffer(context)).toBeUndefined();
    });

    describe("a fallback on a provider only the tool's own config declares", () => {
      async function haltWithNoCredential(name: string, tool: 'opencode' | 'kilo-code') {
        const projectDir = createTempDir(name);
        dirs.push(projectDir);
        const fallback = { tool, model: 'ollama/llama3' };
        const configRunner = { kind: 'cli', tool: 'codex', fallback } as const;
        live.detectAvailableCliTools.mockResolvedValue([
          cliDetectionFor('unauthenticated', tool, { providerAuth: { kind: 'empty' } }),
        ]);
        const config = makeConfig({ implementer: configRunner });
        writeConfig(projectDir, config);
        const context = await loadSeatDownSwapContext(
          {
            modelCache: undefined,
            signal: undefined,
            projectDir,
            seat: 'build',
            runner: configRunner,
            config,
          },
          undefined,
        );
        return { projectDir, context, fallback };
      }

      it.each(['opencode', 'kilo-code'] as const)(
        'offers %s when the fresh model list serves its model',
        async (tool) => {
          evidence.detectRunnerEvidence.mockResolvedValue({
            providerAuth: { kind: 'empty' },
            catalog: { kind: 'success', value: [{ id: 'ollama/llama3' }] },
          });

          const { projectDir, context, fallback } = await haltWithNoCredential(
            'seat-swap-fallback-live-route',
            tool,
          );

          expect(evidence.detectRunnerEvidence).toHaveBeenCalledTimes(1);
          expect(evidence.detectRunnerEvidence).toHaveBeenCalledWith(
            expect.objectContaining({
              projectDir,
              includeCatalog: true,
              catalogNamesProject: true,
            }),
          );
          expect(context?.fallbackBlockedReason).toBeUndefined();
          expect(switchSeatOffer(context)?.candidates).toEqual([
            { ...fallback, readiness: 'ready' },
          ]);
        },
      );

      it('names why it does not take it when the fresh model list cannot be read', async () => {
        evidence.detectRunnerEvidence.mockResolvedValue({
          providerAuth: { kind: 'empty' },
          catalog: { kind: 'command-failed', cause: 'exit 1' },
        });

        const { context, fallback } = await haltWithNoCredential(
          'seat-swap-fallback-live-route-unread',
          'opencode',
        );

        expect(context?.fallbackBlockedReason).toBe('unverified');
        expect(switchSeatOffer(context)?.candidates).toEqual([
          { tool: fallback.tool, readiness: 'not-ready', readinessState: 'unauthenticated' },
        ]);
      });
    });
  });
});
