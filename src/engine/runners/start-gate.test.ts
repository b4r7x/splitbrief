import { describe, expect, it, vi } from 'vitest';
import { chmod, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliExecutableReceiptSchema } from '../../core/discovery/detection/executable.js';
import type { RunnerEvidence } from '../../core/discovery/runner-evidence.js';
import { CLI_TOOL_CATALOG } from '../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../core/runners/cli-tool/types.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import {
  admitFreshCliStart,
  assertCliStartGate,
  runnerGateFor,
  type CliStartGate,
} from './start-gate.js';
import { callAdmittedCli, createCliSeatGates, type CliToolRecheck } from './seat-gates.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { error } from '../../utils/error.js';
import type { RunnerGate, RunnerGateExpectation } from './prepare-execution/prepared.js';
import type { AdmittedCustomRunnerInvocation } from './custom/launchability.js';

const EXECUTABLE_CONTENT_DIGEST = 'a'.repeat(64);

const freshExecutable = CliExecutableReceiptSchema.parse({
  path: '/usr/local/bin/codex',
  fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
  executableIdentity: {
    canonicalPath: '/usr/local/bin/codex',
    realPath: '/usr/local/bin/codex',
    platformFileId: '1:2',
    fingerprint: `1:2:3:4:sha256:${EXECUTABLE_CONTENT_DIGEST}`,
    resolvedAt: 1,
  },
});

const customInvocation: AdmittedCustomRunnerInvocation = {
  kind: 'custom-runner-invocation',
  runner: {
    source: 'configured',
    command: {
      id: 'review',
      label: 'Review changes',
      contract: 'output',
      executable: '/usr/local/bin/reviewer',
      argv: ['--format', 'text'],
      outputFormat: 'text',
      idleWarnMs: 300_000,
      idleKillMs: 1_800_000,
      env: [],
    },
  },
  posture: {
    role: 'implementer',
    source: 'configured',
    cwd: 'disposable-stage',
    stage: 'filtered-disposable-stage',
    environmentAccess: 'declared-references-only',
    filesystem: 'host-user-access',
    network: 'host-network-access',
    result: 'parsed-output-only',
  },
  executable: freshExecutable,
  authorization: 'explicit-grant',
  scope: {
    projectIdentity: `sha256:${'b'.repeat(64)}`,
    definitionId: 'review',
    definitionDigest: `sha256:${'c'.repeat(64)}`,
  },
};

type EvidenceOverrides = Readonly<{
  tool?: CliToolId;
  source?: RunnerEvidence['context']['source'];
  runnerId?: string;
  contextKey?: string;
  selectionId?: string;
  installation?: RunnerEvidence['installation'];
  executable?: RunnerEvidence['executable'];
  compatibility?: RunnerEvidence['compatibility'];
  auth?: RunnerEvidence['auth'];
}>;

function freshEvidence(overrides: EvidenceOverrides = {}): RunnerEvidence {
  const tool = overrides.tool ?? 'codex';
  const contextKey = overrides.contextKey ?? 'fresh-context';
  const testedVersion = CLI_TOOL_CATALOG[tool].compatibility.testedVersion;
  return {
    runner: {
      id: overrides.runnerId ?? tool,
      kind: 'cli',
      locality: 'local',
      enabled: 'enabled',
    },
    context: { key: contextKey, observedAt: 1, source: overrides.source ?? 'fresh' },
    installation: overrides.installation ?? 'installed',
    executable: overrides.executable ?? {
      kind: 'trusted',
      identity: {
        canonicalPath: `/usr/local/bin/${tool}`,
        realPath: `/usr/local/bin/${tool}`,
        platformFileId: '1:2',
        fingerprint: `1:2:3:4:sha256:${EXECUTABLE_CONTENT_DIGEST}`,
        resolvedAt: 1,
      },
    },
    compatibility: overrides.compatibility ?? {
      kind: 'compatible',
      installedVersion: testedVersion,
      testedVersion,
    },
    credential: 'present',
    auth: overrides.auth ?? 'verified',
    endpoint: { kind: 'not-run' },
    catalog: { kind: 'not-run' },
    modelRun: {
      kind: 'unknown',
      selectionId: overrides.selectionId ?? 'unselected',
      observedAt: 1,
      contextKey,
    },
  };
}

function admit(
  evidence: RunnerEvidence,
  overrides: Partial<
    Pick<Parameters<typeof admitFreshCliStart>[0], 'interaction' | 'unverifiedAuth'>
  > = {},
) {
  return admitFreshCliStart({
    tool: 'codex',
    evidence,
    expectedContextKey: 'fresh-context',
    expectedSelectionId: 'unselected',
    interaction: overrides.interaction ?? 'interactive',
    unverifiedAuth: overrides.unverifiedAuth ?? 'denied',
    route: { kind: 'unchecked' },
  });
}

describe('fresh CLI start gate', () => {
  it('rejects cached evidence even when every cached fact looks ready', () => {
    expect(admit(freshEvidence({ source: 'cached' }))).toEqual({
      kind: 'denied',
      reason: { kind: 'evidence-source', source: 'cached' },
    });
  });

  it('rejects evidence for a different configured runner identity', () => {
    expect(admit(freshEvidence({ runnerId: 'claude-code' }))).toEqual({
      kind: 'denied',
      reason: { kind: 'context-mismatch' },
    });
  });

  it('blocks a missing runner installation', () => {
    expect(admit(freshEvidence({ installation: 'missing' }))).toEqual({
      kind: 'denied',
      reason: { kind: 'installation', fact: 'missing' },
    });
  });

  it.each([
    ['missing executable', { kind: 'missing' }, { kind: 'executable', fact: 'missing' }],
    ['untrusted executable', { kind: 'untrusted' }, { kind: 'executable', fact: 'untrusted' }],
    [
      'identity drift',
      { kind: 'identity-drifted' },
      { kind: 'executable', fact: 'identity-drifted' },
    ],
  ] as const)('blocks %s before it can become an execution gate', (_label, executable, reason) => {
    expect(admit(freshEvidence({ executable }))).toEqual({ kind: 'denied', reason });
  });

  it.each([
    ['missing authentication', 'missing'],
    ['invalid authentication', 'invalid'],
    ['policy-denied authentication', 'policy-denied'],
  ] as const)('blocks %s', (_label, auth) => {
    expect(admit(freshEvidence({ auth }))).toEqual({
      kind: 'denied',
      reason: { kind: 'authentication', fact: auth },
    });
  });

  it('blocks an incompatible version', () => {
    const testedVersion = CLI_TOOL_CATALOG.codex.compatibility.testedVersion;
    expect(
      admit(
        freshEvidence({
          compatibility: {
            kind: 'incompatible',
            installedVersion: '0.0.0',
            testedVersion,
          },
        }),
      ),
    ).toEqual({ kind: 'denied', reason: { kind: 'compatibility', fact: 'incompatible' } });
  });

  it('keeps the version denial when the version check failed without a timeout', () => {
    const evidence = freshEvidence({
      compatibility: {
        kind: 'unknown',
        installedVersion: null,
        testedVersion: CLI_TOOL_CATALOG.codex.compatibility.testedVersion,
      },
    });

    expect(admit(evidence)).toEqual({
      kind: 'denied',
      reason: { kind: 'compatibility', fact: 'unknown' },
    });
  });

  it('requires an explicit interactive disclosure for compatibility auth unknown', () => {
    const evidence = freshEvidence({ tool: 'copilot', auth: 'unknown' });
    const initial = admitFreshCliStart({
      tool: 'copilot',
      evidence,
      expectedContextKey: 'fresh-context',
      expectedSelectionId: 'unselected',
      interaction: 'interactive',
      unverifiedAuth: 'denied',
      route: { kind: 'unchecked' },
    });
    const disclosed = admitFreshCliStart({
      tool: 'copilot',
      evidence,
      expectedContextKey: 'fresh-context',
      expectedSelectionId: 'unselected',
      interaction: 'interactive',
      unverifiedAuth: 'disclosed',
      route: { kind: 'unchecked' },
    });

    expect(initial).toEqual({ kind: 'disclosure-required', auth: 'unknown' });
    expect(disclosed).toMatchObject({ kind: 'admitted', gate: { tool: 'copilot' } });
  });

  it('surfaces first-class unknown auth for review and admits it only once disclosed', () => {
    // The honest gauge caps a local status read at `unknown` — codex's
    // `login status` reads auth.json and cannot prove a working session — so
    // unknown must be startable interactively, but never silently: without an
    // accepted disclosure it comes back for review, and headless stays
    // fail-closed below.
    expect(admit(freshEvidence({ auth: 'unknown' }))).toEqual({
      kind: 'disclosure-required',
      auth: 'unknown',
    });
    expect(
      admit(freshEvidence({ auth: 'unknown' }), { unverifiedAuth: 'disclosed' }),
    ).toMatchObject({
      kind: 'admitted',
      gate: { tool: 'codex', installedVersion: CLI_TOOL_CATALOG.codex.compatibility.testedVersion },
    });
    expect(admit(freshEvidence({ auth: 'unknown' }), { interaction: 'headless' })).toEqual({
      kind: 'denied',
      reason: { kind: 'authentication-unverified', fact: 'unknown' },
    });
  });

  it('requires an explicit headless allowance for unknown auth', () => {
    const evidence = freshEvidence({ tool: 'copilot', auth: 'unknown' });
    const denied = admitFreshCliStart({
      tool: 'copilot',
      evidence,
      expectedContextKey: 'fresh-context',
      expectedSelectionId: 'unselected',
      interaction: 'headless',
      unverifiedAuth: 'denied',
      route: { kind: 'unchecked' },
    });
    const allowed = admitFreshCliStart({
      tool: 'copilot',
      evidence,
      expectedContextKey: 'fresh-context',
      expectedSelectionId: 'unselected',
      interaction: 'headless',
      unverifiedAuth: 'allowed',
      route: { kind: 'unchecked' },
    });

    expect(denied).toEqual({
      kind: 'denied',
      reason: { kind: 'authentication-unverified', fact: 'unknown' },
    });
    expect(allowed).toMatchObject({ kind: 'admitted', gate: { tool: 'copilot' } });
  });

  it('does not turn a legacy stat-only receipt into fresh start authorization', () => {
    const evidence = freshEvidence({
      executable: {
        kind: 'trusted',
        identity: {
          canonicalPath: '/usr/local/bin/codex',
          realPath: '/usr/local/bin/codex',
          platformFileId: '1:2',
          fingerprint: '1:2:3:4',
          resolvedAt: 1,
        },
      },
    });

    expect(admit(evidence)).toEqual({
      kind: 'denied',
      reason: { kind: 'executable', fact: 'unknown' },
    });
  });
});

describe('start-gate receipt recheck against disk', () => {
  async function receiptFor(path: string): Promise<CliStartGate> {
    await chmod(path, 0o755);
    const info = await stat(path);
    return {
      tool: 'codex',
      executable: CliExecutableReceiptSchema.parse({
        path,
        fingerprint: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs },
        executableIdentity: {
          canonicalPath: path,
          realPath: path,
          platformFileId: `${info.dev}:${info.ino}`,
          fingerprint: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:sha256:${EXECUTABLE_CONTENT_DIGEST}`,
          resolvedAt: 1,
        },
      }),
    };
  }

  it('admits the gate while the receipt still matches the executable on disk', async () => {
    await withTempDir('start-gate-match', async (directory) => {
      const path = join(directory, 'codex');
      await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const gate = await receiptFor(path);

      expect(assertCliStartGate('codex', gate)).toEqual(gate.executable);
    });
  });

  it('fails closed when the executable is replaced between readiness and the start gate', async () => {
    await withTempDir('start-gate-replaced', async (directory) => {
      const path = join(directory, 'codex');
      await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const gate = await receiptFor(path);

      await writeFile(path, '#!/bin/sh\nexit 1 # replaced during the race\n', { mode: 0o755 });
      await chmod(path, 0o755);

      expect(() => assertCliStartGate('codex', gate)).toThrow(
        'OpenAI Codex CLI changed after SPLITBRIEF checked it, for example in an update. Try again checks it again.',
      );
    });
  });

  it('fails closed when the executable is removed before the start gate', async () => {
    await withTempDir('start-gate-removed', async (directory) => {
      const path = join(directory, 'codex');
      await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const gate = await receiptFor(path);

      await rm(path);

      expect(() => assertCliStartGate('codex', gate)).toThrow(/^OpenAI Codex CLI changed after/);
    });
  });

  it('refuses a missing gate, a wrong-tool gate, and a null gate before execution', () => {
    expect(() => assertCliStartGate('codex', null)).toThrow(/no trusted readiness identity/);
    expect(() => assertCliStartGate('codex', undefined)).toThrow(/no trusted readiness identity/);
    const wrongTool: CliStartGate = {
      tool: 'claude-code',
      executable: {
        path: '/usr/local/bin/codex',
        fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
      },
    };
    expect(() => assertCliStartGate('codex', wrongTool)).toThrow(/no trusted readiness identity/);
  });

  it('passes a legacy metadata-only gate through for resolver revalidation', async () => {
    await withTempDir('start-gate-legacy', async (directory) => {
      const path = join(directory, 'codex');
      await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const gate: CliStartGate = {
        tool: 'codex',
        executable: { path, fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 } },
      };

      expect(assertCliStartGate('codex', gate)).toEqual(gate.executable);
    });
  });

  describe('the run-scoped CLI seat cell', () => {
    const preparationId = 'preparation-1';
    const planner = { role: 'planner' } as const;
    const implementer = { role: 'implementer', profile: 'default' } as const;
    const reviewer = { role: 'reviewer' } as const;

    function cliGate(slot: RunnerGate['slot'], gate: CliStartGate): RunnerGate {
      return { kind: 'cli', slot, preparationId, tool: gate.tool, executable: freshOf(gate) };
    }

    function freshOf(gate: CliStartGate) {
      return CliExecutableReceiptSchema.parse(gate.executable);
    }

    function admitted(gates: readonly RunnerGate[]): CliToolRecheck {
      return {
        kind: 'admitted',
        gates: gates.flatMap((gate) => (gate.kind === 'cli' ? [gate] : [])),
      };
    }

    it('re-checks a tool once for every seat on it and gives each of those seats the new receipt', async () => {
      await withTempDir('cli-seat-single-flight', async (directory) => {
        const codexPath = join(directory, 'codex');
        const claudePath = join(directory, 'claude');
        await writeFile(codexPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        await writeFile(claudePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const codex = await receiptFor(codexPath);
        const claude: CliStartGate = { ...(await receiptFor(claudePath)), tool: 'claude-code' };
        await writeFile(codexPath, '#!/bin/sh\nexit 0 # updated\n', { mode: 0o755 });
        const updated = await receiptFor(codexPath);
        const calls: CliToolId[] = [];
        let answer: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const cell = createCliSeatGates({
          gates: [cliGate(planner, codex), cliGate(implementer, codex), cliGate(reviewer, claude)],
          recheck: async (tool) => {
            calls.push(tool);
            await answered;
            return admitted([cliGate(planner, updated), cliGate(implementer, updated)]);
          },
        });

        const both = Promise.all([
          cell.seat(planner).recheck(undefined),
          cell.seat(implementer).recheck(undefined),
        ]);
        answer();
        await both;

        expect(calls).toEqual(['codex']);
        expect(cell.seat(planner).current().executable).toEqual(updated.executable);
        expect(cell.seat(implementer).current().executable).toEqual(updated.executable);
        expect(cell.seat(reviewer).current().executable).toEqual(claude.executable);

        await cell.seat(implementer).recheck(undefined);
        expect(calls).toEqual(['codex', 'codex']);
      });
    });

    it.each(['cli-executable-identity-drift', 'spawn-not-found'] as const)(
      'takes a call that ends with %s before spawn as a drift: one re-check, then one call on the new receipt',
      async (code) => {
        await withTempDir('cli-seat-result-drift', async (directory) => {
          const path = join(directory, 'codex');
          await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
          const admittedGate = await receiptFor(path);
          const calls: CliToolId[] = [];
          const cell = createCliSeatGates({
            gates: [cliGate(implementer, admittedGate)],
            recheck: async (tool) => {
              calls.push(tool);
              return admitted([cliGate(implementer, await receiptFor(path))]);
            },
          });
          const executables: unknown[] = [];
          const call = vi.fn(async (executable: unknown) => {
            executables.push(executable);
            return executables.length === 1
              ? makeRunnerCallResult({ status: 'failed', text: '', error: { code, message: 'x' } })
              : makeRunnerCallResult({ status: 'completed', text: 'done' });
          });

          const result = await callAdmittedCli(cell.seat(implementer), undefined, call);

          expect(result).toMatchObject({ status: 'completed', text: 'done' });
          expect(calls).toEqual(['codex']);
          expect(call).toHaveBeenCalledTimes(2);
        });
      },
    );

    it('throws one typed check failure when the changed tool fails its re-check, and calls nothing', async () => {
      await withTempDir('cli-seat-blocked', async (directory) => {
        const path = join(directory, 'codex');
        await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const admittedGate = await receiptFor(path);
        await writeFile(path, '#!/bin/sh\nexit 0 # updated in place\n', { mode: 0o755 });
        const failure = {
          message: 'OpenAI Codex CLI version is not compatible.',
          fix: 'Install the tested OpenAI Codex CLI version (0.40.0), then run `splitbrief doctor` again.',
          cause: 'incompatible-version',
        } as const;
        const cell = createCliSeatGates({
          gates: [cliGate(implementer, admittedGate)],
          recheck: async () => ({ kind: 'blocked', failure }),
        });
        const call = vi.fn(async () => makeRunnerCallResult({ status: 'completed', text: 'done' }));

        await expect(
          callAdmittedCli(cell.seat(implementer), undefined, call),
        ).rejects.toMatchObject({
          kind: 'cli-tool-check-failed',
          message: failure.message,
          data: { tool: 'codex', fix: failure.fix, cause: 'incompatible-version' },
        });
        expect(call).not.toHaveBeenCalled();
      });
    });

    it('passes a failure that is not a drift through without a re-check', async () => {
      await withTempDir('cli-seat-no-drift', async (directory) => {
        const path = join(directory, 'codex');
        await writeFile(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const recheck = vi.fn(async () => admitted([]));
        const seat = createCliSeatGates({
          gates: [cliGate(implementer, await receiptFor(path))],
          recheck,
        }).seat(implementer);
        const exited = makeRunnerCallResult({
          status: 'failed',
          text: '',
          error: { code: 'non-zero-exit', message: 'exit 2' },
        });

        await expect(callAdmittedCli(seat, undefined, async () => exited)).resolves.toBe(exited);
        await expect(
          callAdmittedCli(seat, undefined, async () => {
            throw error('cli-tool-check-failed', 'not admitted');
          }),
        ).rejects.toMatchObject({ kind: 'cli-tool-check-failed' });
        expect(recheck).not.toHaveBeenCalled();
      });
    });
  });
});

describe('prepared runner gates', () => {
  it('binds every current runner kind to slot context and preparation', () => {
    const preparationId = 'preparation-1';
    const gates: readonly RunnerGate[] = [
      {
        kind: 'cli',
        slot: { role: 'planner' },
        preparationId,
        tool: 'codex',
        executable: freshExecutable,
      },
      {
        kind: 'api',
        slot: { role: 'implementer', profile: 'api' },
        preparationId,
        provider: 'custom-endpoint',
        endpointOrigin: 'https://api.example.test',
      },
      {
        kind: 'shell',
        slot: { role: 'implementer', profile: 'shell' },
        preparationId,
        command: { kind: 'validated-config', executable: freshExecutable },
      },
      {
        kind: 'agent',
        slot: { role: 'implementer', profile: 'agent' },
        preparationId,
        command: { kind: 'configured-custom', invocation: customInvocation },
      },
    ];
    const expectations: readonly RunnerGateExpectation[] = [
      { kind: 'cli', slot: { role: 'planner' }, preparationId, tool: 'codex' },
      {
        kind: 'api',
        slot: { role: 'implementer', profile: 'api' },
        preparationId,
        provider: 'custom-endpoint',
        endpointOrigin: 'https://api.example.test',
      },
      {
        kind: 'shell',
        slot: { role: 'implementer', profile: 'shell' },
        preparationId,
        command: { kind: 'validated-config' },
      },
      {
        kind: 'agent',
        slot: { role: 'implementer', profile: 'agent' },
        preparationId,
        command: { kind: 'configured-custom', definitionId: 'review' },
      },
    ];

    expect(expectations.map((expected) => runnerGateFor(gates, expected))).toEqual(gates);
    expect(() =>
      runnerGateFor(gates, {
        kind: 'cli',
        slot: { role: 'planner' },
        preparationId: 'preparation-2',
        tool: 'codex',
      }),
    ).toThrow('does not match the prepared planner context');
  });

  it('keeps slot and definition admission distinct', () => {
    const preparationId = 'distinct-command-gates';
    const inlineCommand = { kind: 'validated-config', executable: freshExecutable } as const;
    const plannerSlot = { role: 'planner' } as const;
    const reviewerSlot = { role: 'reviewer' } as const;
    const inline = {
      kind: 'shell',
      slot: plannerSlot,
      preparationId,
      command: inlineCommand,
    } as const;
    const configured = {
      ...inline,
      slot: reviewerSlot,
      command: { kind: 'configured-custom', invocation: customInvocation },
    } as const;
    const gates = [inline, configured];
    const expected = { kind: 'shell', slot: reviewerSlot, preparationId } as const;

    expect(
      runnerGateFor(gates, {
        ...expected,
        command: { kind: 'configured-custom', definitionId: 'review' },
      }),
    ).toBe(configured);
    expect(() =>
      runnerGateFor(gates, {
        ...expected,
        command: { kind: 'validated-config' },
      }),
    ).toThrow('does not match the prepared reviewer context');
    expect(() =>
      runnerGateFor(gates, {
        ...expected,
        command: { kind: 'configured-custom', definitionId: 'other' },
      }),
    ).toThrow('does not match the prepared reviewer context');
  });

  it('resolves the reviewer seat gate and refuses one prepared for another seat', () => {
    const preparationId = 'preparation-reviewer';
    const reviewerGate: RunnerGate = {
      kind: 'api',
      slot: { role: 'reviewer' },
      preparationId,
      provider: 'ollama',
      endpointOrigin: 'http://localhost:11434',
    };
    const expected: RunnerGateExpectation = {
      kind: 'api',
      slot: { role: 'reviewer' },
      preparationId,
      provider: 'ollama',
      endpointOrigin: 'http://localhost:11434',
    };
    const plannerGate: RunnerGate = { ...reviewerGate, slot: { role: 'planner' } };

    expect(runnerGateFor([plannerGate, reviewerGate], expected)).toBe(reviewerGate);
    expect(() => runnerGateFor([plannerGate], expected)).toThrow(
      'does not match the prepared reviewer context',
    );
  });

  it('rejects a same-kind gate from another profile before adapter construction', () => {
    const gates: readonly RunnerGate[] = [
      {
        kind: 'api',
        slot: { role: 'implementer', profile: 'fast' },
        preparationId: 'preparation-1',
        provider: 'custom-endpoint',
        endpointOrigin: 'https://api.example.test',
      },
    ];
    expect(() =>
      runnerGateFor(gates, {
        kind: 'api',
        slot: { role: 'implementer', profile: 'cheap' },
        preparationId: 'preparation-1',
        provider: 'custom-endpoint',
        endpointOrigin: 'https://api.example.test',
      }),
    ).toThrow('does not match the prepared implementer context');
  });

  it('rejects a configured custom definition mismatch before adapter construction', () => {
    const gates: readonly RunnerGate[] = [
      {
        kind: 'shell',
        slot: { role: 'implementer', profile: 'reviewer' },
        preparationId: 'preparation-1',
        command: { kind: 'configured-custom', invocation: customInvocation },
      },
    ];
    expect(() =>
      runnerGateFor(gates, {
        kind: 'shell',
        slot: { role: 'implementer', profile: 'reviewer' },
        preparationId: 'preparation-1',
        command: { kind: 'configured-custom', definitionId: 'publish' },
      }),
    ).toThrow('does not match the prepared implementer context');
  });
});
