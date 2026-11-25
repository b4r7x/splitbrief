import { afterEach, describe, expect, it } from 'vitest';
import { seedBriefs } from '#testing/helpers/stores.js';
import type { ShortcutContext } from '../../core/keybindings/registry.js';
import { phaseStage } from '../../core/phases/rail.js';
import type { RunView } from '../../core/run-view/reduce.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { currentQueueCopy, queueCopy, runQueueCopy } from './queue-copy.js';

const shortcutContext: ShortcutContext = {
  screen: 'workflow',
  inputMode: 'normal',
  keyboardActive: true,
};

describe('queueCopy', () => {
  it.each([0, 1, 2])('owns clear feedback and transcript copy for %s messages', (count) => {
    const copy = queueCopy({ seat: null, count });
    expect(copy.clearFeedback).toBe(
      count === 0
        ? 'Queue is already empty'
        : `Cleared ${count} queued ${count === 1 ? 'message' : 'messages'}`,
    );
    expect(copy.cleared).toEqual({
      label: 'Queue cleared',
      value: `${count} pending ${count === 1 ? 'message' : 'messages'} removed`,
    });
  });

  it('says BUILD reads a message after its checks while the brief runs them', () => {
    expect(queueCopy({ seat: 'build', taskId: 'T001', timing: 'checks' })).toMatchObject({
      placeholder: 'Message BUILD on T001 · read after its checks…',
      queued: { label: 'Queued', value: 'for BUILD on T001 · read after its checks' },
    });
  });

  it('says BUILD reads a message when its call starts before its brief starts', () => {
    expect(queueCopy({ seat: 'build', taskId: 'T002', timing: 'starts' })).toMatchObject({
      placeholder: 'Message BUILD on T002 · read when its call starts…',
      queued: { label: 'Queued', value: 'for BUILD on T002 · read when its call starts' },
    });
    expect(queueCopy({ seat: 'review', taskId: 'T002', timing: 'starts' })).toMatchObject({
      placeholder: 'Message REVIEW · read at its verdict call…',
      queued: { label: 'Queued', value: 'for REVIEW · read at its verdict call' },
    });
  });

  it('uses the byline copy for /queue and names an empty queue', () => {
    const copy = queueCopy({ seat: 'build', taskId: 'T003', count: 2 });
    expect(copy.summary).toBe(copy.byline);
    expect(queueCopy({ seat: null, count: 2 }).summary).toBe('2 queued');
    expect(queueCopy({ seat: 'build', count: 0 }).summary).toBe('Queue is empty');
  });

  it.each([
    ['build', 'BUILD on T003'],
    ['plan', 'PLAN'],
    ['review', 'REVIEW'],
  ] as const)('names the next tool boundary on every steerable %s surface', (seat, target) => {
    expect(queueCopy({ seat, taskId: 'T003', steerable: true, shortcutContext })).toMatchObject({
      placeholder: `Message ${target} · read after this tool…`,
      byline: `1 queued for ${target}`,
      shortByline: '1 queued',
      summary: `1 queued for ${target}`,
      feedback: `Sent to ${target} · read after this tool · ctrl+enter interrupts`,
      queued: { label: 'Queued', value: `for ${target} · read after this tool` },
      delivered: { label: 'Delivered', value: `to ${target}` },
    });
    expect(queueCopy({ seat, taskId: 'T003', steerable: true, timing: 'starts' })).toMatchObject({
      placeholder: `Message ${target} · read after this tool…`,
      queued: { label: 'Queued', value: `for ${target} · read after this tool` },
    });
  });

  it.each(['build', 'plan', 'review'] as const)(
    'keeps queue copy for a non-steerable %s call',
    (seat) => {
      expect(queueCopy({ seat, taskId: 'T003', steerable: false })).toEqual(
        queueCopy({ seat, taskId: 'T003' }),
      );
    },
  );

  it.each([
    ['build', 'BUILD on T003'],
    ['plan', 'PLAN'],
    ['review', 'REVIEW'],
  ] as const)('names mid-call delivery to %s after its call detaches', (seat, target) => {
    for (const count of [1, 2]) {
      expect(
        queueCopy({ seat, taskId: 'T003', count, steerable: false, via: 'mid-call' }).delivered,
      ).toEqual({
        label: 'Delivered',
        value: `${count > 1 ? '2 messages ' : ''}mid-call to ${target}`,
      });
    }
  });

  it.each([
    {
      seat: 'build',
      taskId: 'T003',
      placeholder: 'Message BUILD on T003 · read when its call ends…',
      byline: '1 queued for BUILD on T003',
      shortByline: '1 queued',
      summary: '1 queued for BUILD on T003',
      feedback: 'Queued for BUILD on T003 · ctrl+enter sends now',
      queued: { label: 'Queued', value: 'for BUILD on T003 · read when its call ends' },
      delivered: { label: 'Delivered', value: 'to BUILD on T003' },
    },
    {
      seat: 'plan',
      taskId: undefined,
      placeholder: 'Message PLAN · read at its next call…',
      byline: '1 queued for PLAN',
      shortByline: '1 queued',
      summary: '1 queued for PLAN',
      feedback: 'Queued for PLAN · ctrl+enter sends now',
      queued: { label: 'Queued', value: 'for PLAN · read at its next call' },
      delivered: { label: 'Delivered', value: 'to PLAN' },
    },
    {
      seat: 'review',
      taskId: undefined,
      placeholder: 'Message REVIEW · read at its verdict call…',
      byline: '1 queued for REVIEW',
      shortByline: '1 queued',
      summary: '1 queued for REVIEW',
      feedback: 'Queued for REVIEW · ctrl+enter sends now',
      queued: { label: 'Queued', value: 'for REVIEW · read at its verdict call' },
      delivered: { label: 'Delivered', value: 'to REVIEW' },
    },
  ] as const)('names $seat consistently on all four surfaces', ({ seat, taskId, ...expected }) => {
    expect(queueCopy({ seat, taskId, shortcutContext })).toMatchObject(expected);
  });

  it.each([
    ['planning', 'PLAN', 'read at its next call'],
    ['implementing', 'BUILD', 'read when its call ends'],
    ['final-review', 'REVIEW', 'read at its verdict call'],
  ] as const)('renders an old %s event without seat or taskId', (phase, label, timing) => {
    const seat = phaseStage(phase);
    if (seat === null) throw new Error('Expected an active rail stage');
    const copy = queueCopy({ seat });
    expect(copy.placeholder).toBe(`Message ${label} · ${timing}…`);
    expect(copy.byline).toBe(`1 queued for ${label}`);
    expect(copy.feedback).toBe(`Queued for ${label}`);
    expect(copy.queued).toEqual({ label: 'Queued', value: `for ${label} · ${timing}` });
    expect(copy.delivered).toEqual({ label: 'Delivered', value: `to ${label}` });
  });

  it.each([
    [false, 'Queued for BUILD on T001'],
    [true, 'Sent to BUILD on T001 · read after this tool'],
  ])('names no key while a stop is in progress, steerable %s', (steerable, feedback) => {
    expect(
      queueCopy({ seat: 'build', taskId: 'T001', steerable, stopping: true, shortcutContext })
        .feedback,
    ).toBe(feedback);
  });

  it('names the count only when more than one message is delivered', () => {
    const copy = queueCopy({ seat: 'build', taskId: 'T003', count: 2 });
    expect(copy.byline).toBe('2 queued for BUILD on T003');
    expect(copy.shortByline).toBe('2 queued');
    expect(copy.delivered).toEqual({ label: 'Delivered', value: '2 messages to BUILD on T003' });
  });

  it.each(['plan', 'review'] as const)('keeps a stale brief id out of the %s copy', (seat) => {
    expect(queueCopy({ seat, taskId: 'T003' })).toEqual(queueCopy({ seat }));
  });

  it('keeps generic transcript labels when an old event has no receiving seat', () => {
    const copy = queueCopy({ seat: null });
    expect(copy.queued).toEqual({ label: 'Queued', value: undefined });
    expect(copy.delivered).toEqual({ label: 'Delivered', value: undefined });
  });
});

describe('runQueueCopy', () => {
  afterEach(() => {
    runViewStore.__testReset();
    lifecycleStore.__testReset();
  });
  const decided = (messageReader: RunView['messageReader']) => {
    runViewStore.__testReset({ phase: 'implementing', messageReader });
    seedBriefs({
      currentTask: 2,
      totalTasks: 2,
      tasks: [
        { id: 'T003', title: 'T3', status: 'done' },
        { id: 'T004', title: 'T4', status: 'in_progress' },
      ],
    });
  };

  it('names the seat and the brief of the decision the run view holds, not its brief list', () => {
    decided({ seat: 'build', taskId: 'T003', timing: 'ends' });
    expect(runQueueCopy(runViewStore.get(), 2).byline).toBe('2 queued for BUILD on T003');
    decided({ seat: 'review' });
    expect(runQueueCopy(runViewStore.get(), 2).byline).toBe('2 queued for REVIEW');
    decided({ seat: null });
    expect(runQueueCopy(runViewStore.get(), 2).byline).toBe('2 queued');
  });

  it('gives the run on screen the copy of its queue depth', () => {
    decided({ seat: 'build', taskId: 'T003', timing: 'starts' });
    lifecycleStore.__testReset({ status: 'running', queueDepth: 3 });
    expect(currentQueueCopy().byline).toBe('3 queued for BUILD on T003');
    expect(currentQueueCopy(1).byline).toBe('1 queued for BUILD on T003');
  });
});
