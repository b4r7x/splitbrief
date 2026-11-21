import { selectBuildOutputContract } from '../../implementers/file-bundle/contract.js';
import { apiBuildTargets } from '../../providers/api/budget.js';
import { estimateBundleOutputReserve } from '../../providers/api/budget.js';
import type { ResolvedImplementerProfile } from '../../../core/config/accessors/implementer-profiles.js';
import { missingRunnerCredential } from '../../../core/config/accessors/runner-credentials.js';
import { estimateTokens } from '../../../core/tokens/estimate.js';
import { buildImplementerSystemPreamble } from '../../spec/prompts/system.js';
import { formatTaskPrompt } from '../../spec/prompts/task.js';
import { buildLanguageContext } from '../../spec/prompts/language-context.js';
import type { ProfileFit, RouteTaskOptions } from './types.js';
import type { CurrentCodeContextMode, TaskContextFit } from '../../../core/schemas/enums.js';
import { profileEffectiveModelId, resolveProfileContextLength } from './context-length.js';
import {
  estimateFormattedTaskPromptTokens,
  classifyContextFit,
  contextFitRequirement,
} from './estimation.js';
import { currentCodeContextMode } from './headings.js';
import { skillsForSeat } from '../run/skills-context.js';
import { requiredWriteModeForTask } from './decision.js';

function determineFit(opts: {
  currentCodeTruncated: boolean;
  mode: CurrentCodeContextMode;
  formattedFit: TaskContextFit;
  untruncatedFit: TaskContextFit;
}): TaskContextFit {
  const { currentCodeTruncated, mode, formattedFit, untruncatedFit } = opts;
  if (currentCodeTruncated && untruncatedFit === 'overflow') return 'overflow';
  if (formattedFit === 'fits' && mode !== 'whole-file' && untruncatedFit !== 'fits') return 'tight';
  return formattedFit;
}

export function assessProfile(
  opts: RouteTaskOptions,
  profile: ResolvedImplementerProfile,
): ProfileFit {
  const { contextLength, usedConservativeContextLength } = resolveProfileContextLength(
    profile,
    opts.conservativeContextLength,
    opts.modelCache,
    opts.detectedContextLength,
  );
  // With no Prompt budget the prompt is sent whole, so the estimate counts the whole prompt.
  const userBudget = profile.config.contextLength !== undefined;
  const modelId = profileEffectiveModelId(profile);
  const languageContext = opts.languageContext ?? buildLanguageContext(undefined);
  const writesFiles = profile.capabilities.writesFiles;
  const outputContract = selectBuildOutputContract({
    extractsCode: writesFiles === 'extracted-code',
    backendKind: profile.config.kind,
  });
  const context = {
    ...opts.context,
    skillsContext: skillsForSeat(opts.context, profile.config, opts.context.dir),
  };
  const untruncatedEstimatedTokens = estimateFormattedTaskPromptTokens({
    task: opts.task,
    context,
    languageContext,
    modelId,
    writesFiles,
    outputContract,
    plan: opts.plan,
  });
  const prompt = formatTaskPrompt({
    task: opts.task,
    context,
    contextLength: userBudget ? contextLength : undefined,
    languageContext,
    writesFiles,
    outputContract,
    plan: opts.plan,
  });
  // Routing runs before the isolation directory exists; the project path stands in for its length.
  const estimatedTokens =
    estimateTokens(
      buildImplementerSystemPreamble(
        languageContext,
        writesFiles,
        opts.context.dir,
        outputContract,
      ),
      modelId,
    ) + estimateTokens(prompt, modelId);
  const mode =
    outputContract === 'file-bundle-v1'
      ? opts.task.currentCode ||
        opts.task.suggestedFiles.some((path) => opts.task.currentCodeByFile?.[path] !== undefined)
        ? 'whole-file'
        : 'none'
      : currentCodeContextMode(opts.task, prompt);
  const currentCodeTruncated = mode === 'truncated';
  const outputReserve =
    outputContract === 'file-bundle-v1'
      ? estimateBundleOutputReserve(apiBuildTargets(opts.task), modelId)
      : 0;
  const inputBudget = contextLength - outputReserve;
  const formattedFit = classifyContextFit(estimatedTokens, inputBudget, opts);
  const untruncatedFit = classifyContextFit(untruncatedEstimatedTokens, inputBudget, opts);
  const fit = determineFit({ currentCodeTruncated, mode, formattedFit, untruncatedFit });
  const contextOverflow =
    userBudget && fit === 'overflow'
      ? {
          requiredTokens:
            outputReserve +
            contextFitRequirement(
              currentCodeTruncated
                ? Math.max(estimatedTokens, untruncatedEstimatedTokens)
                : estimatedTokens,
              opts,
            ),
          availableTokens: contextLength,
        }
      : undefined;
  const requiredWriteMode = requiredWriteModeForTask(opts.task);
  const credentialFailure = credentialFailureReason(profile);
  const capabilityFailure =
    requiredWriteMode === 'direct' && profile.capabilities.writesFiles !== 'direct'
      ? `Task scope requires direct file writes; profile writes via ${profile.capabilities.writesFiles}`
      : outputContract === 'legacy-code-v1' && opts.task.suggestedFiles.length > 1
        ? 'Task requires a multi-file bundle; profile only extracts a single file'
        : undefined;

  return {
    profile,
    estimatedTokens,
    untruncatedEstimatedTokens,
    contextLength,
    contextOverflow,
    currentCodeTruncated,
    currentCodeContextMode: mode,
    usedConservativeContextLength,
    requiredWriteMode,
    credentialFailure,
    capabilityFailure,
    fit,
  };
}

function credentialFailureReason(profile: ResolvedImplementerProfile): string | undefined {
  const missing = missingRunnerCredential(profile.config);
  if (!missing) return undefined;
  const credentialTarget = missing.envVar
    ? `profile apiKey or ${missing.envVar}`
    : 'profile apiKey';
  return `${missing.providerDisplayName} credentials are missing; set ${credentialTarget}`;
}
