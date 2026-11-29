import { expect, it } from 'vitest';
import { makeLegacyV3State } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { queuedUserMessage } from '../../../src/core/queue/state.js';
import { appendMessage } from '../../../src/core/sessions/log/writer.js';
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

it('continue keeps a v3 queued instruction through a clarification', async () => {
  const words = 'Write the greeting in Polish.';
  const expected = 'Write a Polish greeting.';
  const question = { id: 'audience', text: 'For whom?', choices: null, default: 'A visitor' };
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
        if (!prompt.includes(${JSON.stringify(question.default)})) {
          return JSON.stringify({ result: { kind: 'questions', questions: [${JSON.stringify(question)}] } });
        }
        const plan = ${JSON.stringify(PLAN_ANSWER)};
        plan.result.summary = prompt.includes(${JSON.stringify(words)})
          ? ${JSON.stringify(expected)} : 'Write an English greeting.';
        return JSON.stringify(plan);
      }`,
    },
  );
  const home = useTrustHome('continue-v3-queue');
  const ref = { projectDir: target.projectDir, sessionId: 'paused-greeting' };
  try {
    const queued = queuedUserMessage(plainUserMessage(words), 'planning');
    saveState(ref, {
      ...makeLegacyV3State('Add a greeting helper'),
      phase: 'planning',
      messageQueue: [{ ...queued, drainedAt: queued.queuedAt }],
    });
    appendMessage(ref, { role: 'user', phase: 'planning', text: words, queuedAt: queued.queuedAt });
    const result = await cli(target, ['continue', ref.sessionId], {
      json: true,
      timeoutMs: 45_000,
    });
    const { events } = await readRunEvents(ref);
    const summaries = events.flatMap((e) => (e.type === 'plan_compiled' ? [e.summary] : []));
    expect(summaries, result.stderr).toEqual([expected]);
  } finally {
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
}, 60_000);
