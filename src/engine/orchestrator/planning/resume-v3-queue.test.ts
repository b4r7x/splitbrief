import { expect, it } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal } from '#testing/helpers/factories/plan.js';
import { makeLegacyV3State } from '#testing/helpers/factories/workflow-state.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  TEST_METADATA,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { setupProject } from '#testing/helpers/planning-phase.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { scriptedTypedCall } from '#testing/helpers/typed-planner.js';
import { queuedUserMessage } from '../../../core/queue/state.js';
import { appendMessage } from '../../../core/sessions/log/writer.js';
import { loadState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { buildResumeContext } from '../transcript/rebuild.js';
import { runPlanningSession } from './session.js';

it('review F1: both fresh calls retain a delivered v3 queue entry identified by its timestamp', async () => {
  const ref = setupProject([]);
  try {
    const words = 'Write the greeting in Polish.';
    const queued = queuedUserMessage(plainUserMessage(words), 'planning');
    saveState(ref, {
      ...makeLegacyV3State('Add a greeting helper'),
      phase: 'planning',
      messageQueue: [{ ...queued, drainedAt: queued.queuedAt }],
    });
    appendMessage(ref, { role: 'user', phase: 'planning', text: words, queuedAt: queued.queuedAt });
    const state = loadState(ref);
    if (!state) throw new Error('The v3 state did not load');
    const calls = scriptedTypedCall([
      {
        kind: 'questions',
        questions: [{ id: 'audience', text: 'For whom?', choices: null, default: 'A visitor' }],
      },
      makePlanProposal(),
    ]);
    await runPlanningSession({
      state,
      feature: state.feature,
      planner: makePlanner({ typedCall: calls.typedCall }),
      wctx: {
        ...ref,
        config: makeNoValidationConfig(),
        bus: makeBusRecorder().bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        callbacks: makeCallbacks({ onPlannerReply: async () => plainUserMessage('A visitor') })
          .callbacks,
        resumeHolder: await buildResumeContext({ ref }),
      },
    });
    const copies = calls.prompts.map((prompt, index) => {
      const history = calls.contexts[index]?.priorMessages ?? [];
      return [...history.map(({ content }) => content), prompt].join('\n').split(words).length - 1;
    });
    expect(copies).toEqual([1, 1]);
  } finally {
    cleanupTempDir(ref.projectDir);
  }
});
