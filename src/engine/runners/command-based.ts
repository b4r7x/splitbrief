import type { OutputFormat } from '../../core/schemas/enums.js';
import type { CliExecutableReceipt } from '../../core/discovery/detection/executable.js';
import type { RunnerCallContext, RunnerCallEvent, RunnerCallResult } from '../calls/types.js';
import type { TextChunkMarks } from '../events/types.js';
import { spawnAndCollect } from '../streaming/spawn-collect/collect.js';
import { createCustomRunnerRedactor, resolveCustomRunnerEnvironment } from './custom/redaction.js';
import {
  customRunnerAdmissionError,
  parseAdmittedCustomRunnerInvocation,
  revalidateCustomRunnerExecutable,
  revalidateCustomRunnerInvocation,
  type AdmittedCustomRunnerInvocation,
} from './custom/launchability.js';

/**
 * Both sources use the admitted executable. Configured custom commands use their
 * declared environment, and inline commands use the runner sandbox environment.
 */
export type CommandRunnerSource =
  | Readonly<{
      kind: 'admitted';
      admission: AdmittedCustomRunnerInvocation;
      authorizationProjectDir: string;
      authorizationPathEnv?: string | undefined;
      authorizationPathExt?: string | undefined;
      sourceEnv: NodeJS.ProcessEnv;
      preserveEnvironmentKeys?: readonly string[] | undefined;
    }>
  | Readonly<{
      kind: 'config';
      executable: CliExecutableReceipt;
      runner: Readonly<{
        command: string;
        args?: readonly string[] | undefined;
        outputFormat?: OutputFormat | undefined;
        idleWarnMs?: number | undefined;
        idleKillMs?: number | undefined;
        maxToolCalls?: number | undefined;
      }>;
      env: NodeJS.ProcessEnv;
      notFoundMessage: string;
    }>;

export type CommandRunnerOptions = Readonly<{
  source: CommandRunnerSource;
  prompt: string;
  cwd: string;
  callContext: RunnerCallContext;
  /** The seat's opt-in total (`timeout`); unset, the call has no deadline. */
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onOutput?: ((chunk: string, marks?: TextChunkMarks) => void) | undefined;
  onStderr?: ((chunk: string) => void) | undefined;
  onCallEvent?: ((event: RunnerCallEvent) => void) | undefined;
}>;

async function launchOf(source: CommandRunnerSource) {
  if (source.kind === 'config') {
    const { runner } = source;
    await revalidateCustomRunnerExecutable(source.executable);
    return {
      command: runner.command,
      executable: source.executable.path,
      args: runner.args ?? [],
      env: source.env,
      format: runner.outputFormat,
      idle: { warnMs: runner.idleWarnMs, killMs: runner.idleKillMs },
      maxToolCalls: runner.maxToolCalls,
      notFoundMessage: source.notFoundMessage,
    };
  }

  const admission = parseAdmittedCustomRunnerInvocation(source.admission);
  if (admission === null) {
    throw customRunnerAdmissionError.invalid();
  }
  const { command } = admission.runner;
  const environment = resolveCustomRunnerEnvironment(source.sourceEnv, [
    ...command.env,
    ...(source.preserveEnvironmentKeys ?? []),
  ]);
  const executable = await revalidateCustomRunnerInvocation({
    invocation: admission,
    projectDir: source.authorizationProjectDir,
    pathEnv: source.authorizationPathEnv ?? '',
    pathExt: source.authorizationPathExt ?? '',
  });
  return {
    command: executable.path,
    args: command.argv,
    env: environment.env,
    format: command.outputFormat,
    idle: { warnMs: command.idleWarnMs, killMs: command.idleKillMs },
    maxToolCalls: command.maxToolCalls,
    credentialValues: environment.redactionValues,
    redact: createCustomRunnerRedactor(environment.redactionValues),
  };
}

/** Runs a shell or agent command through the no-shell process path, the prompt on its stdin. */
export async function invokeCommandRunner(opts: CommandRunnerOptions): Promise<RunnerCallResult> {
  const launch = await launchOf(opts.source);
  return spawnAndCollect({
    ...launch,
    cwd: opts.cwd,
    stdin: opts.prompt,
    onText: opts.onOutput,
    onStderr: opts.onStderr,
    onCallEvent: opts.onCallEvent,
    callContext: opts.callContext,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
  });
}
