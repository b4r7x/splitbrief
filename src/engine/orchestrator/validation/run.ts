import { posix } from 'node:path';
import type { Config } from '../../../core/schemas/config.js';
import type { TaskSpec } from '../../../core/schemas/plan.js';
import { normalizeProjectRelativePath } from '../../../utils/path/patterns.js';
import type { DiscoveredValidation } from '../../../core/schemas/workflow/discovered-validation.js';
import {
  readManifestCommands,
  type ManifestCommands,
} from '../../../core/validation/manifest-commands.js';
import { detectFormatFixCommand } from '../../../core/validation/lint-detection.js';
import { buildTestArgs, detectStack } from '../../../core/validation/stacks/registry.js';
import type { Stack } from '../../../core/validation/stacks/types.js';
import {
  resolveTestCommand,
  type ResolvedCommand,
} from '../../../core/validation/stage-command.js';
import type { Phase } from '../../../core/schemas/enums.js';
import { createLogger } from '../../../lib/logger.js';
import { runCommand } from '../../../lib/process/spawn/run-command.js';
import { labelError } from '../../../utils/format/errors.js';
import { parseShellCommand } from '../../../utils/parse-shell-command.js';
import type { EventBus } from '../../events/types.js';
import { publishWarning } from '../publish/notice.js';
import { sanitizeDiscoveredValidation } from './plan-policy/sanitize.js';
import { captureToolFileStart } from '../../runners/internal-state.js';
import { fingerprintFiles } from '../changed-files-baseline.js';
import { formatValidationCommand, NO_TEST_FILE_FOUND, resolveTestTarget } from './commands.js';
import type {
  FormatChangedFilesOptions,
  ValidationCommandRunner,
  Validator,
  ValidatorDeps,
} from './types.js';
import { countNoun } from '../../../utils/pluralize.js';

export type StageContext = {
  projectDir: string;
  config: Config;
  manifest: ManifestCommands;
  discovered: DiscoveredValidation | undefined;
  stack: Stack | null;
};

type TestCheckPlan =
  | {
      kind: 'run';
      resolved: ResolvedCommand;
      args: string[];
      command: string;
      /** A cargo selection passes only when its output shows a test that ran. */
      countsCargoTests: boolean;
      /** The command runs only the test files it selected, not the whole suite. */
      narrowed: boolean;
    }
  | { kind: 'skip'; reason: string };

export function buildStageContext(input: {
  projectDir: string;
  config: Config;
  discoveredValidation: DiscoveredValidation | undefined;
  notices: { bus: EventBus; phase: Phase };
}): StageContext {
  const { projectDir, config, discoveredValidation, notices } = input;
  const manifest = readManifestCommands(projectDir);
  const stack = detectStack(projectDir, config.validation.stack);
  return {
    projectDir,
    config,
    manifest,
    discovered: sanitizeDiscoveredValidation(discoveredValidation, notices, {
      projectDir,
      config,
      manifest,
      stack,
    }),
    stack,
  };
}

const FORMATTABLE_FILE = /\.(c|m)?[jt]sx?$|\.(json|jsonc|css)$/;

type FormatOutcome = {
  code: 'validation_formatted' | 'validation_format_failed';
  message: string;
};

// Layout the implementer left unformatted fails the project's linter, so the project's own
// formatter runs first. Only the brief's own changed files are rewritten: nothing outside its
// scope mutates and change attribution holds.
async function formatFiles(opts: {
  projectDir: string;
  config: Config;
  changedFiles: readonly string[];
  runCommand: ValidationCommandRunner;
  signal: AbortSignal | undefined;
}): Promise<FormatOutcome | undefined> {
  const command = detectFormatFixCommand(opts.projectDir);
  if (command === null) return undefined;
  const formattable = opts.changedFiles.filter((file) => FORMATTABLE_FILE.test(file));
  const start = captureToolFileStart(opts.projectDir);
  const before = await fingerprintFiles(opts.projectDir, formattable, start);
  // A file the brief deleted is not handed over: the formatter fails the whole pass on a missing path.
  const files = formattable.filter((file) => before.get(file) !== 'missing');
  if (files.length === 0) return undefined;
  const parts = parseShellCommand(command);
  const cmd = parts[0];
  if (cmd === undefined) return undefined;
  try {
    await opts.runCommand(cmd, [...parts.slice(1), ...files], {
      cwd: opts.projectDir,
      timeout: opts.config.validation.timeoutMs,
      label: 'format',
      signal: opts.signal,
    });
  } catch (err) {
    return {
      code: 'validation_format_failed',
      message: labelError(
        `Formatting the changed files with ${command} failed; the checks still run`,
        err,
      ),
    };
  }
  const after = await fingerprintFiles(opts.projectDir, files, start);
  const rewritten = files.filter((file) => before.get(file) !== after.get(file));
  if (rewritten.length === 0) return undefined;
  return {
    code: 'validation_formatted',
    message: `Formatted ${countNoun(rewritten.length, 'file')} with ${command}: ${rewritten.join(', ')}`,
  };
}

/** The command that runs the tests of `files`, narrowed when the stack can select them. */
export function planTestCheck(files: readonly string[], ctx: StageContext): TestCheckPlan {
  const resolved = resolveTestCommand(ctx);
  if (resolved === null)
    return {
      kind: 'skip',
      reason: 'no test command for an unrecognised stack; set validation.test_command',
    };
  const target = resolveTestTarget({
    resolved,
    files,
    projectDir: ctx.projectDir,
    config: ctx.config,
    discovered: ctx.discovered,
    stack: ctx.stack,
  });
  if (!target.run) return { kind: 'skip', reason: target.skipReason };
  const narrowing = ctx.stack?.narrowing ?? { kind: 'none' };
  const args = buildTestArgs(resolved, target.targets, narrowing, ctx.projectDir);
  if (args === null) return { kind: 'skip', reason: 'no single cargo command runs these tests' };
  return {
    kind: 'run',
    resolved,
    args,
    command: formatValidationCommand(resolved.cmd, args),
    countsCargoTests: narrowing.kind === 'cargo-target' && target.targets.length > 0,
    narrowed: target.targets.length > 0,
  };
}

/**
 * The `test` checks of reviewer- or consult-written tasks that name no test file in the workspace,
 * resolved the way the run resolves them. A file that a task of `tasks` or `otherFiles` lists is
 * one the run writes, so its check stands. A value of more than one path is `refusedCheckErrors`'
 * to refuse.
 */
export function unresolvedTestCheckErrors(
  tasks: readonly Pick<TaskSpec, 'suggestedFiles' | 'checks'>[],
  ctx: StageContext,
  otherFiles: readonly string[],
): string[] {
  const written = new Set([...otherFiles, ...tasks.flatMap((task) => task.suggestedFiles)]);
  return tasks.flatMap((task) =>
    task.checks
      .filter((check) => {
        if (check.kind !== 'test' || parseShellCommand(check.value).length !== 1) return false;
        const planned = planTestCheck([check.value], ctx);
        return (
          planned.kind === 'skip' &&
          planned.reason === NO_TEST_FILE_FOUND &&
          !written.has(posix.normalize(normalizeProjectRelativePath(check.value)))
        );
      })
      .map(
        (check) =>
          `Check ${check.id} is refused: a \`test\` check names one test file, and \`${check.value}\` is no test file in the workspace, and no task lists it. Set its value to an existing test file, or list the new test file in a task's files.`,
      ),
  );
}

export function createValidator(deps: ValidatorDeps = {}): Validator {
  const commandRunner = deps.runCommand ?? runCommand;
  async function formatChangedFiles(opts: FormatChangedFilesOptions): Promise<void> {
    if (opts.changedFiles.length === 0) return;
    const outcome = await formatFiles({
      projectDir: opts.projectDir,
      config: opts.config,
      changedFiles: opts.changedFiles,
      runCommand: commandRunner,
      signal: opts.signal,
    });
    if (outcome === undefined) return;
    if (outcome.code === 'validation_formatted') {
      createLogger('engine').debug(outcome.code, { message: outcome.message });
      return;
    }
    publishWarning({
      bus: opts.bus,
      phase: opts.phase,
      taskId: opts.task.id,
      message: outcome.message,
      safety: { category: 'validation', code: outcome.code },
    });
  }

  return { formatChangedFiles };
}
