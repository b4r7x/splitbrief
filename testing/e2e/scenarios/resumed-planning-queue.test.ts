import { expect, it } from 'vitest';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { queuedUserMessage } from '../../../src/core/queue/state.js';
import { appendMessage } from '../../../src/core/sessions/log/writer.js';
import { transition } from '../../../src/core/state/machine.js';
import { questionsText } from '../../../src/core/state/planning-conversation.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

it('continue keeps a queued instruction through the next clarification', async () => {
  const words = 'Write the greeting in Polish.';
  const expectedPlan = 'Write a Polish greeting.';
  const followUp = {
    id: 'punctuation',
    text: 'Which punctuation?',
    choices: null,
    default: 'Use an exclamation mark',
  };
  const target = createStopContinueFixture(
    () => `import fs from 'node:fs';
      for await (const chunk of process.stdin) void chunk;
      fs.mkdirSync('src', {recursive: true});
      fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
      fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
    {
      builtCli: true,
      isolation: 'none',
      consult: () => `(prompt) => {
        if (prompt.includes('Final Implementation Review')) return undefined;
        if (!prompt.includes(${JSON.stringify(followUp.default)})) {
          return ${JSON.stringify(JSON.stringify({ result: { kind: 'questions', questions: [followUp] } }))};
        }
        const proposal = ${JSON.stringify(PLAN_ANSWER)};
        proposal.result.summary = prompt.includes(${JSON.stringify(words)})
          ? ${JSON.stringify(expectedPlan)} : 'Write an English greeting.';
        return JSON.stringify(proposal);
      }`,
    },
  );
  const home = useTrustHome('resumed-planning-queue');
  const ref = { projectDir: target.projectDir, sessionId: 'paused-greeting' };
  try {
    const queued = queuedUserMessage(plainUserMessage(words), 'planning');
    const question = {
      id: 'audience',
      type: 'input' as const,
      text: 'Who is the greeting for?',
      default: 'A visitor',
    };
    const state = makeWorkflowState({
      phase: 'planning',
      feature: 'Add a greeting helper',
      messageQueue: [queued],
      pendingPlannerConversation: {
        call: 'plan',
        text: questionsText([question]),
        questions: [question],
        answers: [],
        answered: false,
      },
    });
    saveState(ref, transition(state, { type: 'DRAIN_QUEUE', ids: [queued.id] }));
    appendMessage(ref, { role: 'user', phase: 'planning', text: words, queueMessageId: queued.id });
    const result = await cli(target, ['continue', ref.sessionId], {
      json: true,
      timeoutMs: 45_000,
    });
    const { events } = await readRunEvents(ref);
    const summaries = events.flatMap((event) =>
      event.type === 'plan_compiled' ? [event.summary] : [],
    );
    expect(summaries, result.stderr).toEqual([expectedPlan]);
  } finally {
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
}, 60_000);
