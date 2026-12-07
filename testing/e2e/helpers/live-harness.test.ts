import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { liveRunFailureReason, runLiveRowWithDeadline } from './live-harness.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('live failure evidence', () => {
  const errorEvent = (message: string) => ({
    type: 'error' as const,
    phase: 'planning' as const,
    ts: 1,
    message,
  });

  it('reports a halt before an error event, then the saved failure or last error', () => {
    const issue = makeRecoveryIssue({
      reason: 'planner-call-failed',
      message: 'Planner call failed',
      details: ['CLI exited 1: signed out'],
    });
    expect(
      liveRunFailureReason({
        state: makeWorkflowState({ pendingRecovery: issue }),
        events: [errorEvent('old error')],
      }),
    ).toContain('planner-call-failed: Planner call failed\nCLI exited 1: signed out');
    expect(
      liveRunFailureReason({
        state: makeWorkflowState({
          lastFailure: {
            step: { kind: 'planner', call: 'plan' },
            message: 'transport broke',
            at: new Date().toISOString(),
          },
        }),
        events: [],
      }),
    ).toBe('transport broke');
    expect(
      liveRunFailureReason({ state: null, events: [errorEvent('first'), errorEvent('last')] }),
    ).toBe('last');
    expect(liveRunFailureReason({ state: null, events: [] })).toBeNull();
  });
});

describe('live row deadline', () => {
  it('aborts before Vitest, awaits settlement and prevents the next row from overlapping', async () => {
    vi.useFakeTimers();
    let settle: (() => void) | undefined;
    let firstSignal: AbortSignal | undefined;
    const order: string[] = [];
    const first = runLiveRowWithDeadline({
      timeoutMs: 30_000,
      run: async (signal) => {
        firstSignal = signal;
        order.push('first started');
        await new Promise<void>((resolve) => {
          settle = resolve;
        });
        order.push('first settled');
      },
    });
    const firstRejected = expect(first).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(firstSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(firstSignal?.aborted).toBe(true);
    const second = runLiveRowWithDeadline({
      timeoutMs: 30_000,
      run: async () => {
        order.push('second started');
      },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toEqual(['first started']);
    if (settle === undefined) throw new Error('first row did not start');
    settle();
    await firstRejected;
    await second;
    expect(order).toEqual(['first started', 'first settled', 'second started']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears deadlines on success and rejection and lets later rows run', async () => {
    vi.useFakeTimers();
    await expect(runLiveRowWithDeadline({ timeoutMs: 300_000, run: async () => 42 })).resolves.toBe(
      42,
    );
    await expect(
      runLiveRowWithDeadline({
        timeoutMs: 900_000,
        run: async () => {
          throw new Error('runner failed');
        },
      }),
    ).rejects.toThrow('runner failed');
    await expect(
      runLiveRowWithDeadline({ timeoutMs: 300_000, run: async () => 'next' }),
    ).resolves.toBe('next');
    expect(vi.getTimerCount()).toBe(0);
  });
});
