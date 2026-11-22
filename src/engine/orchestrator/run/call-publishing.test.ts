import { describe, expect, it, vi } from 'vitest';
import { makeBusRecorder, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { createRunnerCallRecorder } from '../../calls/recorder/create.js';
import type { Reviewer } from '../../planners/reviewer.js';
import type { PlannerOutputCallbacks, TypedCallContext } from '../../planners/types.js';
import type { TypedSeatCall } from '../../runners/typed-output.js';
import { createBusTextHandler } from '../publish/runner.js';
import { withPlannerCallPublishing, withReviewerCallPublishing } from './call-publishing.js';

const TYPED_ANSWER = '{"id":"V3","command":"npm test","declined":[]}';

/** A typed call that streams its whole answer through the seat's text callback. */
function streamingTypedCall(ctx: TypedCallContext): TypedSeatCall {
  return {
    seat: ctx.seat,
    typedOutput: 'fallback',
    canResume: false,
    invoke: async () => {
      ctx.callbacks.onOutput(TYPED_ANSWER);
      return makeRunnerCallResult({ status: 'completed', text: TYPED_ANSWER });
    },
  };
}

function streamingReviewer(): Reviewer {
  return {
    review: async (_prompt: string, _projectDir: string, callbacks: PlannerOutputCallbacks) => {
      callbacks.onOutput('### Verdict\npass\n');
      return { text: '### Verdict\npass\n', usage: null };
    },
    typedCall: streamingTypedCall,
  };
}

describe('call publishing', () => {
  it('publishing preserves availability without exposing getVersion', async () => {
    const { bus } = makeBusRecorder();
    const planner = withPlannerCallPublishing(makePlanner(), { bus, getPhase: () => 'planning' });

    await expect(planner.isAvailable()).resolves.toBe(true);
    expect(planner).not.toHaveProperty('getVersion');
  });

  it('publishing preserves an unavailable planner and its reason', async () => {
    const { bus } = makeBusRecorder();
    const unavailable = makePlanner({
      isAvailable: async () => false,
      unavailabilityReason: () => 'The planner is unavailable.',
    });
    const planner = withPlannerCallPublishing(unavailable, { bus, getPhase: () => 'planning' });

    await expect(planner.isAvailable()).resolves.toBe(false);
    expect(planner.unavailabilityReason?.()).toBe('The planner is unavailable.');
  });

  it('uses the review call directory for file activity paths', async () => {
    const { bus, events } = makeBusRecorder();
    const reviewer = withReviewerCallPublishing(
      {
        ...streamingReviewer(),
        review: async (_prompt, projectDir, callbacks) => {
          callbacks.onCallEvent?.({
            type: 'call_tool_use_delta',
            ts: 0,
            callId: 'review-read',
            role: 'review',
            backendKind: 'cli',
            channel: 'tool',
            toolUseId: 'read-doc',
            name: 'Read',
            inputDelta: JSON.stringify({ file_path: `${projectDir}/docs/TESTING.md` }),
          });
          return { text: 'pass', usage: null };
        },
      },
      { bus, getPhase: () => 'final-review' },
    );

    await reviewer.review('review', '/state/trees/app/review-workspace', { onOutput: () => {} });

    expect(events.filter((event) => event.type === 'runner_call_activity')).toEqual([
      expect.objectContaining({ target: 'docs/TESTING.md', label: 'reading docs/TESTING.md' }),
    ]);
  });

  it('streams no text from a wrapped reviewer typed call', async () => {
    const { bus, events } = makeBusRecorder();
    const reviewer = withReviewerCallPublishing(streamingReviewer(), {
      bus,
      getPhase: () => 'final-review',
    });

    await reviewer
      .typedCall({
        projectDir: '/project',
        seat: 'reviewer',
        callbacks: { onOutput: createBusTextHandler({ bus, phase: 'final-review' }) },
      })
      .invoke({ prompt: 'plan the checks' });

    expect(events.filter((event) => event.type === 'planner_text')).toHaveLength(0);
  });

  it('streams no text from a wrapped planner typed call', async () => {
    const { bus, events } = makeBusRecorder();
    const planner = withPlannerCallPublishing(makePlanner({ typedCall: streamingTypedCall }), {
      bus,
      getPhase: () => 'final-review',
    });

    await planner
      .typedCall({
        projectDir: '/project',
        seat: 'reviewer',
        callbacks: { onOutput: createBusTextHandler({ bus, phase: 'final-review' }) },
      })
      .invoke({ prompt: 'plan the checks' });

    expect(events.filter((event) => event.type === 'planner_text')).toHaveLength(0);
  });

  it.each(['inherited', 'explicit'] as const)(
    'publishes each %s reviewer event once and notifies the call observer',
    async (source) => {
      const { bus, events } = makeBusRecorder();
      const onCallEvent = vi.fn();
      const publishing = { bus, getPhase: () => 'final-review' as const };
      const typedCall: Reviewer['typedCall'] = (ctx) => ({
        ...streamingTypedCall(ctx),
        invoke: async () => {
          const recorder = createRunnerCallRecorder({
            context: {
              callId: 'attempt-1',
              role: 'review',
              backendKind: 'cli',
              runnerName: 'Cursor',
            },
            onEvent: ctx.callbacks.onCallEvent,
          });
          recorder.toolUseDone({
            toolUse: {
              id: 'denied-read',
              name: 'read',
              input: { path: 'frame.png' },
              output: { error: { message: 'Permission denied' } },
            },
          });
          return recorder.finishCompleted();
        },
      });
      const reviewer =
        source === 'inherited'
          ? withPlannerCallPublishing(makePlanner({ typedCall }), publishing)
          : withReviewerCallPublishing({ ...streamingReviewer(), typedCall }, publishing);

      await reviewer
        .typedCall({
          projectDir: '/project',
          seat: 'reviewer',
          callbacks: { onOutput: () => {}, onCallEvent },
        })
        .invoke({ prompt: 'Review the change' });

      expect(events.filter((event) => event.type === 'runner_call_tool_use')).toEqual([
        expect.objectContaining({
          stage: 'done',
          toolUse: expect.objectContaining({ output: { error: { message: 'Permission denied' } } }),
        }),
      ]);
      expect(onCallEvent.mock.calls.map(([event]) => event.type)).toEqual([
        'call_started',
        'call_tool_use_done',
        'call_completed',
      ]);
    },
  );

  it('still streams the text of a wrapped reviewer review call', async () => {
    const { bus, events } = makeBusRecorder();
    const reviewer = withReviewerCallPublishing(streamingReviewer(), {
      bus,
      getPhase: () => 'final-review',
    });

    await reviewer.review('review the diff', '/project', {
      onOutput: createBusTextHandler({ bus, phase: 'final-review' }),
    });

    expect(
      events.filter((event) => event.type === 'planner_text' && event.text.includes('pass')),
    ).toHaveLength(1);
  });
});
