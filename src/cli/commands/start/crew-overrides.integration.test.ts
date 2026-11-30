import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir, withTempDir } from '#testing/helpers/temp-dir.js';
import { addWorkflowOptions } from '../../options/workflow.js';
import { configPath } from '../../../core/config/load/document.js';
import { loadConfig } from '../../../core/config/load/io.js';
import { resolveEffectiveConfig } from '../../../core/config/runtime/effective-config.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import { createDefaultConfig } from '../../../core/config/load/defaults.js';
import { readActiveRunner } from '../../../core/config/accessors/active-runner.js';
import { resolveReviewerRunner } from '../../../core/config/accessors/reviewer-runner.js';
import type { ActiveRunnerRole } from '../../../core/runners/seat-roles.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { Config } from '../../../core/schemas/config.js';
import { selectDefaultCrew } from '../../../core/crew/default.js';
import * as crewAvailability from '../../../engine/detection/crew.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { RunnerEvidence } from '../../../core/discovery/runner-evidence.js';
import { saveRememberedCatalogs } from '../../../engine/detection/cache/store.js';
import { detectRunnerEvidence } from '../../../engine/detection/runner-evidence/detect.js';
import { runnerDiscoveryContextKey } from '../../../engine/detection/context-key.js';
import { configStore } from '../../../stores/project/config.js';
import { installDiagnosticSink } from '../../../lib/warn.js';
import { ensureHeadlessConfig } from '../../setup.js';
import { runHeadlessStart } from './streaming.js';
import type { StartDeps } from './types.js';

const boundary = vi.hoisted(() => ({ detectAll: vi.fn() }));
vi.mock('../../../engine/detection/detect.js', async (original) => ({
  ...(await original<typeof import('../../../engine/detection/detect.js')>()),
  detectAll: boundary.detectAll,
}));

// Reading a tool's model list spawns the tool; each case sees only the list it answers.
vi.mock('../../../engine/detection/runner-evidence/detect.js', async (original) => {
  const actual =
    await original<typeof import('../../../engine/detection/runner-evidence/detect.js')>();
  return { ...actual, detectRunnerEvidence: vi.fn(actual.detectRunnerEvidence) };
});

// A first run reads the model each tool selects on this host; each case gets a host of its own.
let host: string | undefined;
beforeEach(() => {
  host = createTempDir('first-run-host');
  vi.stubEnv('HOME', host);
  vi.stubEnv('XDG_CONFIG_HOME', join(host, '.config'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.mocked(detectRunnerEvidence).mockReset();
  configStore.reset();
  if (host !== undefined) cleanupTempDir(host);
  host = undefined;
});

const roles = ['planner', 'implementer', 'reviewer'] as const;
const fieldValues = [
  ['', 'codex'],
  ['-model', 'custom-coder'],
  ['-command', 'node'],
  ['-api-base', 'http://127.0.0.1:12434/v1'],
  ['-api-key-env', 'SEAT_TEST_KEY'],
  ['-args', 'seat-argument'],
  ['-output-format', 'text'],
  ['-context-length', '8192'],
] as const;

function parse(flags: string[]): WorkflowOpts {
  const command = addWorkflowOptions(new Command());
  command.exitOverride().parse(['node', 'start', ...flags]);
  return command.opts<WorkflowOpts>();
}

function fieldsFor(role: ActiveRunnerRole) {
  return role === 'implementer' ? fieldValues : [...fieldValues, ['-effort', 'high'] as const];
}

describe('first-run seat override parity', () => {
  it.each([
    [
      'an explicit reviewer flag',
      ['--reviewer', 'claude-code'],
      { kind: 'cli', tool: 'claude-code' },
    ],
    [
      'a Prompt budget flag',
      ['--reviewer-context-length', '8192'],
      { kind: 'cli', tool: 'codex', contextLength: 8192 },
    ],
  ])(
    'keeps the detected reviewer on disk when %s changes the invocation',
    async (_label, flags, runner) => {
      await withTempDir('detected-reviewer-overrides', async (projectDir) => {
        createTestGitRepo(projectDir);
        const detection = {
          cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
          providers: [],
        };
        boundary.detectAll.mockResolvedValue(detection);
        const overrides = workflowOptsToCLIOverrides(parse(flags));
        const detected = selectDefaultCrew(detection);
        if (detected === null) throw new Error('Expected a ready default crew');

        configStore.load(projectDir, overrides);
        configStore.setInitialCrew(detected);
        const setup = configStore.get().config;
        if (setup === null) throw new Error('Expected a Setup invocation');
        await expect(configStore.save(setup)).resolves.toMatchObject({ kind: 'saved' });
        const setupDisk = loadConfig(projectDir).config;

        unlinkSync(configPath(projectDir));
        const headless = await ensureHeadlessConfig({ projectDir, overrides });
        const headlessDisk = loadConfig(projectDir).config;

        expect({ setup: setupDisk.reviewer, headless: headlessDisk.reviewer }).toEqual({
          setup: { kind: 'cli', tool: 'codex' },
          headless: { kind: 'cli', tool: 'codex' },
        });
        expect(headlessDisk).toEqual(setupDisk);
        expect(headless?.config).toEqual(setup);
        expect(resolveReviewerRunner(setup)).toEqual({ source: 'configured', runner });
      });
    },
  );

  it('refuses an unavailable proposed REVIEW before the initial config write', async () => {
    await withTempDir('unavailable-detected-reviewer', async (projectDir) => {
      createTestGitRepo(projectDir);
      boundary.detectAll.mockResolvedValue({
        cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
        providers: [],
      });
      const check = crewAvailability.checkCrewAvailability;
      const admission = vi
        .spyOn(crewAvailability, 'checkCrewAvailability')
        .mockImplementation((input) =>
          check({
            ...input,
            detection: {
              ...input.detection,
              cliTools: [
                cliDetectionFor('ready', 'claude-code'),
                cliDetectionFor('unavailable', 'codex'),
              ],
            },
          }),
        );
      try {
        const result = await ensureHeadlessConfig({ projectDir }).catch((error: unknown) => error);
        expect({
          error: result instanceof Error ? result.message : undefined,
          saved: existsSync(configPath(projectDir)),
        }).toEqual({
          error: expect.stringContaining('REVIEW is unavailable'),
          saved: false,
        });
      } finally {
        admission.mockRestore();
      }
    });
  });

  it.each([false, true])(
    'matches Setup and headless without a detected crew, separate reviewer=%s',
    async (separateReviewer) => {
      await withTempDir('explicit-first-run-crew', async (projectDir) => {
        createTestGitRepo(projectDir);
        const detection = {
          cliTools: [cliDetectionFor('unavailable', 'claude-code')],
          providers: [{ provider: 'ollama' as const, available: false, isLocal: true }],
        };
        boundary.detectAll.mockResolvedValue(detection);
        const opts = parse([
          '--planner-command',
          process.execPath,
          '--implementer-command',
          process.execPath,
          '--implementer-model',
          'fixture',
          ...(separateReviewer ? ['--reviewer-command', process.execPath] : []),
        ]);
        expect(selectDefaultCrew(detection)).toBeNull();
        configStore.load(projectDir, workflowOptsToCLIOverrides(opts));
        const { config: setupConfig, diskConfig: setupPersisted } = configStore.get();
        let preparedConfig: Config | undefined;
        const deps: StartDeps = {
          initStores: async () => {},
          renderApp: async () => {},
          runHeadless: async () => {},
          prepareExecution: async (input) => {
            preparedConfig = input.effectiveConfig;
            return { kind: 'failed', error: new Error('Reached preparation') };
          },
        };
        const notice = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          await expect(
            runHeadlessStart({
              deps,
              projectDir,
              feature: 'Explicit crew',
              enrichedFeature: undefined,
              plannerContext: undefined,
              opts,
              mode: 'plain',
            }),
          ).rejects.toThrow('Reached preparation');
          const saved = loadConfig(projectDir).config;
          expect(saved).toEqual(preparedConfig);
          expect(preparedConfig).toEqual(setupConfig);
          expect(saved).toEqual(setupPersisted);
          expect(saved.planner).toMatchObject({ kind: 'shell', command: process.execPath });
          expect(saved.implementer).toMatchObject({ kind: 'shell', command: process.execPath });
          if (separateReviewer)
            expect(saved.reviewer).toMatchObject({ kind: 'shell', command: process.execPath });
          else expect(saved.reviewer).toBeUndefined();
          expect(notice.mock.calls).toEqual([
            ['No config found. Saved a ready crew to .splitbrief/config.yaml.'],
            ['Added .splitbrief/ to .gitignore.'],
          ]);
        } finally {
          notice.mockRestore();
        }
      });
    },
  );

  it('covers every start seat flag and both implementer aliases', () => {
    const flags = addWorkflowOptions(new Command()).options.map((option) => option.long);
    const seatFlags = flags.filter((flag) => roles.some((role) => flag?.startsWith(`--${role}`)));
    expect(seatFlags.sort()).toEqual(
      roles.flatMap((role) => fieldsFor(role).map(([suffix]) => `--${role}${suffix}`)).sort(),
    );
    expect(flags).toContain('--provider');
    expect(flags).toContain('--model');
  });

  const masksPerChunk = 128;
  const fieldSubsetCases = roles.flatMap((role) => {
    const fields = fieldsFor(role);
    const masks = Array.from({ length: 2 ** fields.length }, (_, mask) => mask);
    const chunks = Array.from({ length: Math.ceil(masks.length / masksPerChunk) }, (_, index) => {
      const start = index * masksPerChunk;
      const end = Math.min(start + masksPerChunk, masks.length);
      return { firstMask: start, lastMask: end - 1, masks: masks.slice(start, end) };
    });
    return [true, false].flatMap((claudeReady) =>
      chunks.map((chunk) => ({ role, claudeReady, fields, ...chunk })),
    );
  });

  it.each(fieldSubsetCases)(
    'matches Setup and headless for $role masks $firstMask-$lastMask, Claude ready=$claudeReady',
    async ({ role, claudeReady, fields, masks }) => {
      await withTempDir('seat-override-parity', async (projectDir) => {
        createTestGitRepo(projectDir);
        vi.stubEnv('SEAT_TEST_KEY', 'test-key');
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL | Request) => {
            if (
              !String(input instanceof Request ? input.url : input).startsWith(
                'http://127.0.0.1:12434/',
              )
            )
              throw new Error('Offline default');
            return Response.json({ models: [{ name: 'custom-coder' }] });
          }),
        );
        const detection = {
          cliTools: [
            cliDetectionFor(claudeReady ? 'ready' : 'unavailable', 'claude-code'),
            cliDetectionFor('ready', 'codex'),
          ],
          providers: [{ provider: 'ollama' as const, available: false, isLocal: true }],
        };
        boundary.detectAll.mockResolvedValue(detection);
        const persisted = selectDefaultCrew(detection);
        if (persisted === null) throw new Error('Expected a ready default crew');
        const restoreDiagnostics = installDiagnosticSink(() => {});
        const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          for (const mask of masks) {
            if (existsSync(configPath(projectDir))) unlinkSync(configPath(projectDir));
            const flags = fields.flatMap(([suffix, value], bit) =>
              mask & (1 << bit) ? [`--${role}${suffix}`, value] : [],
            );
            const opts = parse(flags);
            const overrides = workflowOptsToCLIOverrides(opts);
            let setupConfig: Config | undefined;
            let setupError: unknown;
            try {
              configStore.load(projectDir, overrides);
              configStore.setInitialCrew(persisted);
              setupConfig = configStore.get().config ?? undefined;
            } catch (cause) {
              setupError = cause;
            }
            let headlessConfig: Config | undefined;
            let headlessError: unknown;
            try {
              headlessConfig = (await ensureHeadlessConfig({ projectDir, overrides }))?.config;
            } catch (cause) {
              headlessError = cause;
            }
            const label = flags.join(' ') || 'no overrides';
            if (setupError instanceof Error) {
              expect(headlessError, label).toBeInstanceOf(Error);
              expect(headlessError instanceof Error ? headlessError.message : '', label).toBe(
                setupError.message,
              );
              continue;
            }
            if (setupConfig === undefined) throw new Error('Setup did not select a crew');
            const unavailable = await crewAvailability.checkCrewAvailability({
              config: setupConfig,
              detection,
            });
            if (unavailable.length === 0) expect(headlessConfig, label).toEqual(setupConfig);
            else {
              expect(headlessConfig, label).toBeUndefined();
              expect(headlessError instanceof Error ? headlessError.message : '', label).toContain(
                `${unavailable[0]?.label} is unavailable`,
              );
              expect(existsSync(configPath(projectDir)), label).toBe(false);
            }
            if (mask !== 0) {
              const settings = [`--${role}-context-length`, `--${role}-effort`];
              const settingsOnly = flags.every(
                (word, index) => index % 2 === 1 || settings.includes(word),
              );
              const intended = resolveEffectiveConfig({
                base: settingsOnly ? persisted : createDefaultConfig(),
                overrides,
              }).config;
              expect(readActiveRunner({ config: setupConfig, role }), label).toEqual(
                readActiveRunner({ config: intended, role }),
              );
            }
          }
        } finally {
          silence.mockRestore();
          restoreDiagnostics();
        }
      });
    },
  );

  it.each([
    ['--provider', 'codex'],
    ['--model', 'custom-coder'],
    ['--provider', 'codex', '--model', 'custom-coder'],
    ['--provider', 'codex', '--implementer', 'claude-code'],
    ['--implementer', 'claude-code', '--provider', 'codex'],
    ['--model', 'alias-model', '--implementer-model', 'seat-model'],
    ['--implementer-model', 'seat-model', '--model', 'alias-model'],
  ])('preserves implementer alias precedence: %s', (...flags) => {
    const overrides = workflowOptsToCLIOverrides(parse(flags));
    expect(overrides.implementer?.tool).toBe(
      flags.includes('--implementer')
        ? 'claude-code'
        : flags.includes('--provider')
          ? 'codex'
          : undefined,
    );
    expect(overrides.implementer?.model).toBe(
      flags.includes('--implementer-model')
        ? 'seat-model'
        : flags.includes('--model')
          ? 'custom-coder'
          : undefined,
    );
  });
});

describe('a first run that puts an OpenCode storing no credential on BUILD', () => {
  const LOCAL_MODEL = 'ollama/llama3';

  /** The model list OpenCode prints when SPLITBRIEF reads it from the tool. */
  function listEvidence(
    context: Parameters<typeof runnerDiscoveryContextKey>[0],
    models: readonly string[],
  ): RunnerEvidence {
    const contextKey = runnerDiscoveryContextKey(context);
    const testedVersion = CLI_TOOL_CATALOG.opencode.compatibility.testedVersion;
    return {
      runner: { id: 'opencode', kind: 'cli', locality: 'local', enabled: 'enabled' },
      context: { key: contextKey, observedAt: 1, source: 'fresh' },
      installation: 'installed',
      executable: { kind: 'unknown' },
      compatibility: { kind: 'compatible', installedVersion: testedVersion, testedVersion },
      credential: 'absent',
      auth: 'missing',
      endpoint: { kind: 'not-run' },
      catalog: { kind: 'success', value: models.map((id) => ({ id })) },
      modelRun: { kind: 'unknown', selectionId: 'unselected', observedAt: 1, contextKey },
      providerAuth: { kind: 'empty' },
    };
  }

  it.each([
    {
      label: 'its saved model list serves the route',
      saved: [LOCAL_MODEL],
      read: [],
      starts: true,
    },
    {
      label: 'its model list, read from the tool, serves the route',
      read: [LOCAL_MODEL],
      starts: true,
    },
    { label: 'its model list does not serve the route', read: ['lmstudio/qwen3'], starts: false },
  ])('$label', async ({ saved, read, starts }) => {
    await withTempDir('config-only-first-run', async (projectDir) => {
      createTestGitRepo(projectDir);
      boundary.detectAll.mockResolvedValue({
        cliTools: [
          cliDetectionFor('ready', 'claude-code'),
          cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
        ],
        providers: [],
      });
      // A project that holds no config can still hold a saved model list.
      if (saved !== undefined) {
        mkdirSync(join(projectDir, '.splitbrief'));
        await saveRememberedCatalogs(projectDir, [
          {
            tool: 'opencode',
            models: saved.map((id) => ({ id })),
            namesProject: true,
            probedAt: 1,
          },
        ]);
      }
      vi.mocked(detectRunnerEvidence).mockImplementation(async ({ context }) =>
        listEvidence(context, read),
      );
      let prepared: Config | undefined;
      const deps: StartDeps = {
        initStores: async () => {},
        renderApp: async () => {},
        runHeadless: async () => {},
        prepareExecution: async (input) => {
          prepared = input.effectiveConfig;
          return { kind: 'failed', error: new Error('Reached preparation') };
        },
      };
      const notice = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await expect(
          runHeadlessStart({
            deps,
            projectDir,
            feature: 'Local build',
            enrichedFeature: undefined,
            plannerContext: undefined,
            opts: parse(['--implementer', 'opencode', '--implementer-model', LOCAL_MODEL]),
            mode: 'plain',
          }),
        ).rejects.toThrow(starts ? 'Reached preparation' : 'BUILD is unavailable');
      } finally {
        notice.mockRestore();
      }

      expect(existsSync(configPath(projectDir))).toBe(starts);
      expect(prepared?.implementer).toEqual(
        starts ? { kind: 'cli', tool: 'opencode', model: LOCAL_MODEL } : undefined,
      );
    });
  });
});

it('checks a reviewer format against the detected reviewer in Setup and headless', async () => {
  await withTempDir('detected-reviewer-format', async (projectDir) => {
    createTestGitRepo(projectDir);
    const detection = {
      cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
      providers: [],
    };
    boundary.detectAll.mockResolvedValue(detection);
    const detected = selectDefaultCrew(detection);
    if (detected === null) throw new Error('Expected a ready default crew');
    const overrides = workflowOptsToCLIOverrides(
      parse([
        '--planner-command',
        process.execPath,
        '--reviewer-context-length',
        '65536',
        '--reviewer-output-format',
        'text',
      ]),
    );
    const refusal = /--reviewer-output-format.+only applies to shell and agent runners/;

    configStore.load(projectDir, overrides);
    expect.soft(() => configStore.setInitialCrew(detected)).toThrow(refusal);
    await expect.soft(ensureHeadlessConfig({ projectDir, overrides })).rejects.toThrow(refusal);
    expect(existsSync(configPath(projectDir))).toBe(false);
  });
});
