import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import { createVersionProbe } from './probe/contract.js';
import { parsedLineEvents } from './parsed-line-events.js';
import { parseOpencodeLine } from '../../streaming/parse/opencode.js';
import type { CliImplementerAdapter, CliPlannerAdapter, CliProtocolEvent } from './contract.js';
import { errorLineProtocolEvents, errorLineTerminal } from './final-group.js';
import { validateCliArgs } from './validate-args.js';

export const KILO_ID = 'kilo-code' as const;
export const KILO_COMMAND = 'kilo' as const;
export const KILO_VERSION_ARGS = Object.freeze(['--version'] as const);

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
