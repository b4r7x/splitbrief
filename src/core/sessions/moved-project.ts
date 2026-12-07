import {
  publication,
  publishedPath,
  type Publication,
} from '../../utils/display-text/publication.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import { realpathOrResolve } from '../trust/path-classification.js';
import type { RunRecord } from './run/record.js';

const LEAD = 'This run started in ';
const ACTION =
  'Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.';

export const MOVED_PROJECT_ACTION = 'Move the project back or end the run';

export type ProjectOriginRecord =
  | Pick<RunRecord, 'ref' | 'hydration' | 'retainedProjectDir'>
  | Readonly<{
      projectDir: string;
      workspace?: WorkflowState['workspace'];
      retainedProjectDir?: string | null | undefined;
    }>;

export function movedProjectMessage(dir: string): Publication {
  return publication(LEAD, publishedPath(dir), `. ${ACTION}`);
}

/** The folder a run started in: checkout's workspace.path or the retained workspace record's projectDir. */
export function recordedProjectOrigin(source: ProjectOriginRecord): string | undefined {
  let workspace: WorkflowState['workspace'];
  if ('hydration' in source) {
    if (source.hydration.kind !== 'loaded') return undefined;
    workspace = source.hydration.state.workspace;
  } else {
    workspace = source.workspace;
  }
  if (workspace?.kind === 'checkout') return workspace.path;
  return source.retainedProjectDir ?? undefined;
}

/** The recorded original project directory when the run still sits in another folder. */
export function movedProjectOrigin(source: ProjectOriginRecord): string | undefined {
  const original = recordedProjectOrigin(source);
  if (original === undefined) return undefined;
  const current = 'ref' in source ? source.ref.projectDir : source.projectDir;
  return original === realpathOrResolve(current) ? undefined : original;
}
