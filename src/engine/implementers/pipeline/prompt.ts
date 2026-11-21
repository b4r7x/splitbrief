import type { ImplementerOptions, RetryOptions } from '../types.js';
import type { ImplementerWriteMode } from '../../../core/schemas/runner/implementer.js';
import type { ProjectContext } from '../../../core/state/types.js';
import type { BuildOutputContract } from '../file-bundle/contract.js';
import { formatTaskPrompt, formatRetryPrompt } from '../../spec/prompts/task.js';
import { skillsForSeat } from '../../orchestrator/run/skills-context.js';
import { worksInPlace } from './checkout-guard.js';

export function buildSeatPromptContext(opts: ImplementerOptions): ProjectContext {
  return {
    ...opts.context,
    skillsContext: skillsForSeat(opts.context, opts.config.implementer, opts.projectDir),
  };
}

export function taskPrompt(
  opts: ImplementerOptions,
  writesFiles: ImplementerWriteMode,
  outputContract: BuildOutputContract,
): string {
  return formatTaskPrompt({
    task: opts.task,
    context: buildSeatPromptContext(opts),
    contextLength: opts.config.implementer.contextLength,
    languageContext: opts.languageContext,
    writesFiles,
    outputContract,
    plan: opts.plan,
    inPlace: worksInPlace(opts),
  });
}

export function retryPrompt(
  opts: RetryOptions,
  writesFiles: ImplementerWriteMode,
  outputContract: BuildOutputContract,
): string {
  return formatRetryPrompt({
    task: opts.task,
    context: buildSeatPromptContext(opts),
    error: opts.error,
    attempt: opts.attempt,
    kind: opts.kind,
    contextLength: opts.config.implementer.contextLength,
    languageContext: opts.languageContext,
    writesFiles,
    outputContract,
    plan: opts.plan,
    inPlace: worksInPlace(opts),
  });
}
