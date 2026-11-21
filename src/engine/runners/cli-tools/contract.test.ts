import { describe, expect, it } from 'vitest';
import {
  CLI_TOOL_CATALOG,
  IMPLEMENTER_CLI_TOOL_IDS,
} from '../../../core/runners/cli-tool/catalog.js';
import type {
  CliImplementerAdapter,
  CliOutputContract,
  CliPlannerAdapter,
  CliProtocolEvent,
} from './contract.js';
import type { CliProbeContract } from './probe/contract.js';
import { CODEX_NATIVE_MODEL_CATALOG_PROBE, codexImplementerAdapter } from './codex/adapter.js';
import { opencodePlannerAdapter } from './opencode/adapter.js';
import {
  CLI_IMPLEMENTER_ADAPTERS,
  CLI_PLANNER_ADAPTERS,
  lookupCliReadinessProbe,
} from './registry.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';

const probe = {
  version: {
    command: ['fixture', '--version'],
    cwd: 'neutral',
    maxOutputBytes: 8_192,
  },
} as const satisfies CliProbeContract;

const terminalResult = {
  type: 'result',
  status: 'completed',
  text: '',

  nativeSessionId: null,
  error: null,
  partial: false,
} as const satisfies CliProtocolEvent;

const adapterMembers = {
  descriptor: CLI_TOOL_CATALOG.codex,
  validateArgs: () => ({ valid: true as const }),
  environment: {},
  outputContract: { kind: 'structured-terminal', terminalEvent: 'required' },
  parse: () => [],
  terminal: () => terminalResult,
  probe,
} as const;

const plannerAdapter = {
  ...adapterMembers,
  role: 'planner',
  supportsSessionResume: false,
  supportsEffort: false,
  baseArgs: () => ['plan'],
  buildArgs: () => ['plan'],
} satisfies CliPlannerAdapter<'codex'>;

const implementerAdapter = {
  ...adapterMembers,
  role: 'implementer',
  baseArgs: () => ['implement'],
  buildArgs: () => ['implement'],
} satisfies CliImplementerAdapter<'codex'>;

const wrongDescriptorAdapter = {
  ...plannerAdapter,
  descriptor: CLI_TOOL_CATALOG.opencode,
};

describe('CLI adapter contract', () => {
  it('distinguishes protocol-terminal output from process-exit text output', () => {
    const contracts = [
      codexImplementerAdapter.outputContract,
      opencodePlannerAdapter.outputContract,
    ] as const satisfies readonly CliOutputContract[];

    expect(contracts.map((contract) => contract.kind)).toEqual([
      'structured-terminal',
      'text-exit',
    ]);
    expect(codexImplementerAdapter.outputContract).toEqual({
      kind: 'structured-terminal',
      terminalEvent: 'required',
    });
    expect(opencodePlannerAdapter.outputContract).toEqual({
      kind: 'text-exit',
      successfulExitCodes: [0],
    });
  });

  it('requires role-specific adapters to own argument and process policies', () => {
    expect(plannerAdapter.role).toBe('planner');
    expect(implementerAdapter.role).toBe('implementer');
    expect(plannerAdapter.descriptor).toBe(CLI_TOOL_CATALOG.codex);
    expect(implementerAdapter.descriptor.modelPolicy.implementer).toBe('optional');
    expect(plannerAdapter.probe).toBe(probe);
    expect(implementerAdapter.outputContract.kind).toBe('structured-terminal');
  });

  it('requires terminal, probe, and descriptor ownership', () => {
    const { terminal: _terminal, ...missingTerminal } = plannerAdapter;
    // @ts-expect-error Adapters must declare how a call reaches a terminal result.
    const _plannerWithoutTerminal: CliPlannerAdapter = missingTerminal;

    const { probe: _probe, ...missingProbe } = implementerAdapter;
    // @ts-expect-error Adapters must own bounded version and authentication probes.
    const _implementerWithoutProbe: CliImplementerAdapter = missingProbe;

    const { descriptor: _descriptor, ...missingDescriptor } = implementerAdapter;
    // @ts-expect-error Adapters must bind to a real catalog descriptor.
    const _implementerWithoutDescriptor: CliImplementerAdapter = missingDescriptor;

    expect(wrongDescriptorAdapter.descriptor.id).toBe(opencodePlannerAdapter.descriptor.id);
  });
});

const versionCommands = {
  antigravity: ['agy', '--version'],
  'claude-code': ['claude', '--version'],
  codex: ['codex', '--version'],
  'command-code': ['cmd', '--version', '--no-auto-update'],
  copilot: ['copilot', '--version'],
  cursor: ['cursor-agent', '--version'],
  'kilo-code': ['kilo', '--version'],
  opencode: ['opencode', '--version'],
} satisfies Record<CliToolId, string[]>;

const probeCases = IMPLEMENTER_CLI_TOOL_IDS.flatMap((tool) =>
  (['planner', 'implementer'] as const).map((role) => ({ tool, role })),
);

describe('registry probes', () => {
  it.each(probeCases)(
    'registry version probe retains $tool/$role command, cwd and limit',
    ({ tool, role }) => {
      const adapter =
        role === 'planner' ? CLI_PLANNER_ADAPTERS[tool] : CLI_IMPLEMENTER_ADAPTERS[tool];
      const probe = lookupCliReadinessProbe({ tool, role });
      expect(probe).toBe(adapter.probe);
      expect(probe.version).toMatchObject({
        kind: 'version',
        command: versionCommands[tool],
        cwd: 'neutral',
        maxOutputBytes: 4_096,
      });
      if (tool === 'codex') {
        expect(CODEX_NATIVE_MODEL_CATALOG_PROBE).toEqual({
          capability: 'debug-models-v2',
          command: ['codex', 'debug', 'models'],
          maxOutputBytes: 2 * 1024 * 1024,
        });
        expect(probe.catalog).toMatchObject({
          kind: 'catalog',
          command: CODEX_NATIVE_MODEL_CATALOG_PROBE.command,
          cwd: 'neutral',
          maxOutputBytes: CODEX_NATIVE_MODEL_CATALOG_PROBE.maxOutputBytes,
        });
      }
    },
  );

  it('stdin adapters expose no transport discriminator', () => {
    for (const { tool, role } of probeCases) {
      const adapter =
        role === 'planner' ? CLI_PLANNER_ADAPTERS[tool] : CLI_IMPLEMENTER_ADAPTERS[tool];
      expect.soft(adapter, `${tool}/${role}`).not.toHaveProperty('promptTransport');
    }
  });
});
