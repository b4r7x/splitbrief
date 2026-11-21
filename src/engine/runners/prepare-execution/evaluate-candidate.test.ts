import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { settleUnderFakeTimers } from '#testing/helpers/fake-timers.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { CliExecutableReceiptSchema } from '../../../core/discovery/detection/executable.js';
import type { AuthFact, RunnerEvidence } from '../../../core/discovery/runner-evidence.js';
import { READINESS_DIAGNOSTIC_REMEDIATION } from '../../../core/readiness/json.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { Config } from '../../../core/schemas/config.js';
import { cliAuthRemediation } from '../../../core/readiness/cli-remediation.js';
import { runnerDiscoveryContextKey } from '../../detection/context-key.js';
import { getSplitbriefPath } from '../../../core/paths.js';
import { saveDetectionCache } from '../../detection/cache/store.js';
import { evaluateCandidate } from './evaluate-candidate.js';
import type { RunnerCandidate } from './runner-candidates.js';
import type { PreparationContext, PrepareExecutionDependencies } from './types.js';

const executable = CliExecutableReceiptSchema.parse({
  path: '/usr/local/bin/codex',
  fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
  executableIdentity: {
    canonicalPath: '/usr/local/bin/codex',
    realPath: '/usr/local/bin/codex',
    platformFileId: '1:2',
    fingerprint: `1:2:3:4:sha256:${'a'.repeat(64)}`,
    resolvedAt: 1,
  },
});

const tempDirs: string[] = [];
const hostPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const directory of tempDirs.splice(0)) cleanupTempDir(directory);
});

function tempDir(prefix: string): string {
  const directory = createTempDir(prefix);
  tempDirs.push(directory);
  return directory;
}

/** A host whose only state is what a test writes into it. */
function stubHome(): string {
  const home = tempDir('evaluate-candidate-home');
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', join(home, '.codex'));
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
  vi.stubEnv('XDG_STATE_HOME', join(home, '.local', 'state'));
  return home;
}

function writeHostFile(home: string, relative: string, contents: string): string {
  const path = join(home, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf8');
  return path;
}

function evidence(
  discoveryContext: Parameters<typeof runnerDiscoveryContextKey>[0],
  auth: AuthFact = 'verified',
): RunnerEvidence {
  const key = runnerDiscoveryContextKey(discoveryContext);
  const testedVersion = CLI_TOOL_CATALOG.codex.compatibility.testedVersion;
  return {
    runner: { id: 'codex', kind: 'cli', locality: 'local', enabled: 'enabled' },
    context: { key, observedAt: 1, source: 'fresh' },
    installation: 'installed',
    executable: { kind: 'trusted', identity: executable.executableIdentity },
    compatibility: { kind: 'compatible', installedVersion: testedVersion, testedVersion },
    credential: 'present',
    auth,
    endpoint: { kind: 'not-run' },
    catalog: { kind: 'not-run' },
    modelRun: {
      kind: 'unknown',
      selectionId: discoveryContext.model ?? 'unselected',
      observedAt: 1,
      contextKey: key,
    },
  };
}

function notCalled(name: string): () => never {
  return () => {
    throw new Error(`${name} is not part of candidate evaluation`);
  };
}

function preparationContext(
  config: Config,
  detectRunnerEvidence: PrepareExecutionDependencies['detectRunnerEvidence'],
): PreparationContext {
  return {
    projectDir: tempDir('evaluate-candidate-project'),
    config,
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      unverifiedAuth: 'denied',
      allowRepoRunners: false,
      allowHooks: true,
    },
    preparationId: 'preparation-1',
    signal: new AbortController().signal,
    nativeTrustViolations: new Set(),
    routeCatalogs: new Map(),
    versionProbes: new Map(),
    deps: {
      detectRunnerEvidence,
      collectReadiness: notCalled('collectReadiness'),
      collectArgVectorPreflightChecks: notCalled('collectArgVectorPreflightChecks'),
      probeRunnerAvailability: notCalled('probeRunnerAvailability'),
      prepareCustomRunnerAdmission: notCalled('prepareCustomRunnerAdmission'),
      resolveCliExecutableAliases: notCalled('resolveCliExecutableAliases'),
      prepareNewSession: notCalled('prepareNewSession'),
      createActiveSessionReceipt: notCalled('createActiveSessionReceipt'),
      newPreparationId: () => 'preparation-1',
    },
  };
}

function plannerSeat(model: string): { config: Config; candidate: RunnerCandidate } {
  const config = makeConfig({ planner: { kind: 'cli', tool: 'codex', model } });
  return {
    config,
    candidate: { slot: { role: 'planner' }, runner: config.planner, trustLabel: 'planner' },
  };
}

describe('evaluateCandidate policy denial remediation', () => {
  it.each([
    { platform: 'linux', tool: 'antigravity', unsupported: true },
    { platform: 'darwin', tool: 'antigravity', unsupported: false },
    { platform: 'linux', tool: 'codex', unsupported: false },
  ] as const)('gives the platform or policy remedy for $tool on $platform', async (scenario) => {
    Object.defineProperty(process, 'platform', { value: scenario.platform, configurable: true });
    const config = makeConfig({ planner: { kind: 'cli', tool: scenario.tool } });
    const candidate: RunnerCandidate = {
      slot: { role: 'planner' },
      runner: config.planner,
      trustLabel: 'planner',
    };
    const detect: PrepareExecutionDependencies['detectRunnerEvidence'] = async ({ context }) => ({
      ...evidence(context, 'policy-denied'),
      runner: { id: scenario.tool, kind: 'cli', locality: 'local', enabled: 'enabled' },
    });

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      diagnosticState: 'auth-policy-denied',
      fix: scenario.unsupported
        ? cliAuthRemediation(scenario.tool, 'doctor')
        : READINESS_DIAGNOSTIC_REMEDIATION['auth-policy-denied'],
    });
  });
});

describe('evaluateCandidate on a sign-in check that timed out', () => {
  it('blocks a headless start as unverified sign-in and names --allow-unverified-auth', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const detect = vi.fn<PrepareExecutionDependencies['detectRunnerEvidence']>(
      async ({ context }) => evidence(context, 'timeout'),
    );

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(detect).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      details: ['OpenAI Codex CLI sign-in check timed out.'],
      diagnosticState: 'auth-timeout',
      fix: 'Run SPLITBRIEF in a terminal to review the sign-in warning, or pass --allow-unverified-auth to start without confirming sign-in.',
      runnerCause: { tool: 'codex', cause: 'auth-timeout' },
    });
  });
});

describe('evaluateCandidate on a version check that timed out', () => {
  it('blocks the start and tells the user to run the version check in a terminal', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const testedVersion = CLI_TOOL_CATALOG.codex.compatibility.testedVersion;
    const detect: PrepareExecutionDependencies['detectRunnerEvidence'] = async ({ context }) => ({
      ...evidence(context),
      compatibility: { kind: 'timeout', installedVersion: null, testedVersion },
    });

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      details: ['OpenAI Codex CLI version check timed out.'],
      diagnosticState: 'version-timeout',
      fix: 'Run `codex --version` in a terminal and wait for it to finish, then run `splitbrief doctor` again.',
      runnerCause: { tool: 'codex', cause: 'version-timeout', seats: ['PLAN'] },
    });
  });
});

describe('evaluateCandidate on a repo-local command without the grant', () => {
  it.each([
    {
      purpose: 'new-workflow',
      fix: 'Use a system-installed command, or start the run from the command line with `splitbrief start --allow-repo-runners`.',
    },
    {
      purpose: 'resume',
      fix: 'Use a system-installed command, or continue the run from the command line with `splitbrief continue --allow-repo-runners`.',
    },
    {
      purpose: 'spec',
      fix: 'Use a system-installed command, or run `splitbrief spec --allow-repo-runners`.',
    },
    {
      purpose: 'review',
      fix: 'Use a system-installed command, or run `splitbrief review --allow-repo-runners`.',
    },
  ] as const)('names the command that grants it for $purpose', async ({ purpose, fix }) => {
    const config = makeConfig({ planner: { kind: 'shell', command: './scripts/planner' } });
    const candidate: RunnerCandidate = {
      slot: { role: 'planner' },
      runner: config.planner,
      trustLabel: 'planner',
    };
    const base = preparationContext(config, notCalled('detectRunnerEvidence'));
    const context: PreparationContext = {
      ...base,
      policy: { ...base.policy, purpose },
      nativeTrustViolations: new Set(['planner']),
    };

    const result = await evaluateCandidate(candidate, context);

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      details: ['Configured command is outside the current trust policy.'],
      fix,
    });
  });
});

describe('evaluateCandidate observes host models for an automatic seat', () => {
  it('host A is identified only as a host observation', async () => {
    const home = stubHome();
    const source = writeHostFile(home, '.codex/config.toml', 'model = "gpt-6-astra"');
    const { config, candidate } = plannerSeat('auto');

    const result = await evaluateCandidate(
      candidate,
      preparationContext(config, async ({ context }) => evidence(context)),
    );

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.gate).not.toHaveProperty('effectiveModel');
    expect(result.check.severity).toBe('ok');
    expect(result.check.details).toEqual([`Host model gpt-6-astra (from ${source})`]);
  });

  it('an unreadable host file leaves auto callable', async () => {
    const home = stubHome();
    mkdirSync(join(home, '.codex', 'config.toml'), { recursive: true });
    const { config, candidate } = plannerSeat('auto');

    const result = await evaluateCandidate(
      candidate,
      preparationContext(config, async ({ context }) => evidence(context)),
    );

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.gate).not.toHaveProperty('effectiveModel');
    expect(result.check.details?.join(' ') ?? '').not.toContain(' → ');
  });

  it('leaves an explicitly configured model alone', async () => {
    const home = stubHome();
    writeHostFile(home, '.codex/config.toml', 'model = "gpt-6-astra"');
    const { config, candidate } = plannerSeat('gpt-6-mini');

    const result = await evaluateCandidate(
      candidate,
      preparationContext(config, async ({ context }) => evidence(context)),
    );

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.gate).not.toHaveProperty('effectiveModel');
    expect(result.check.severity).toBe('ok');
  });
});

describe('evaluateCandidate retries a transient session denial', () => {
  it('admits the seat when the second probe finds the session', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const answers: AuthFact[] = ['missing', 'verified'];
    const probe: PrepareExecutionDependencies['detectRunnerEvidence'] = async ({ context }) =>
      evidence(context, answers.shift() ?? 'verified');
    const detect = vi.fn(probe);

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(detect).toHaveBeenCalledTimes(2);
    expect(result.kind).toBe('admitted');
    expect(result.check.severity).toBe('warning');
    expect(result.check.metadata?.warnings).toEqual(['readiness_probe_retried']);
    expect(result.check.details).toContain(
      'OpenAI Codex CLI reported no sign-in at first and confirmed it on a second check.',
    );
  });

  it.each(['unknown', 'timeout', 'not-required'] as const)(
    'admits a retry with %s auth without confirming sign-in',
    async (auth) => {
      stubHome();
      const { config, candidate } = plannerSeat('gpt-6-mini');
      const detect = vi
        .fn<PrepareExecutionDependencies['detectRunnerEvidence']>(async ({ context }) =>
          evidence(context, auth),
        )
        .mockImplementationOnce(async ({ context }) => evidence(context, 'missing'));
      const base = preparationContext(config, detect);

      vi.useFakeTimers();
      const result = await settleUnderFakeTimers(
        evaluateCandidate(candidate, {
          ...base,
          policy: { ...base.policy, unverifiedAuth: 'allowed' },
        }),
      );

      expect(result.kind).toBe('admitted');
      expect(result.check.severity).toBe('ok');
      expect(result.check.metadata).not.toHaveProperty('warnings');
    },
  );

  it('blocks when the second probe agrees, and gives the sign-in action', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const probe: PrepareExecutionDependencies['detectRunnerEvidence'] = async ({ context }) =>
      evidence(context, 'missing');
    const detect = vi.fn(probe);

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(detect).toHaveBeenCalledTimes(2);
    expect(result.kind).toBe('blocked');
    expect(result.check.severity).toBe('blocker');
    expect(result.check.fix).toBe(
      'SPLITBRIEF looks for the OpenAI Codex CLI session in its session files. Sign in to OpenAI Codex CLI, then run `splitbrief doctor` again.',
    );
  });

  it('blocks when policy denies sign-in on the second probe', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const detect = vi
      .fn<PrepareExecutionDependencies['detectRunnerEvidence']>(async ({ context }) =>
        evidence(context, 'policy-denied'),
      )
      .mockImplementationOnce(async ({ context }) => evidence(context, 'missing'));

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, detect)),
    );

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      diagnosticState: 'auth-policy-denied',
    });
  });

  it('cancels preparation when aborted during the second probe', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const controller = new AbortController();
    const detect = vi
      .fn<PrepareExecutionDependencies['detectRunnerEvidence']>(async ({ context }) => {
        controller.abort();
        return evidence(context, 'verified');
      })
      .mockImplementationOnce(async ({ context }) => evidence(context, 'missing'));

    vi.useFakeTimers();
    const result = evaluateCandidate(candidate, {
      ...preparationContext(config, detect),
      signal: controller.signal,
    });

    await expect(settleUnderFakeTimers(result)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('blocks a Codex sign-in kept in the system keyring, and names how to move it', async () => {
    stubHome();
    const { config, candidate } = plannerSeat('gpt-6-mini');
    const probe: PrepareExecutionDependencies['detectRunnerEvidence'] = async ({ context }) =>
      evidence(context, 'keyring');

    vi.useFakeTimers();
    const result = await settleUnderFakeTimers(
      evaluateCandidate(candidate, preparationContext(config, vi.fn(probe))),
    );

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      details: expect.arrayContaining([
        'OpenAI Codex CLI keeps its sign-in in the system keyring, which a run cannot reach.',
      ]),
      fix: 'Set cli_auth_credentials_store = "file" in config.toml and run codex login again, then run `splitbrief doctor` again.',
      runnerCause: { tool: 'codex', cause: 'unauthenticated' },
    });
  });
});

describe('evaluateCandidate on a model route with no credential', () => {
  const config = makeConfig({
    implementer: { kind: 'cli', tool: 'opencode', model: 'ollama-cloud/deepseek-v4.1-flash' },
  });
  const candidate: RunnerCandidate = {
    slot: { role: 'implementer', profile: 'default' },
    runner: config.implementer,
    trustLabel: 'implementer',
  };
  const signedInToGo = () =>
    preparationContext(config, async ({ context }) => ({
      ...evidence(context),
      runner: { id: 'opencode', kind: 'cli', locality: 'local', enabled: 'enabled' },
      providerAuth: { kind: 'read', facts: [{ provider: 'OpenCode Go', source: 'stored' }] },
    }));

  it('admits the seat and reports the route with its sign-in step', async () => {
    stubHome();
    const context = signedInToGo();
    mkdirSync(getSplitbriefPath(context.projectDir), { recursive: true });
    await saveDetectionCache({
      projectDir: context.projectDir,
      snapshot: {
        contextKey: 'readiness-remembered',
        fetchedAt: Date.now(),
        validatedAt: Date.now(),
        generation: 1,
        requestId: 1,
        providers: [],
        cliTools: [],
        cliCatalogs: [
          {
            tool: 'opencode',
            models: [{ id: 'opencode-go/kimi-k3' }],
            namesProject: true,
            probedAt: Date.now(),
          },
        ],
      },
    });

    const result = await evaluateCandidate(candidate, context);

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.check).toEqual({
      id: 'runners.preparation.implementer.default',
      severity: 'warning',
      summary: 'BUILD is ready with warnings.',
      details: ['BUILD: OpenCode CLI has no credential for ollama-cloud.'],
      fix: 'Run `opencode auth login ollama-cloud`, or choose another model in Settings > Crew > BUILD.',
      metadata: {
        role: 'implementer',
        kind: 'cli',
        warnings: ['runners.route.implementer.default'],
      },
    });
  });

  it('reports no route when the project has no saved model list', async () => {
    stubHome();
    const result = await evaluateCandidate(candidate, signedInToGo());

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.check).toMatchObject({ severity: 'ok', summary: 'BUILD is ready to start.' });
  });
});

describe('evaluateCandidate on a local-only OpenCode seat', () => {
  /** `freshList`: what a fresh read of the tool's model list answers; omitted, the read fails. */
  function localSeat(model: string, freshList?: readonly string[]) {
    const config = makeConfig({ implementer: { kind: 'cli', tool: 'opencode', model } });
    const candidate: RunnerCandidate = {
      slot: { role: 'implementer', profile: 'default' },
      runner: config.implementer,
      trustLabel: 'implementer',
    };
    const detect = vi.fn<PrepareExecutionDependencies['detectRunnerEvidence']>(
      async ({ context: discovery, includeCatalog }) => ({
        ...evidence(discovery, 'missing'),
        runner: { id: 'opencode', kind: 'cli', locality: 'local', enabled: 'enabled' },
        // `ollama/llama3` set up in the global opencode.json: `opencode auth list` prints [].
        providerAuth: { kind: 'empty' },
        ...(includeCatalog === true && {
          catalog:
            freshList === undefined
              ? { kind: 'command-failed', cause: 'exit 1' }
              : { kind: 'success', value: freshList.map((id) => ({ id })) },
        }),
      }),
    );
    return { candidate, context: preparationContext(config, detect), detect };
  }

  async function rememberModelList(
    projectDir: string,
    ids: readonly string[],
    namesProject = true,
  ): Promise<void> {
    mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
    await saveDetectionCache({
      projectDir,
      snapshot: {
        contextKey: 'readiness-remembered',
        fetchedAt: Date.now(),
        validatedAt: Date.now(),
        generation: 1,
        requestId: 1,
        providers: [],
        cliTools: [],
        cliCatalogs: [
          {
            tool: 'opencode',
            models: ids.map((id) => ({ id })),
            namesProject,
            probedAt: Date.now(),
          },
        ],
      },
    });
  }

  it('admits the seat when the saved model list serves its route', async () => {
    stubHome();
    const { candidate, context } = localSeat('ollama/llama3');
    await rememberModelList(context.projectDir, ['ollama/llama3']);

    const result = await evaluateCandidate(candidate, context);

    expect(result.kind).toBe('admitted');
    if (result.kind !== 'admitted') return;
    expect(result.check).toMatchObject({ severity: 'ok', summary: 'BUILD is ready to start.' });
    expect(result.gate).toMatchObject({ kind: 'cli', tool: 'opencode' });
  });

  it('does not certify an automatic route from the host model', async () => {
    const home = stubHome();
    writeHostFile(home, '.config/opencode/opencode.json', '{"model":"ollama/llama3"}');
    const { candidate, context } = localSeat('auto');
    await rememberModelList(context.projectDir, ['ollama/llama3']);

    const result = await evaluateCandidate(candidate, context);

    expect(result).toMatchObject({
      kind: 'blocked',
      check: { runnerCause: { tool: 'opencode', cause: 'unauthenticated' } },
    });
  });

  it('reads the model list fresh when none is saved, and admits the seat it serves', async () => {
    stubHome();
    const { candidate, context, detect } = localSeat('ollama/llama3', ['ollama/llama3']);

    const result = await evaluateCandidate(candidate, context);

    expect(detect).toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: true }));
    expect(result.kind).toBe('admitted');
  });

  it('reads no model list fresh when one is saved', async () => {
    stubHome();
    const { candidate, context, detect } = localSeat('ollama/llama3', ['ollama/llama3']);
    await rememberModelList(context.projectDir, ['lmstudio/qwen3']);

    await evaluateCandidate(candidate, context);

    expect(detect).not.toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: true }));
  });

  it('admits the seat on a saved list that did not name the project but serves its route', async () => {
    stubHome();
    const { candidate, context, detect } = localSeat('ollama/llama3');
    await rememberModelList(context.projectDir, ['ollama/llama3'], false);

    const result = await evaluateCandidate(candidate, context);

    expect(detect).not.toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: true }));
    expect(result.kind).toBe('admitted');
  });

  it('reads the model list fresh when the saved one did not name the project and does not serve the route', async () => {
    stubHome();
    const { candidate, context, detect } = localSeat('ollama-cloud/glm-5', ['ollama-cloud/glm-5']);
    await rememberModelList(context.projectDir, ['ollama/llama3'], false);

    const result = await evaluateCandidate(candidate, context);

    expect(detect).toHaveBeenCalledWith(expect.objectContaining({ includeCatalog: true }));
    expect(result.kind).toBe('admitted');
  });

  it.each([
    ['no saved model list and a failed fresh read', undefined, undefined],
    [
      'no saved model list and a fresh one that does not serve the route',
      undefined,
      ['lmstudio/qwen3'],
    ],
    ['a saved model list that does not serve the route', ['lmstudio/qwen3'], undefined],
  ])('keeps the tool sign-in blocker with %s', async (_, ids, freshList) => {
    stubHome();
    const { candidate, context } = localSeat('ollama/llama3', freshList);
    if (ids !== undefined) await rememberModelList(context.projectDir, ids);

    const result = await evaluateCandidate(candidate, context);

    expect(result.kind).toBe('blocked');
    expect(result.check).toMatchObject({
      severity: 'blocker',
      details: expect.arrayContaining(['OpenCode CLI is not signed in.']),
      runnerCause: { tool: 'opencode', cause: 'unauthenticated' },
    });
  });
});

describe('Antigravity host observation in preparation', () => {
  const modelId = 'gemini-3.8-flash-high';
  const displayName = 'Gemini 3.8 Flash (High)';
  const row = { id: modelId, displayName };
  it.each([
    { model: undefined, settings: displayName, rows: [row], observed: true },
    { model: 'AuTo', settings: modelId, rows: [row], observed: true },
    { model: 'auto', settings: displayName, rows: undefined, observed: false },
    { model: 'auto', settings: 'Unknown model', rows: [row], observed: false },
    { model: 'auto', settings: undefined, rows: [row], observed: false },
    { model: 'auto', settings: '', rows: [row], observed: false },
    { model: 'project-model', settings: displayName, rows: [row], observed: false },
  ])(
    'reports a host match of $settings for model $model only when available ($observed)',
    async ({ model, settings, rows, observed }) => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      const home = stubHome();
      const relative = '.gemini/antigravity-cli/settings.json';
      const source =
        settings === undefined
          ? join(home, relative)
          : writeHostFile(
              home,
              relative,
              settings === '' ? '{' : JSON.stringify({ model: settings }),
            );
      const config = makeConfig({ planner: { kind: 'cli', tool: 'antigravity', model } });
      const candidate: RunnerCandidate = {
        slot: { role: 'planner' },
        runner: config.planner,
        trustLabel: 'planner',
      };
      const detect = vi
        .fn<PrepareExecutionDependencies['detectRunnerEvidence']>()
        .mockImplementation(async ({ context }) => ({
          ...evidence(context),
          runner: { id: 'antigravity', kind: 'cli', locality: 'local', enabled: 'enabled' },
        }));
      const context = preparationContext(config, detect);
      if (rows !== undefined) {
        mkdirSync(getSplitbriefPath(context.projectDir), { recursive: true });
        await saveDetectionCache({
          projectDir: context.projectDir,
          snapshot: {
            contextKey: 'readiness-remembered',
            fetchedAt: 1,
            validatedAt: 1,
            generation: 1,
            requestId: 1,
            providers: [],
            cliTools: [],
            cliCatalogs: [{ tool: 'antigravity', models: rows, probedAt: 1 }],
          },
        });
      }

      const result = await evaluateCandidate(candidate, context);

      expect(result.kind).toBe('admitted');
      if (result.kind !== 'admitted') return;
      expect(result.check.details).toEqual(
        observed ? [`Host model ${modelId} (from ${source})`] : undefined,
      );
      expect(result.gate).not.toHaveProperty('model');
      expect(result.gate).not.toHaveProperty('resolvedModel');
      expect(config.planner.model).toBe(model);
      expect(detect).toHaveBeenCalledTimes(1);
      expect(detect.mock.calls[0]?.[0].includeCatalog).toBeUndefined();
    },
  );
});
