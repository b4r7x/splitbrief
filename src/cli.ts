#!/usr/bin/env node

import './node-env.js';
import { Command, CommanderError } from 'commander';
import { pruneClipboardImages } from './core/attachments/clipboard-retention.js';
import { plainTheme } from './core/theme/resolve.js';
import { paint } from './core/theme/paint.js';
import { registerStartCommand } from './cli/commands/start/register.js';
import { registerDoctorCommand } from './cli/commands/doctor/register.js';
import { registerSpecCommand } from './cli/commands/spec.js';
import { registerInitCommand } from './cli/commands/init.js';
import { registerStatusCommand } from './cli/commands/status.js';
import { registerResumeCommand } from './cli/commands/resume.js';
import { registerReviewCommand } from './cli/commands/review.js';
import { registerContinueCommand } from './cli/commands/continue/register.js';
import { isCliError } from './cli/errors.js';
import { assertSupportedNodeVersion } from './cli/node-guard.js';
import { assertNotMistypedCommand } from './cli/unknown-command.js';
import { valueTakingFlags } from './cli/options/workflow.js';
import { HELP_EXAMPLES } from './cli/help-examples.js';
import { watchSlowProbeLines } from './cli/slow-probe-line.js';
import { installProcessStop } from './cli/render/process-lifecycle.js';
import { errorText } from './utils/format/errors.js';
import { publishTerminalDiagnostic } from './utils/display-text/diagnostic.js';
import { publicationRecord } from './utils/display-text/publication.js';
import { createLogger } from './lib/logger.js';
import { getSplitbriefVersion } from './core/version.js';
import { SPLITBRIEF_IDENTITY } from './core/identity.js';
import { SIGNAL_EXIT_CODE } from './lib/process/signals.js';

const program = new Command().exitOverride();

program
  .name(SPLITBRIEF_IDENTITY.executable)
  .version(getSplitbriefVersion())
  .description(
    `${SPLITBRIEF_IDENTITY.displayName} — an orchestrator of two coding tools: one plans and reviews, the other executes, and it holds the contract, validation, retry, escalation and evidence`,
  );

program.addHelpText('after', HELP_EXAMPLES);

registerStartCommand(program);
registerDoctorCommand(program);
registerSpecCommand(program);
registerInitCommand(program);
registerStatusCommand(program);
registerResumeCommand(program);
registerReviewCommand(program);
registerContinueCommand(program);

const isProcessStopping = installProcessStop((code) => process.exit(code));
const exitStillOrderly = () =>
  !isProcessStopping() && !Object.values(SIGNAL_EXIT_CODE).includes(Number(process.exitCode));

async function main(): Promise<void> {
  assertSupportedNodeVersion();
  assertNotMistypedCommand(
    process.argv.slice(2),
    program.commands.flatMap((command) => [command.name(), ...command.aliases()]),
    valueTakingFlags(program),
  );
  watchSlowProbeLines((line) => process.stderr.write(`${line}\n`));
  let orderly = true;
  try {
    await program.parseAsync();
  } catch (err) {
    orderly = isCliError(err);
    throw err;
  } finally {
    if (orderly) await pruneClipboardImages(exitStillOrderly);
  }
}

main().catch((err) => {
  if (isProcessStopping()) return;
  if (err instanceof CommanderError) {
    process.exitCode = err.exitCode;
    return;
  }
  const message = publishTerminalDiagnostic(errorText(err), { preserveLineBreaks: true });
  // No-op for a fatal before the logger starts. canonicalizeProjectDir starts it at the git
  // repository root only: configuring from cwd would create .splitbrief outside the project.
  createLogger('cli').error(
    'fatal',
    publicationRecord({
      message,
      stack: err instanceof Error ? err.stack : undefined,
    }),
  );
  const theme = plainTheme();
  console.error(`${paint(theme.error, 'Error:')} ${message}`);
  process.exit(isCliError(err) ? err.exitCode : 1);
});
