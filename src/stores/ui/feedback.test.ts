import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { taskId } from '../../core/schemas/task.js';
import type { RunRecord } from '../../core/sessions/run/record.js';
import { feedbackStore } from './feedback.js';
import { publishFeedbackReset } from '../channels/feedback.js';
import { routerStore } from '../navigation/router.js';

describe('feedbackStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    feedbackStore.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('covers set/auto-clear/error/reset end-to-end', () => {
    feedbackStore.setInfo('saved');
    expect(feedbackStore.get().message).toBe('saved');
    expect(feedbackStore.get().severity).toBe('info');

    // Informational messages auto-clear after 3s.
    vi.advanceTimersByTime(3000);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');

    feedbackStore.setError('persistent');
    feedbackStore.setError(null);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');

    feedbackStore.setTransientError('temporary failure');
    expect(feedbackStore.get().message).toBe('temporary failure');
    expect(feedbackStore.get().severity).toBe('error');
    vi.advanceTimersByTime(3000);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');

    // reset cancels the pending auto-clear timer and clears state.
    feedbackStore.setInfo('will be cleared');
    feedbackStore.reset();
    expect(feedbackStore.get().message).toBeNull();
    vi.advanceTimersByTime(3000);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');
  });

  it('setError auto-clears after the 5s error TTL', () => {
    feedbackStore.setError('persistent');
    expect(feedbackStore.get().message).toBe('persistent');
    expect(feedbackStore.get().severity).toBe('error');

    vi.advanceTimersByTime(4999);
    expect(feedbackStore.get().message).toBe('persistent');

    vi.advanceTimersByTime(1);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');
  });

  it('transient errors keep the 3s TTL', () => {
    feedbackStore.setTransientError('temporary failure');
    expect(feedbackStore.get().message).toBe('temporary failure');

    vi.advanceTimersByTime(2999);
    expect(feedbackStore.get().message).toBe('temporary failure');

    vi.advanceTimersByTime(1);
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');
  });

  it('keeps a long message on screen long enough to read it', () => {
    const long =
      'Saved BUILD · OpenCode CLI · Claude Haiku 4.5 · via anthropic to .splitbrief/config.yaml · OpenCode CLI has no credential for anthropic — run opencode auth login anthropic before start';
    feedbackStore.setInfo(long);

    vi.advanceTimersByTime(10_000);
    expect(feedbackStore.get().message).toBe(long);

    vi.advanceTimersByTime(5_000);
    expect(feedbackStore.get().message).toBeNull();
  });

  it('holds an info message until its caller clears it or a newer message replaces it', () => {
    const notice = 'plan.json open in cursor. Close the file to apply changes.';
    feedbackStore.holdInfo(notice);
    vi.advanceTimersByTime(600_000);
    expect(feedbackStore.get()).toEqual({ message: notice, severity: 'info' });

    feedbackStore.setInfo('Copied');
    vi.advanceTimersByTime(3000);
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });

    feedbackStore.holdInfo(notice);
    feedbackStore.setInfo(null);
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
  });

  it('a later setError replaces a pending setInfo', () => {
    feedbackStore.setInfo('saved');
    feedbackStore.setError('Connection lost');

    expect(feedbackStore.get().message).toBe('Connection lost');
    expect(feedbackStore.get().severity).toBe('error');

    vi.advanceTimersByTime(3000);
    expect(feedbackStore.get().message).toBe('Connection lost');

    vi.advanceTimersByTime(2000);
    expect(feedbackStore.get().message).toBeNull();
  });

  it('names the severity of each message: a failure is an error, a report is info', () => {
    feedbackStore.setError('Draft not saved');
    expect(feedbackStore.get()).toEqual({ message: 'Draft not saved', severity: 'error' });

    feedbackStore.setTransientError('Copy failed');
    expect(feedbackStore.get()).toEqual({ message: 'Copy failed', severity: 'error' });

    feedbackStore.reset();
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
  });

  it('drops a notice of the live run when the run comes to rest', () => {
    feedbackStore.setInfo('REVIEW seat changes at the next review or fix brief');
    feedbackStore.markLiveRunNotice();

    feedbackStore.clearLiveRunNotice();
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
  });

  it('keeps a newer message when the run comes to rest', () => {
    feedbackStore.setInfo('REVIEW seat changes at the next review or fix brief');
    feedbackStore.markLiveRunNotice();
    feedbackStore.setInfo('Copied');

    feedbackStore.clearLiveRunNotice();
    expect(feedbackStore.get()).toEqual({ message: 'Copied', severity: 'info' });
  });

  describe('the receipt of a queued message', () => {
    const RECEIPT = 'Queued for BUILD on T001';
    const showRun = (status: RunRecord['status']) =>
      routerStore.init({
        screen: 'workflow',
        run: makeRunRecord({ status }),
        execution: { kind: 'at-rest' },
      });

    afterEach(() => {
      routerStore.reset();
    });

    it('stays while the run rests open after a park, which clears the notices of the live run', () => {
      showRun({ kind: 'running' });
      feedbackStore.setQueueReceipt(RECEIPT);

      feedbackStore.clearLiveRunNotice();
      showRun({
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
        resumeAt: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
      });

      expect(feedbackStore.get()).toEqual({ message: RECEIPT, severity: 'info' });
    });

    it('goes once the run on screen closes, as its message reads Not delivered', () => {
      showRun({ kind: 'running' });
      feedbackStore.setQueueReceipt(RECEIPT);

      showRun({ kind: 'closed', as: 'ended' });

      expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
    });

    it('keeps a newer message when the run closes', () => {
      feedbackStore.setQueueReceipt(RECEIPT);
      feedbackStore.setInfo('Copied');

      showRun({ kind: 'closed', as: 'ended' });

      expect(feedbackStore.get()).toEqual({ message: 'Copied', severity: 'info' });
    });

    it('is not shown over a run that is already closed', () => {
      showRun({ kind: 'closed', as: 'ended' });
      feedbackStore.setInfo('Copied');

      feedbackStore.setQueueReceipt(RECEIPT);

      expect(feedbackStore.get()).toEqual({ message: 'Copied', severity: 'info' });
    });
  });

  it('publishFeedbackReset clears feedback immediately', () => {
    feedbackStore.setError('persistent');
    expect(feedbackStore.get().message).toBe('persistent');

    publishFeedbackReset();
    expect(feedbackStore.get().message).toBeNull();
    expect(feedbackStore.get().severity).toBe('info');

    vi.advanceTimersByTime(5000);
    expect(feedbackStore.get().message).toBeNull();
  });
});
