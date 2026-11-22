import { stat } from 'node:fs/promises';
import { imageLegend } from '../../../core/attachments/references.js';
import { resolveImplementerProfiles } from '../../../core/config/accessors/implementer-profiles.js';
import { resolveApproveLevel } from '../../../core/config/runtime/resolve.js';
import {
  PLAN_JSON_FILE,
  RESEARCH_FILE,
  SPEC_FILE,
  PLAN_FILE,
  TASKS_FILE,
} from '../../../core/paths.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import { PLAN_ANSWER_JSON_SCHEMA } from '../../../core/schemas/plan.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { type SpecFileRef, readSpecFile } from '../../../core/sessions/spec-files.js';
import { isSessionConversation } from '../../../core/state/planning-conversation.js';
import { hasErrnoCode } from '../../../utils/errno.js';
import { absolutePathsNamed } from '../../planners/api-context/mentions.js';
import { buildProjectContextMarkdown } from '../../planners/context.js';
import type { PriorMessage, Planner } from '../../planners/types.js';
import { fallbackInstruction } from '../../runners/typed-output.js';
import { buildProjectLanguageContext } from '../../spec/prompts/language-context.js';
import {
  type BuildSeat,
  planHistory,
  buildPlanSessionPrompt,
} from '../../spec/prompts/plan-session.js';
import {
  resolveProfileContextLength,
  profileEffectiveModelId,
} from '../context-routing/context-length.js';
import { skillsForSeat } from '../run/skills-context.js';
import type { PlannerCallbacksContext } from '../types.js';
import { apiPlanningPacket } from './api-packet.js';
import { plannerRejectionContext } from './call-loop.js';
import type { PlanCheckContext } from './types.js';

function buildSeat(wctx: PlanCheckContext): BuildSeat {
  const profile = resolveImplementerProfiles(wctx.config).defaultProfile;
  const window = resolveProfileContextLength(
    profile,
    undefined,
    wctx.modelCache,
    wctx.detectedContextLength,
  );
  return {
    model: profileEffectiveModelId(profile),
    contextTokens: window.usedConservativeContextLength ? undefined : window.contextLength,
    writesFiles: profile.capabilities.writesFiles,
  };
}

/**
 * What an older multi-step planning chain of this run wrote: its documents and the conversation it
 * was holding, its open question answered by `answer` when the run continued with one. A run that
 * already has `plan.json` wrote its documents itself.
 */
export function earlierPlanning(
  ref: SpecFileRef,
  state: WorkflowState,
  answer: string | undefined,
): string | undefined {
  if (readSpecFile(ref, PLAN_JSON_FILE) !== null) return undefined;
  const documents = [RESEARCH_FILE, SPEC_FILE, PLAN_FILE, TASKS_FILE].flatMap((file) => {
    const text = readSpecFile(ref, file)?.trim();
    return text === undefined || text === '' ? [] : [`### ${file}\n${text}`];
  });
  const conversation = state.pendingPlannerConversation;
  if (conversation !== undefined && !isSessionConversation(conversation)) {
    const rounds = [
      ...conversation.answers,
      ...(conversation.answered
        ? []
        : [{ reply: conversation.text, answer: answer ?? '(not answered)' }]),
    ];
    documents.push(planHistory(rounds));
  }
  return documents.length === 0 ? undefined : documents.join('\n\n');
}

/**
 * The text of one planning session turn: `turn` places the session prompt in the turn that carries
 * it, and `priorMessages` is the transcript the call is sent with.
 */
export type PlanTurnText = (
  turn: (prompt: string) => string,
  priorMessages?: readonly PriorMessage[] | undefined,
  images?: readonly Attachment[],
) => Promise<string>;

/**
 * The session prompt every turn of a planning session carries, for the run and for `splitbrief
 * spec` alike. A planner that reads no files of its own gets the current source of what the request
 * names, measured against its context inside the very turn that is sent; any other planner reads the
 * project itself.
 */
export async function planTurnText(opts: {
  wctx: PlanCheckContext & Pick<PlannerCallbacksContext, 'sessionId' | 'signal'>;
  planner: Pick<Planner, 'resolvePlanningContext'>;
  feature: string;
  language: string | undefined;
  earlierPlanning?: string | undefined;
  steer?: string | undefined;
  onWarn: (message: string) => void;
}): Promise<PlanTurnText> {
  const { wctx, planner } = opts;
  const { workspaceDir: projectDir = wctx.projectDir, config } = wctx;
  const languageContext = buildProjectLanguageContext(projectDir, opts.language);
  const resolveSkills = () => skillsForSeat(wctx.skills, config.planner, projectDir);
  const compose = (projectContext: string, skillsContext: string | undefined): string =>
    plannerRejectionContext(wctx) +
    buildPlanSessionPrompt({
      feature: opts.feature,
      projectContext,
      languageContext,
      build: buildSeat(wctx),
      approvesPlan: resolveApproveLevel(config) === 'plan',
      skillsContext,
      earlierPlanning: opts.earlierPlanning,
    });
  if (planner.resolvePlanningContext === undefined) {
    const projectContext = await buildProjectContextMarkdown(projectDir);
    return async (turn) => turn(compose(projectContext, resolveSkills()));
  }
  const entries = await Promise.all(
    absolutePathsNamed([opts.feature, opts.steer].join('\n')).map(async (path) => {
      try {
        const stats = await stat(path);
        return stats.isFile() || stats.isDirectory() ? [path] : [];
      } catch (err) {
        if (hasErrnoCode(err, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM')) {
          return [];
        }
        throw err;
      }
    }),
  );
  const paths = entries.flat();
  if (paths.length > 0) {
    opts.onWarn(
      `The plan seat reads no files, so it cannot open ${paths.join(', ')}. Put @ before a file path to attach its text.`,
    );
  }
  const context = await planner.resolvePlanningContext(wctx.signal);
  return async (turn, priorMessages, images = []) => {
    const skillsContext = resolveSkills();
    const suffix = fallbackInstruction(PLAN_ANSWER_JSON_SCHEMA) + imageLegend(images);
    const projectContext = await apiPlanningPacket({
      projectDir,
      context,
      // A tool that refuses the native schema gets it as text, so the measure carries it too.
      compose: (packet) => turn(compose(packet, skillsContext)) + suffix,
      request: opts.feature,
      earlierPlanning: opts.earlierPlanning,
      steer: opts.steer,
      priorMessages,
      skills: skillsContext,
    });
    return turn(compose(projectContext, skillsContext));
  };
}
