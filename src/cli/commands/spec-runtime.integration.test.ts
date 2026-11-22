import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { loadConfig } from '../../core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { configPath } from '../../core/config/load/document.js';
import { PLAN_FILE, PLAN_JSON_FILE, SPLITBRIEF_DIR, TASKS_FILE } from '../../core/paths.js';
import { CLI_TOOL_CATALOG } from '../../core/runners/cli-tool/catalog.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import {
  createPlannerArtifactAttemptId,
  PlannerArtifactSemanticIdSchema,
} from '../../core/schemas/planner-artifact.js';
import type { Config } from '../../core/schemas/config.js';
import type { AuthFact } from '../../core/discovery/runner-evidence.js';
import type { Planner } from '../../engine/planners/types.js';
import { detectRunnerEvidence } from '../../engine/detection/runner-evidence/detect.js';
import { prepareExecution } from '../../engine/runners/prepare-execution/prepare.js';
import type {
  ArtifactApprovalReview,
  CustomRunnerRuntimePort,
} from '../../engine/runners/types.js';
import { registerSpecCommand } from './spec.js';

const createPlannerMock = vi.fn<(config: Config) => Promise<Planner>>();
const authCases = [
  { auth: 'unknown', warning: 'Claude Code CLI sign-in status is unknown.' },
  { auth: 'timeout', warning: 'Claude Code CLI sign-in check timed out.' },
] as const;
const planOverride = ['--planner', 'claude-code'];
const unusedSeatOverrides = ['--implementer', 'claude-code', '--reviewer', 'claude-code'];

let tmp: string;
let shimDir: string;
let restoreCompatibleCliShim: (() => void) | undefined;
let consoleSpy: ReturnType<typeof vi.spyOn>;
let originalIsTTY: boolean | undefined;

function setStdinIsTTY(value: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, writable: true, configurable: true });
}

beforeEach(() => {
  tmp = realpathSync(createTempDir('spec-command-test'));
  createTestGitRepo(tmp);
  // The configured planner is injected, but the readiness gate still probes
  // the config's CLI tool. Without a shim these assertions depend on whether
  // the developer's own machine is signed in to Claude Code.
  shimDir = createTempDir('spec-runtime-shim');
  restoreCompatibleCliShim = activateCompatibleCliShim(
    installCompatibleCliShim({
      directory: shimDir,
      tool: 'claude-code',
    }),
  );
  consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  originalIsTTY = process.stdin.isTTY;
  createPlannerMock.mockReset();
  createPlannerMock.mockResolvedValue(makePlanner());
});

afterEach(() => {
  restoreCompatibleCliShim?.();
  restoreCompatibleCliShim = undefined;
  cleanupTempDir(shimDir);
  setStdinIsTTY(originalIsTTY);
  if (tmp) cleanupTempDir(tmp);
  consoleSpy.mockRestore();
});

function sessionsRoot(): string {
  return join(tmp, SPLITBRIEF_DIR, 'sessions');
}

function installUnverifiedShim(): void {
  installCompatibleCliShim({ directory: shimDir, tool: 'claude-code', authProbe: 'unverified' });
}

function prepareWithAuth(auth: AuthFact, initialAuth = auth): typeof prepareExecution {
  return (input) => {
    let nextAuth = initialAuth;
    return prepareExecution({
      ...input,
      deps: {
        detectRunnerEvidence: async (options) => {
          const currentAuth = nextAuth;
          nextAuth = auth;
          return { ...(await detectRunnerEvidence(options)), auth: currentAuth };
        },
      },
    });
  };
}

function runSpec(
  flags: string[] = [],
  prepare: typeof prepareExecution = prepareExecution,
): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  registerSpecCommand(program, { createPlanner: createPlannerMock, prepareExecution: prepare });
  return program.parseAsync([
    'node',
    'splitbrief',
    'spec',
    '--project',
    tmp,
    ...flags,
    'add health endpoint',
  ]);
}

function assertPlanArtifacts(): void {
  const sessions = readdirSync(sessionsRoot(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  expect(sessions).toHaveLength(1);
  const [id] = sessions;
  if (id === undefined) throw new Error('spec did not write a session');
  for (const file of [PLAN_JSON_FILE, PLAN_FILE, TASKS_FILE]) {
    expect(existsSync(join(sessionsRoot(), id, file)), file).toBe(true);
  }
}

describe('spec command', () => {
  describe.each(['fresh', 'configured'])('in a %s repo', (repo) => {
    beforeEach(() => {
      installCompatibleCliShim({ directory: shimDir, tool: 'codex' });
      installUnverifiedShim();
      if (repo === 'configured') {
        writeConfig(tmp, makeConfig({ planner: { kind: 'cli', tool: 'codex' } }));
      }
    });

    it.each(authCases)(
      'piped spec with $auth auth takes the advertised opt-in',
      async ({ auth, warning }) => {
        setStdinIsTTY(false);
        const planner = makePlanner();
        createPlannerMock.mockResolvedValue(planner);
        const prepare = auth === 'timeout' ? prepareWithAuth(auth) : prepareExecution;
        const flags = [...planOverride, ...unusedSeatOverrides];

        await expect(runSpec(flags, prepare)).rejects.toMatchObject({ kind: 'cli-error' });
        expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(warning));
        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining('pass --allow-unverified-auth'),
        );
        expect(planner.typedCall).not.toHaveBeenCalled();
        expect(existsSync(sessionsRoot())).toBe(false);

        await runSpec([...flags, '--allow-unverified-auth'], prepare);

        expect(createPlannerMock.mock.calls.map(([config]) => config.planner)).toMatchObject([
          { kind: 'cli', tool: 'claude-code' },
        ]);
        expect(planner.typedCall).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ seat: 'planner' }),
        );
        expect(consoleSpy).toHaveBeenCalledWith('\nPlanning complete.');
        expect(loadConfig(tmp).config.planner).toMatchObject({ kind: 'cli', tool: 'codex' });
        assertPlanArtifacts();
      },
    );

    it.each(
      authCases.flatMap((testCase) =>
        [false, true].flatMap((optIn) =>
          [false, true].map((retry) => ({ ...testCase, optIn, retry })),
        ),
      ),
    )(
      'terminal spec warns once before calling PLAN with $auth auth (retry: $retry, opt-in: $optIn)',
      async ({ auth, warning, optIn, retry }) => {
        setStdinIsTTY(true);
        const planner = makePlanner();
        createPlannerMock.mockResolvedValue(planner);
        const flags = optIn ? [...planOverride, '--allow-unverified-auth'] : planOverride;
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        try {
          const prepare = retry
            ? prepareWithAuth(auth, 'missing')
            : auth === 'timeout'
              ? prepareWithAuth(auth)
              : prepareExecution;
          await runSpec(flags, prepare);
          const signInWrites = stderr.mock.calls.flatMap(([line], index) =>
            String(line).includes('sign-in')
              ? [{ line: String(line), order: stderr.mock.invocationCallOrder[index] }]
              : [],
          );
          expect(signInWrites.map(({ line }) => line)).toEqual([expect.stringContaining(warning)]);
          expect(signInWrites[0]?.line).not.toContain('confirmed it on a second check');
          const [firstPlanCall] = vi.mocked(planner.typedCall).mock.invocationCallOrder;
          if (firstPlanCall === undefined) throw new Error('spec did not call PLAN');
          expect(signInWrites[0]?.order).toBeLessThan(firstPlanCall);
        } finally {
          stderr.mockRestore();
        }
        expect(consoleSpy).toHaveBeenCalledWith('\nPlanning complete.');
        assertPlanArtifacts();
      },
    );

    it.each(['verified', 'not-required'] as const)(
      'terminal spec with %s auth and unavailable BUILD and REVIEW needs no warning',
      async (auth) => {
        setStdinIsTTY(true);
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        try {
          await runSpec(
            unusedSeatOverrides,
            auth === 'not-required' ? prepareWithAuth(auth) : prepareExecution,
          );
          expect(stderr.mock.calls.map(([line]) => String(line)).join('')).not.toMatch(
            /sign-in (status is unknown|check timed out)/,
          );
        } finally {
          stderr.mockRestore();
        }
        expect(consoleSpy).toHaveBeenCalledWith('\nPlanning complete.');
        assertPlanArtifacts();
      },
    );
  });

  it('fresh spec needs a ready crew to save even with the opt-in', async () => {
    setStdinIsTTY(false);
    installUnverifiedShim();
    await expect(runSpec([...planOverride, '--allow-unverified-auth'])).rejects.toMatchObject({
      kind: 'cli-error',
      message: expect.stringContaining('No config found and no ready crew is available.'),
    });
    expect(createPlannerMock).not.toHaveBeenCalled();
    expect(existsSync(configPath(tmp))).toBe(false);
  });

  it('verified headless spec needs no override', async () => {
    setStdinIsTTY(false);
    writeConfig(tmp, makeConfig());

    await runSpec();

    expect(consoleSpy).toHaveBeenCalledWith('\nPlanning complete.');
    assertPlanArtifacts();
  });

  it.each([
    ['signed-out', 'is not signed in'],
    ['missing', 'is not installed'],
    ['incompatible', 'version is not compatible'],
    ['version timeout', 'version check timed out'],
  ] as const)('%s CLI stays blocked with the flag', async (failure, message) => {
    setStdinIsTTY(false);
    writeConfig(tmp, makeConfig());
    const executable = join(shimDir, 'claude');
    if (failure === 'signed-out') {
      const shim = readFileSync(executable, 'utf8').replace(
        "printf 'authenticated\\n'",
        "printf 'not signed in\\n'",
      );
      writeFileSync(executable, shim);
    } else if (failure === 'missing') {
      rmSync(executable);
    } else if (failure === 'incompatible') {
      installCompatibleCliShim({ directory: shimDir, tool: 'claude-code', version: '0.1.0' });
    }
    const prepare: typeof prepareExecution = (input) =>
      failure !== 'version timeout'
        ? prepareExecution(input)
        : prepareExecution({
            ...input,
            deps: {
              detectRunnerEvidence: async (options) => {
                const evidence = await detectRunnerEvidence(options);
                return {
                  ...evidence,
                  compatibility: {
                    kind: 'timeout',
                    installedVersion: null,
                    testedVersion: CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion,
                  },
                };
              },
            },
          });

    await expect(runSpec(['--allow-unverified-auth'], prepare)).rejects.toMatchObject({
      kind: 'cli-error',
    });
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(createPlannerMock).not.toHaveBeenCalled();
    expect(existsSync(sessionsRoot())).toBe(false);
  });

  it('spec prepares only its configured planner before session creation', async () => {
    setStdinIsTTY(false);
    let gates: readonly unknown[] = [];
    const program = new Command();
    program.exitOverride();
    registerSpecCommand(program, {
      createPlanner: async (config, options) => {
        gates = options.gates;
        return createPlannerMock(config);
      },
    });

    await program.parseAsync([
      'node',
      'splitbrief',
      'spec',
      '--project',
      tmp,
      '--allow-hooks',
      'prepare planner only',
    ]);

    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ slot: { role: 'planner' } });
    expect(readdirSync(sessionsRoot())).toHaveLength(1);
  });

  it('composes an interactive custom-runner runtime after creating the standalone session', async () => {
    setStdinIsTTY(true);
    let runtime: CustomRunnerRuntimePort | undefined;
    const disclosures: string[] = [];
    let reviewedArtifact: ArtifactApprovalReview | undefined;
    const program = new Command();
    program.exitOverride();
    registerSpecCommand(program, {
      createPlanner: async (config, options) => {
        runtime = options.customRuntime;
        return createPlannerMock(config);
      },
      promptCustomRunnerDisclosure: async ({ request }) => {
        disclosures.push(request.actionDescription);
        return {
          decision: 'confirm',
          phrase: 'I confirm',
          reason: 'I reviewed the configured runner.',
        };
      },
      promptCustomRunnerArtifactApproval: async (review) => {
        reviewedArtifact = review;
        return { approved: true };
      },
    });

    await program.parseAsync([
      'node',
      'splitbrief',
      'spec',
      '--project',
      tmp,
      '--allow-hooks',
      'add health endpoint',
    ]);

    if (runtime === undefined) throw new Error('expected standalone custom runner runtime');
    const onTieredApproval = runtime.admission.onTieredApproval;
    if (onTieredApproval === undefined) throw new Error('expected interactive disclosure callback');
    const disclosure = await onTieredApproval({
      tier: 'confirm',
      actionClass: 'runner_trust',
      actionDescription: 'Review configured runner disclosure',
      phase: 'planning',
    });
    const stage = await runtime.createStage(tmp, 'planner');
    try {
      const attemptId = createPlannerArtifactAttemptId();
      const relativePath = `.splitbrief-runner/output/${attemptId}/result`;
      const review = await runtime.beginDeclaredArtifactReview({
        stagedProjectDir: stage.projectDir,
        callId: 'call-1',
        declaredRedactionValues: [],
        provenance: {
          semanticId: PlannerArtifactSemanticIdSchema.parse('interactive-runtime-artifact'),
          programId: null,
          batchId: null,
          attemptId,
          transport: {
            kind: 'declared-file',
            lease: { leaseId: attemptId, attemptId, relativePath },
          },
          maxBytes: 96 * 1_024,
          relativePath,
        },
      });
      try {
        writeFileSync(join(stage.projectDir, relativePath), 'interactive result');
        expect(await review.reviewAfterChild()).toBe('interactive result');
      } finally {
        await review.dispose();
      }
    } finally {
      stage.cleanup();
      await runtime.cleanupStaleArtifactReviews();
    }

    expect(readdirSync(sessionsRoot())).toContain(runtime.sessionId);
    expect(runtime.authorizationProjectDir).toBe(tmp);
    expect(runtime.admission).toMatchObject({
      interaction: 'interactive',
      allowRepoRunners: false,
    });
    expect(disclosure).toMatchObject({ decision: 'confirm', phrase: 'I confirm' });
    expect(disclosures).toEqual(['Review configured runner disclosure']);
    expect(reviewedArtifact).toEqual({
      label: 'Custom planner artifact',
      text: 'interactive result',
    });
    expect(reviewedArtifact).not.toHaveProperty('filePath');
  });

  it('uses headless custom-runner admission and explicit repo-runner grant without prompts', async () => {
    setStdinIsTTY(false);
    let runtime: CustomRunnerRuntimePort | undefined;
    const program = new Command();
    program.exitOverride();
    registerSpecCommand(program, {
      createPlanner: async (config, options) => {
        runtime = options.customRuntime;
        return createPlannerMock(config);
      },
      promptCustomRunnerDisclosure: async () => {
        throw new Error('headless standalone spec must not prompt for disclosure');
      },
      promptCustomRunnerArtifactApproval: async () => {
        throw new Error('headless standalone spec must not prompt for artifact approval');
      },
    });

    await program.parseAsync([
      'node',
      'splitbrief',
      'spec',
      '--project',
      tmp,
      '--allow-hooks',
      '--allow-repo-runners',
      'add health endpoint',
    ]);

    if (runtime === undefined) throw new Error('expected standalone custom runner runtime');
    expect(runtime.admission).toMatchObject({ interaction: 'headless', allowRepoRunners: true });
    expect(runtime.admission.onTieredApproval).toBeUndefined();
    const stage = await runtime.createStage(tmp, 'planner');
    try {
      const attemptId = createPlannerArtifactAttemptId();
      const relativePath = `.splitbrief-runner/output/${attemptId}/result`;
      const review = await runtime.beginDeclaredArtifactReview({
        stagedProjectDir: stage.projectDir,
        callId: 'call-2',
        declaredRedactionValues: [],
        provenance: {
          semanticId: PlannerArtifactSemanticIdSchema.parse('headless-runtime-artifact'),
          programId: null,
          batchId: null,
          attemptId,
          transport: {
            kind: 'declared-file',
            lease: { leaseId: attemptId, attemptId, relativePath },
          },
          maxBytes: 96 * 1_024,
          relativePath,
        },
      });
      try {
        writeFileSync(join(stage.projectDir, relativePath), 'headless result');
        await expect(review.reviewAfterChild()).resolves.toBe('headless result');
      } finally {
        await review.dispose();
      }
    } finally {
      stage.cleanup();
      await runtime.cleanupStaleArtifactReviews();
    }
  });
});
