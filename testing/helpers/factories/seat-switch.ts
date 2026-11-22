import { switchSeatAndPrepareResume } from '../../../src/engine/orchestrator/recovery/seat/switch/resume.js';
import type { PreparationPolicy } from '../../../src/engine/runners/prepare-execution/types.js';
import { makePreparedExecution } from './prepared-execution.js';

export function switchFromCommand(
  input: Pick<
    Parameters<typeof switchSeatAndPrepareResume>[0],
    'projectDir' | 'sessionId' | 'state' | 'bus' | 'config' | 'candidate'
  > &
    Pick<PreparationPolicy, 'modelCache'>,
) {
  return switchSeatAndPrepareResume({
    ...input,
    selection: 'command',
    signal: new AbortController().signal,
    policy: {
      purpose: 'resume',
      interaction: 'headless',
      allowRepoRunners: false,
      allowHooks: false,
      unverifiedAuth: 'denied',
      modelCache: input.modelCache,
    },
    prepare: async (preparation) => ({
      kind: 'prepared',
      execution: makePreparedExecution({
        projectDir: input.projectDir,
        sessionId: input.sessionId,
        feature: preparation.feature,
        config: preparation.effectiveConfig,
        purpose: 'resume',
      }),
    }),
  });
}
