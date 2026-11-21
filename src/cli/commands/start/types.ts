import type { renderApp } from '../../render/app.js';
import type { runHeadless } from '../../headless/run.js';
import type { initStores } from '../../bootstrap/init.js';
import type { ResolvedSkillSelection } from '../../options/skills.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import type { AttachedInput } from '../../../core/schemas/attachment.js';
import type { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';

export interface StartDeps {
  runHeadless: typeof runHeadless;
  initStores: typeof initStores;
  renderApp: typeof renderApp;
  prepareExecution?: typeof prepareExecution | undefined;
}

export interface DispatchArgs {
  deps: StartDeps;
  projectDir: string;
  feature: string | undefined;
  enrichedFeature: string | undefined;
  plannerContext: string | undefined;
  attachedInputs?: readonly AttachedInput[] | undefined;
  opts: WorkflowOpts;
  skillSelection?: ResolvedSkillSelection | undefined;
}

export type RequiredFeatureDispatchArgs = DispatchArgs & { feature: string };

export type InteractiveDispatchArgs = DispatchArgs;
