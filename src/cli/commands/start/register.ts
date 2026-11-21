import { registerClipboardProject } from '../../../core/attachments/clipboard-retention.js';
import type { Command } from 'commander';
import { addWorkflowOptions } from '../../options/workflow.js';
import { resolveSkillSelection } from '../../options/skills.js';
import { canonicalizeProjectDir } from '../../setup.js';
import { initStores } from '../../bootstrap/init.js';
import { runHeadless } from '../../headless/run.js';
import { renderApp } from '../../render/app.js';
import { formatAtFileRefusal, parseAtFiles } from './at-files.js';
import { attachmentsStore } from '../../../stores/workflow/attachments.js';
import { cliError } from '../../errors.js';
import { stripTerminalControls } from '../../../utils/display-text/sanitize.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { AttachedInput } from '../../../core/schemas/attachment.js';
import { runHeadlessStart } from './streaming.js';
import { runInteractiveStart } from './interactive.js';
import type { StartDeps } from './types.js';
import { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';

export const defaultStartDeps: StartDeps = {
  runHeadless,
  initStores,
  renderApp,
  prepareExecution,
};

export function registerStartCommand(program: Command, deps: StartDeps = defaultStartDeps): void {
  addWorkflowOptions(
    program
      .command('start [feature] [files...]', { isDefault: true })
      .description('Full workflow: the planner plans and reviews, the implementer executes'),
  ).action(async (feature: string | undefined, files: string[], opts: WorkflowOpts) => {
    const headlessMode = opts.json === true ? 'json' : opts.plain === true ? 'plain' : undefined;
    await startCommand({ feature, files, opts, headlessMode, deps });
  });
}

async function startCommand({
  feature,
  files,
  opts,
  headlessMode,
  deps,
}: {
  feature: string | undefined;
  files: string[];
  opts: WorkflowOpts;
  headlessMode: 'json' | 'plain' | undefined;
  deps: StartDeps;
}): Promise<void> {
  if (!feature && files.length > 0) {
    throw cliError(
      'Cannot start: the feature description is empty. Put the feature description first: splitbrief start "<feature>" @<file>',
      2,
    );
  }
  if (headlessMode !== undefined && !feature) {
    throw cliError(`--${headlessMode} requires a feature argument`);
  }
  if (feature?.startsWith('@') && feature.length > 1) {
    throw cliError(
      `Cannot start: @${stripTerminalControls(feature.slice(1))} is a file reference, not a feature description. Put the feature description first: splitbrief start "<feature>" @<file>`,
      2,
    );
  }

  const projectDir = await canonicalizeProjectDir(opts);
  await registerClipboardProject(projectDir);
  const skillSelection =
    opts.skills === undefined ? undefined : await resolveSkillSelection(projectDir, opts.skills);

  let enrichedFeature = feature;
  let plannerContext: string | undefined;
  let attachedInputs: AttachedInput[] | undefined;
  if (feature && files.length > 0) {
    const parsed = parseAtFiles(feature, files, projectDir);
    if (parsed.errors.length > 0) {
      throw cliError(formatAtFileRefusal(parsed.errors), 2);
    }
    enrichedFeature = parsed.feature;
    if (parsed.textContext) plannerContext = parsed.textContext;
    if (parsed.attachedInputs.length > 0) attachedInputs = parsed.attachedInputs;
    for (const att of parsed.attachments) {
      attachmentsStore.add(att);
    }
  }

  const dispatch = {
    deps,
    projectDir,
    feature,
    enrichedFeature,
    plannerContext,
    ...(attachedInputs !== undefined && { attachedInputs }),
    opts,
    skillSelection,
  };
  if (headlessMode !== undefined && feature) {
    await runHeadlessStart({ ...dispatch, feature, mode: headlessMode });
    return;
  }

  await runInteractiveStart(dispatch);
}
