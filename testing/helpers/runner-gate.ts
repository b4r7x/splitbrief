import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunnerConfig } from '../../src/core/config/accessors/runner-config.js';
import type { CliExecutableReceipt } from '../../src/core/discovery/detection/executable.js';
import type { CliToolId } from '../../src/core/runners/cli-tool/types.js';
import type { Config } from '../../src/core/schemas/config.js';
import type {
  PreparedExecution,
  RunnerGate,
  RunnerSlot,
} from '../../src/engine/runners/prepare-execution/prepared.js';
import { runnerCandidates } from '../../src/engine/runners/prepare-execution/runner-candidates.js';
import type { CliStartGate } from '../../src/engine/runners/start-gate.js';
import {
  createCliSeatGates,
  type CliSeat,
  type CliSeatGates,
  type RecheckCliTool,
} from '../../src/engine/runners/seat-gates.js';
import { resolveBareCommandOnPath } from '../../src/lib/process/command-path.js';
import { executableReceipt } from './custom-command-based.js';

function unexpectedRecheck(tool: CliToolId): Error {
  return new Error(`The test did not expect a re-check of ${tool}.`);
}

/** A re-check the test did not set up: it fails the call loudly instead of admitting anything. */
export const unexpectedCliRecheck: RecheckCliTool = async (tool) => {
  throw unexpectedRecheck(tool);
};

/** The run's CLI seats over `gates`, as preparation builds them, with a re-check that fails the test. */
export function testCliSeats(gates: readonly RunnerGate[]): CliSeatGates {
  return createCliSeatGates({ gates, recheck: unexpectedCliRecheck });
}

/** The seat a directly built CLI adapter calls through: it starts `gate`, and a re-check fails the test. */
export function admittedCliSeat(gate: CliStartGate): CliSeat {
  return {
    tool: gate.tool,
    current: () => gate,
    recheck: async () => {
      throw unexpectedRecheck(gate.tool);
    },
  };
}

export function writeRunnerWithMissingInterpreter(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, '#!/splitbrief-fixture-missing-interpreter\n', { mode: 0o755 });
  return path;
}

function commandGateFixture(command: string): CliExecutableReceipt {
  const path = resolveBareCommandOnPath(command, process.cwd()) ?? resolve(command);
  if (existsSync(path)) return executableReceipt(path);
  // A synthesized gate can model an executable that disappeared after preparation.
  const receipt = executableReceipt();
  return {
    ...receipt,
    path,
    executableIdentity: { ...receipt.executableIdentity, canonicalPath: path, realPath: path },
  };
}

export function makeRunnerGate(
  runner: RunnerConfig,
  slot: RunnerSlot,
  preparationId: string,
): RunnerGate {
  const base = { slot, preparationId };
  switch (runner.kind) {
    case 'cli':
      return { ...base, kind: 'cli', tool: runner.tool, executable: executableReceipt() };
    case 'api':
      return {
        ...base,
        kind: 'api',
        provider: runner.provider,
        endpointOrigin: new URL(runner.apiBase).origin,
      };
    case 'shell':
    case 'agent':
      return {
        ...base,
        kind: runner.kind,
        command: { kind: 'validated-config', executable: commandGateFixture(runner.command) },
      };
  }
}

/** One gate for each seat that preparation admits for `purpose`, as `runnerCandidates` names them. */
export function preparedGates(
  config: Config,
  purpose: PreparedExecution['purpose'],
  preparationId: string,
): RunnerGate[] {
  return runnerCandidates(config, purpose).candidates.map((candidate) =>
    makeRunnerGate(candidate.runner, candidate.slot, preparationId),
  );
}
