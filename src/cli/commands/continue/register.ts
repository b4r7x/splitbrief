import { registerClipboardProject } from '../../../core/attachments/clipboard-retention.js';
import type { Command } from 'commander';
import { canonicalizeProjectDir } from '../../setup.js';
import { addWorkflowOptions } from '../../options/workflow.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import { continueCommand, defaultContinueDeps, type ContinueDeps } from './command.js';

export function registerContinueCommand(
  program: Command,
  deps: ContinueDeps = defaultContinueDeps,
): void {
  addWorkflowOptions(
    program
      .command('continue [session-id]')
      .description('Continue a run by id, with recovery and Apply actions'),
  ).action(async (sessionId: string | undefined, opts: WorkflowOpts) => {
    const projectDir = await canonicalizeProjectDir(opts);
    await registerClipboardProject(projectDir);
    await continueCommand(sessionId, { ...opts, projectDir }, deps);
  });
}
