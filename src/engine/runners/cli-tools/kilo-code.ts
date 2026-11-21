import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import { createVersionProbe } from './probe/contract.js';
import { parsedLineEvents } from './parsed-line-events.js';
import { parseOpencodeLine } from '../../streaming/parse/opencode.js';
import { contractSha256 } from '../../providers/candidate/contract.js';
import type { CliImplementerAdapter, CliPlannerAdapter, CliProtocolEvent } from './contract.js';
import { errorLineProtocolEvents, errorLineTerminal } from './final-group.js';
import { validateCliArgs } from './validate-args.js';

const KILO_ID = 'kilo-code' as const;
const KILO_COMMAND = 'kilo' as const;
const KILO_VERSION_ARGS = Object.freeze(['--version'] as const);

const KILO_PROTECTED_FLAGS = new Set([
  '--agent',
  '--auto',
  '--format',
  '--model',
  '--output-format',
  '--prompt',
  '--variant',
  '-m',
  'plan',
  'run',
]);
const KILO_PROTECTED_SHORT_VALUE_FLAGS = new Set(['-m']);

type KiloPlannerBuildInput = Parameters<CliPlannerAdapter<'kilo-code'>['buildArgs']>[0];
type KiloImplementerBuildInput = Parameters<CliImplementerAdapter<'kilo-code'>['buildArgs']>[0];

function validateArgs(input: { invocationArgs: readonly string[]; baseArgs: readonly string[] }) {
  return validateCliArgs({
    ...input,
    protectedFlags: KILO_PROTECTED_FLAGS,
    protectedShortValueFlags: KILO_PROTECTED_SHORT_VALUE_FLAGS,
    positionalPrompt: true,
  });
}

export function kiloPlannerProtocolEvents(line: string): readonly CliProtocolEvent[] {
  const errorEvents = errorLineProtocolEvents({
    line,
    errorCode: 'kilo-code-error',
    defaultMessage: 'Kilo Code reported an error',
  });
  return errorEvents ?? parsedLineEvents(parseOpencodeLine(line));
}

export function kiloImplementerProtocolEvents(line: string): readonly CliProtocolEvent[] {
  return kiloPlannerProtocolEvents(line);
}

function plannerBaseArgs(input: KiloPlannerBuildInput): string[] {
  return [
    'run',
    ...(input.model === undefined ? [] : ['--model', input.model]),
    ...(input.variant === undefined ? [] : ['--variant', input.variant]),
    '--format',
    'json',
    '--agent',
    'plan',
    ...(input.imagePaths ?? []).flatMap((path) => ['--file', path]),
  ];
}

function implementerBaseArgs(input: KiloImplementerBuildInput): string[] {
  return [
    'run',
    ...(input.model === undefined ? [] : ['--model', input.model]),
    ...(input.variant === undefined ? [] : ['--variant', input.variant]),
    '--format',
    'json',
    '--agent',
    'code',
    '--auto',
    ...(input.imagePaths ?? []).flatMap((path) => ['--file', path]),
  ];
}

function createPlannerAdapter(): CliPlannerAdapter<'kilo-code'> {
  return {
    descriptor: CLI_TOOL_CATALOG[KILO_ID],
    role: 'planner',
    supportsSessionResume: false,
    supportsEffort: CLI_TOOL_CATALOG[KILO_ID].supportsEffort,
    baseArgs: plannerBaseArgs,
    buildArgs: (input) => [...plannerBaseArgs(input), ...input.configuredArgs],
    validateArgs,
    environment: {},
    outputContract: { kind: 'text-exit', successfulExitCodes: [0] },
    parse: kiloPlannerProtocolEvents,
    terminal: (input) =>
      errorLineTerminal({
        events: input.events,
        includeFinalGroupText: true,
        errorCode: 'kilo-code-error',
      }),
    probe: createVersionProbe([KILO_COMMAND, ...KILO_VERSION_ARGS]),
  };
}

function createImplementerAdapter(): CliImplementerAdapter<'kilo-code'> {
  return {
    descriptor: CLI_TOOL_CATALOG[KILO_ID],
    role: 'implementer',
    baseArgs: implementerBaseArgs,
    buildArgs: (input) => [...implementerBaseArgs(input), ...input.configuredArgs],
    validateArgs,
    environment: {},
    outputContract: { kind: 'text-exit', successfulExitCodes: [0] },
    parse: kiloImplementerProtocolEvents,
    terminal: (input) =>
      errorLineTerminal({
        events: input.events,
        includeFinalGroupText: false,
        errorCode: 'kilo-code-error',
      }),
    probe: createVersionProbe([KILO_COMMAND, ...KILO_VERSION_ARGS]),
  };
}

export const kiloPlannerAdapter = createPlannerAdapter();
export const kiloImplementerAdapter = createImplementerAdapter();

export type RawKiloCliContract = Readonly<{
  id: typeof KILO_ID;
  command: typeof KILO_COMMAND;
  role: 'planner' | 'implementer';
  versionArgs: readonly ['--version'];
  auth: Readonly<{ kind: 'env-or-native'; env: readonly [] }>;
  rawInvocation: readonly string[];
  promptTransport: 'stdin';
  expectedRawTerminal: 'process-exit';
  asOf: '2026-09-21';
}>;

export type KiloCliConformanceCandidate = Readonly<{
  id: typeof KILO_ID;
  role: 'planner' | 'implementer';
  rawContract: RawKiloCliContract;
  contractSha256: string;
  adapter: CliPlannerAdapter<'kilo-code'> | CliImplementerAdapter<'kilo-code'>;
}>;

function rawContract(role: 'planner' | 'implementer'): RawKiloCliContract {
  return {
    id: KILO_ID,
    command: KILO_COMMAND,
    role,
    versionArgs: KILO_VERSION_ARGS,
    auth: { kind: 'env-or-native', env: [] },
    rawInvocation:
      role === 'planner'
        ? ['run', '--format', 'json', '--agent', 'plan']
        : ['run', '--format', 'json', '--agent', 'code', '--auto'],
    promptTransport: 'stdin',
    expectedRawTerminal: 'process-exit',
    asOf: '2026-09-21',
  };
}

const plannerRawContract = rawContract('planner');
const implementerRawContract = rawContract('implementer');

export const CLI_CONFORMANCE_CANDIDATES: readonly KiloCliConformanceCandidate[] = Object.freeze([
  Object.freeze({
    id: KILO_ID,
    role: 'planner',
    rawContract: plannerRawContract,
    contractSha256: contractSha256(plannerRawContract),
    adapter: kiloPlannerAdapter,
  }),
  Object.freeze({
    id: KILO_ID,
    role: 'implementer',
    rawContract: implementerRawContract,
    contractSha256: contractSha256(implementerRawContract),
    adapter: kiloImplementerAdapter,
  }),
]);
