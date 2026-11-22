import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  CODEX_VERSION_LINES,
  installToolShim,
  signInCodexShim,
} from '#testing/helpers/tool-shim.js';
import type { ReadinessReport } from '../../../core/readiness/types.js';
import { createProductionDetectionDeps } from '../../detection/deps.js';
import { createDetectionService } from '../../detection/service/create.js';
import { detectRunnerEvidence } from '../../detection/runner-evidence/detect.js';
import { collectRunnerAdmissionChecks, prepareExecution } from './prepare.js';
import type { PrepareExecutionDependencies } from './types.js';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createImplementerSeat } from '../../orchestrator/run/init/seats.js';
import { createEventBus } from '../../events/bus.js';
import { createCustomRunnerRuntime } from '../custom/runtime.js';

const tempDirs: string[] = [];

// A signed-in Codex host, so every seat is refused on its version and never waits on a sign-in retry.
beforeEach(() => {
  const home = tempDir('prepare-execution-home');
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'auth.json'), '{"tokens":{}}\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('OPENAI_API_KEY', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const directory of tempDirs.splice(0)) cleanupTempDir(directory);
});

function tempDir(prefix: string): string {
  const directory = createTempDir(prefix);
  tempDirs.push(directory);
  return directory;
}

/**
 * A signed-in `codex` whose `--version` never answers: each check logs its argv to `argvLog`, and
 * each version check creates `started`, then holds.
 */
function hungVersionCodex(probeDir: string, argvLog: string, started: string) {
  return installToolShim(
    probeDir,
    'codex',
    signInCodexShim({
      argvLog,
      versionLines: [`: > ${JSON.stringify(started)}`, 'exec tail -f /dev/null'],
    }),
  );
}

function readyReport(projectDir: string): ReadinessReport {
  return {
    generatedAt: '2026-11-03T00:00:00.000Z',
    projectDir,
    status: 'ready',
    counts: { ok: 1, info: 0, warning: 0, blocker: 0 },
    nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
    sections: [
      {
        id: 'runners',
        title: 'Runners',
        checks: [{ id: 'runners.configured', severity: 'ok', summary: 'Configured' }],
      },
    ],
    metadata: {},
  };
}

/**
 * Fires each probe deadline once the hung child has said it started, until the preparation ends.
 * The clock moves only on those deadlines, so the elapsed fake time is the time the start waited.
 */
async function expireVersionDeadlines<T>(pending: Promise<T>, started: string): Promise<T> {
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  while (!settled) {
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (!settled && !existsSync(started)) return;
        clearInterval(poll);
        resolve();
      }, 5);
    });
    if (settled) break;
    rmSync(started);
    await vi.advanceTimersToNextTimerAsync();
  }
  return pending;
}

describe('runner admission after discovery', () => {
  it.each(['start', 'spec', 'resume'] as const)(
    'discovery cannot authorize %s after the executable changes',
    async (entry) => {
      const projectDir = tempDir('prepare-presentation-project');
      const bin = tempDir('prepare-presentation-bin');
      const argvLog = join(bin, 'argv.log');
      await installToolShim(
        bin,
        'codex',
        signInCodexShim({ argvLog, versionLines: CODEX_VERSION_LINES }),
      );
      vi.stubEnv('PATH', bin);
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'));
      const seat = { kind: 'cli', tool: 'codex', model: 'model-a' } as const;
      const config = makeConfig({ planner: seat, implementer: seat, reviewer: seat });
      const service = createDetectionService();
      try {
        const discovered = await service.loadDetection({
          projectDir,
          deps: createProductionDetectionDeps({ config, projectDir }),
        });
        expect(
          detectionPresentation(discovered.cliTools.find((row) => row.tool === 'codex'))?.diagnostic
            .state,
        ).toBe('ready');

        await installToolShim(
          bin,
          'codex',
          signInCodexShim({
            argvLog,
            versionLines: ["printf '%s\\n' 'codex-cli 0.1.0'", 'exit 0'],
          }),
        );
        writeFileSync(argvLog, '');
        const common = {
          feature: 'refuse a replaced executable',
          effectiveConfig: config,
          configWarnings: [],
          signal: new AbortController().signal,
          deps: { collectReadiness: async () => ({ report: readyReport(projectDir), config }) },
        };
        const policy = {
          interaction: 'headless',
          unverifiedAuth: 'denied',
          allowRepoRunners: false,
          allowHooks: true,
        } as const;
        const result =
          entry === 'resume'
            ? await prepareExecution({
                ...common,
                existingSession: { projectDir, sessionId: 'retained-session' },
                policy: { ...policy, purpose: 'resume' },
              })
            : await prepareExecution({
                ...common,
                projectDir,
                policy: { ...policy, purpose: entry === 'start' ? 'new-workflow' : 'spec' },
              });

        expect(result.kind).toBe('blocked');
        const calls = readFileSync(argvLog, 'utf8').trim().split('\n');
        expect(calls.filter((argv) => argv === '--version')).toHaveLength(1);
        expect(calls.every((argv) => argv === '--version' || argv === 'login status')).toBe(true);
      } finally {
        await service.shutdown();
        fetch.mockRestore();
      }
    },
  );

  it.each(['missing', 'cancelled', 'timeout'] as const)(
    'discovery cannot authorize start when the current tool is %s',
    async (reason) => {
      const projectDir = tempDir('prepare-current-tool');
      const bin = tempDir('prepare-current-tool-bin');
      const argvLog = join(bin, 'argv.log');
      const started = join(bin, 'started');
      await installToolShim(
        bin,
        'codex',
        signInCodexShim({ argvLog, versionLines: CODEX_VERSION_LINES }),
      );
      vi.stubEnv('PATH', bin);
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'));
      const seat = { kind: 'cli', tool: 'codex', model: 'model-a' } as const;
      const config = makeConfig({ planner: seat, implementer: seat, reviewer: seat });
      const service = createDetectionService();
      const controller = new AbortController();
      try {
        const discovered = await service.loadDetection({
          projectDir,
          deps: createProductionDetectionDeps({ config, projectDir }),
        });
        expect(
          detectionPresentation(discovered.cliTools.find((row) => row.tool === 'codex'))?.diagnostic
            .state,
        ).toBe('ready');
        if (reason === 'missing') rmSync(join(bin, 'codex'));
        else await hungVersionCodex(bin, argvLog, started);
        writeFileSync(argvLog, '');
        if (reason === 'timeout')
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

        const pending = prepareExecution({
          feature: 'require the current executable',
          projectDir,
          effectiveConfig: config,
          configWarnings: [],
          signal: controller.signal,
          policy: {
            purpose: 'new-workflow',
            interaction: 'headless',
            unverifiedAuth: 'denied',
            allowRepoRunners: false,
            allowHooks: true,
          },
          deps: { collectReadiness: async () => ({ report: readyReport(projectDir), config }) },
        });
        if (reason === 'cancelled') {
          await vi.waitFor(() => expect(existsSync(started)).toBe(true));
          controller.abort();
        }
        const result =
          reason === 'timeout' ? await expireVersionDeadlines(pending, started) : await pending;
        expect(result.kind).toBe(reason === 'cancelled' ? 'aborted' : 'blocked');
        const calls = readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean);
        expect(calls.filter((argv) => argv === '--version')).toHaveLength(
          reason === 'missing' ? 0 : 1,
        );
        expect(
          calls.every(
            (argv) => argv === '--version' || (reason === 'timeout' && argv === 'login status'),
          ),
        ).toBe(true);
      } finally {
        controller.abort();
        await service.shutdown();
        fetch.mockRestore();
      }
    },
    30_000,
  );
});

describe('three seats on one CLI whose --version hangs', () => {
  const seat = { kind: 'cli', tool: 'codex', model: 'gpt-6-mini' } as const;

  it.each(['start', 'doctor'] as const)(
    'the %s check waits one probe deadline and spawns the version check once',
    async (entry) => {
      const projectDir = tempDir('prepare-execution-project');
      const probeDir = tempDir('prepare-execution-probe');
      const argvLog = join(probeDir, 'argv.log');
      const started = join(probeDir, 'version-started');
      const executable = await hungVersionCodex(probeDir, argvLog, started);
      const config = makeConfig({ planner: seat, implementer: seat, reviewer: seat });
      const deps: Partial<PrepareExecutionDependencies> = {
        detectRunnerEvidence: (options) =>
          detectRunnerEvidence({
            ...options,
            resolveExecutable: async () => executable,
          }),
        collectReadiness: async () => ({ report: readyReport(projectDir), config }),
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const armedAt = Date.now();

      const checks =
        entry === 'start'
          ? await expireVersionDeadlines(
              prepareExecution({
                feature: 'hung version',
                projectDir,
                effectiveConfig: config,
                configWarnings: [],
                signal: new AbortController().signal,
                policy: {
                  purpose: 'new-workflow',
                  interaction: 'headless',
                  unverifiedAuth: 'denied',
                  allowRepoRunners: false,
                  allowHooks: true,
                },
                deps,
              }),
              started,
            ).then((outcome) =>
              'report' in outcome && outcome.report
                ? outcome.report.sections.flatMap((section) => section.checks)
                : [],
            )
          : await expireVersionDeadlines(
              collectRunnerAdmissionChecks({
                projectDir,
                config,
                interaction: 'headless',
                routeCatalogs: new Map(),
                deps,
              }),
              started,
            );

      expect(
        readFileSync(argvLog, 'utf8')
          .split('\n')
          .filter((line) => line === '--version'),
      ).toHaveLength(1);
      expect(Date.now() - armedAt).toBe(60_000);
      expect(checks).toContainEqual(
        expect.objectContaining({
          summary: 'PLAN, BUILD and REVIEW cannot start with OpenAI Codex CLI.',
        }),
      );
    },
    30_000,
  );
});

describe('a CLI tool written over in place during a run', () => {
  const seat = { kind: 'cli', tool: 'codex', model: 'gpt-6-mini' } as const;

  function codexRelease(directory: string, version: string) {
    return installCompatibleCliShim({
      directory,
      tool: 'codex',
      version,
      invocation: {
        stdoutLines: [
          JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: `built by ${version}` },
          }),
          JSON.stringify({ type: 'turn.completed' }),
        ],
      },
    });
  }

  /** Prepares a run whose every seat is the Codex release on PATH, and builds its BUILD seat. */
  async function preparedBuildSeat(projectDir: string) {
    const config = makeConfig({ planner: seat, implementer: seat, reviewer: seat });
    const outcome = await prepareExecution({
      feature: 'rewrite in place',
      projectDir,
      effectiveConfig: config,
      configWarnings: [],
      signal: new AbortController().signal,
      policy: {
        purpose: 'new-workflow',
        interaction: 'headless',
        unverifiedAuth: 'denied',
        allowRepoRunners: false,
        allowHooks: true,
      },
      deps: { collectReadiness: async () => ({ report: readyReport(projectDir), config }) },
    });
    if (outcome.kind !== 'prepared') {
      throw new Error(`Preparation did not admit the seats: ${JSON.stringify(outcome)}`);
    }
    const { implementer } = await createImplementerSeat({
      config: outcome.execution.config,
      prepared: outcome.execution,
      customRuntime: createCustomRunnerRuntime({
        projectDir,
        sessionId: 'rewrite-in-place',
        sweepStaleReviews: false,
        admission: { interaction: 'headless', allowRepoRunners: false },
        onArtifactApproval: async () => ({ approved: true as const }),
      }),
      signal: undefined,
      bus: createEventBus(),
      injectedImplementer: undefined,
    });
    return {
      build: () =>
        implementer.implement({
          task: makeTask(),
          projectDir,
          config: outcome.execution.config,
          context: { name: 'rewrite-in-place', dir: projectDir },
          onOutput: () => {},
          allowNoChange: true,
        }),
    };
  }

  it('BUILD checks a newer release written over the admitted file and finishes the call on it', async () => {
    const projectDir = tempDir('rewrite-in-place-project');
    createTestGitRepo(projectDir);
    const binDir = tempDir('rewrite-in-place-bin');
    const restoreShim = activateCompatibleCliShim(codexRelease(binDir, '0.40.0'));
    try {
      const { build } = await preparedBuildSeat(projectDir);
      expect(await build()).toMatchObject({ success: true, output: 'built by 0.40.0' });

      codexRelease(binDir, '0.41.0');
      const result = await build();

      expect(result.error).toBeUndefined();
      expect(result).toMatchObject({ success: true, output: 'built by 0.41.0' });
    } finally {
      restoreShim();
    }
  });

  it('BUILD stops on a check failure when the release written over the admitted file is too old', async () => {
    const projectDir = tempDir('rewrite-too-old-project');
    createTestGitRepo(projectDir);
    const binDir = tempDir('rewrite-too-old-bin');
    const restoreShim = activateCompatibleCliShim(codexRelease(binDir, '0.40.0'));
    try {
      const { build } = await preparedBuildSeat(projectDir);

      codexRelease(binDir, '0.0.1');
      const result = await build();

      expect(result).toMatchObject({
        success: false,
        outcome: 'runner-check-failed',
        error: expect.stringContaining('OpenAI Codex CLI version is not compatible.'),
      });
    } finally {
      restoreShim();
    }
  });
});
