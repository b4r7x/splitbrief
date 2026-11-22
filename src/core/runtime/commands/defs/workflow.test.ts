import { describe, it, expect, vi } from 'vitest';
import { queueCopy } from '../../../../features/workflow/queue-copy.js';
import { workflowCommands } from './workflow.js';
import { executeRuntimeCommand } from '../dispatch.js';
import { makeCtx, runCommandInTest } from '#testing/helpers/runtime-commands.js';

function command(name: string, overrides: Parameters<typeof makeCtx>[0] = {}) {
  const found = workflowCommands(makeCtx(overrides)).find((cmd) => cmd.name === name);
  if (found?.kind !== 'noarg') throw new Error(`${name} is not a no-argument command`);
  return found;
}

function argCommand(name: string, overrides: Parameters<typeof makeCtx>[0] = {}) {
  const found = workflowCommands(makeCtx(overrides)).find((cmd) => cmd.name === name);
  if (found?.kind !== 'arg') throw new Error(`${name} is not an argument command`);
  return found;
}

describe('/resume', () => {
  it('routes /resume on Home through Sessions while idle', async () => {
    const openOverlay = vi.fn();
    const resumeRun = vi.fn();
    const onError = vi.fn();

    await runCommandInTest({
      commands: workflowCommands(makeCtx({ openOverlay, resumeRun })),
      raw: '/resume',
      screen: 'home',
      onError,
    });

    expect(openOverlay).toHaveBeenCalledExactlyOnceWith('sessions');
    expect(resumeRun).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    {
      screen: 'workflow',
      state: 'saved run at rest',
      phase: 'idle',
      openRunAtRest: true,
      applying: false,
      reason: undefined,
    },
    {
      screen: 'workflow',
      state: 'closed',
      phase: 'complete',
      openRunAtRest: false,
      applying: false,
      reason: 'No run to resume in this phase',
    },
    {
      screen: 'workflow',
      state: 'applying',
      phase: 'complete',
      openRunAtRest: true,
      applying: true,
      reason: 'Apply is still writing to your checkout.',
    },
    {
      screen: 'setup',
      state: 'idle',
      phase: 'idle',
      openRunAtRest: false,
      applying: false,
      reason: '/resume is only available',
    },
  ] as const)(
    'routes /resume on $screen through the canonical resume checks when $state',
    async ({ screen, state, phase, openRunAtRest, applying, reason }) => {
      const openOverlay = vi.fn();
      const resumeRun = vi.fn();
      const onError = vi.fn();

      await executeRuntimeCommand(
        workflowCommands(makeCtx({ openOverlay, resumeRun })),
        '/resume',
        {
          screen,
          phase,
          plannerSupportsImages: true,
          openRunAtRest,
          applyUnfinished: false,
          applying,
          onError,
        },
      );

      expect(openOverlay).not.toHaveBeenCalled();
      expect(resumeRun).toHaveBeenCalledTimes(state === 'saved run at rest' ? 1 : 0);
      if (reason === undefined) {
        expect(onError).not.toHaveBeenCalled();
      } else {
        expect(onError).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(reason),
          '/resume',
          'refused',
        );
      }
    },
  );

  it('is offered only while a run is live', () => {
    const resume = command('/resume');

    expect(
      resume.guard?.({
        screen: 'workflow',
        phase: 'implementing',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      resume.guard?.({
        screen: 'workflow',
        phase: 'idle',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe('No run to resume in this phase');
  });

  it('is offered on an open run at rest, whatever phase it stopped in', () => {
    const resume = command('/resume');

    expect(
      resume.guard?.({
        screen: 'workflow',
        phase: 'reviewing-spec',
        plannerSupportsImages: true,
        openRunAtRest: true,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      resume.guard?.({
        screen: 'workflow',
        phase: 'reviewing-spec',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe('No run to resume in this phase');
  });

  it.each(['reviewing-plan', 'validating-task'] as const)(
    'allows /resume in %s, where a steer and an end are taken',
    (phase) => {
      expect(
        command('/resume').guard?.({
          screen: 'workflow',
          phase,
          plannerSupportsImages: true,
          openRunAtRest: false,
          applyUnfinished: false,
          applying: false,
        }),
      ).toBeUndefined();
    },
  );

  it('continues the run through the resume port', async () => {
    const resumeRun = vi.fn(() => undefined);
    const errors: string[] = [];

    await command('/resume', { resumeRun, setFeedbackError: (m) => errors.push(m) }).handler(
      'workflow',
    );

    expect(resumeRun).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });

  it.each(['Nothing to resume.', 'Finish stopping before resuming.'])(
    'refuses with the reason that the run gives: %s',
    async (reason) => {
      expect(await command('/resume', { resumeRun: () => reason }).handler('workflow')).toBe(
        reason,
      );
    },
  );
});

describe('/steer', () => {
  it('is offered while a run is live or at rest', () => {
    const steer = argCommand('/steer');

    expect(
      steer.guard?.({
        screen: 'workflow',
        phase: 'implementing',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      steer.guard?.({
        screen: 'workflow',
        phase: 'reviewing-plan',
        plannerSupportsImages: true,
        openRunAtRest: true,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      steer.guard?.({
        screen: 'workflow',
        phase: 'idle',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe('No run to steer in this phase');
  });

  it('stops now and continues with the correction through the steer port', async () => {
    const steerRun = vi.fn(() => undefined);
    const errors: string[] = [];

    await argCommand('/steer', { steerRun, setFeedbackError: (m) => errors.push(m) }).handler(
      'focus on retries',
    );

    expect(steerRun).toHaveBeenCalledWith('focus on retries');
    expect(errors).toEqual([]);
  });

  it('asks for a correction when the text is blank', async () => {
    const steerRun = vi.fn(() => undefined);

    expect(await argCommand('/steer', { steerRun }).handler('  ')).toBe(
      'Usage: /steer <correction>',
    );
    expect(steerRun).not.toHaveBeenCalled();
  });

  it.each([
    'Nothing to steer.',
    'Finish stopping before steering.',
    'Cannot continue: this run is ready to apply; choose Apply or Discard (/run accept, /run reject confirm).',
  ])('refuses with the reason that the run gives: %s', async (reason) => {
    expect(await argCommand('/steer', { steerRun: () => reason }).handler('focus on retries')).toBe(
      reason,
    );
  });

  it.each([
    ['idle', 'No run to steer in this phase'],
    ['researching', undefined],
    ['specifying', undefined],
    ['reviewing-spec', 'No run to steer in this phase'],
    ['clarifying', 'No run to steer in this phase'],
    ['constitution-check', 'No run to steer in this phase'],
    ['planning', undefined],
    ['reviewing-plan', undefined],
    ['reviewing-briefs', 'No run to steer in this phase'],
    ['analyzing', 'No run to steer in this phase'],
    ['implementing', undefined],
    ['validating-task', undefined],
    ['escalating', undefined],
    ['final-review', undefined],
    ['complete', 'No run to steer in this phase'],
  ] as const)('guards a steer in %s with %s', (phase, refusal) => {
    expect(
      argCommand('/steer').guard?.({
        screen: 'workflow',
        phase,
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe(refusal);
  });
});

describe('/end', () => {
  // One line serves an open run, whose changes End run keeps, and a ready run, which it discards.
  it('promises no change on disk that End run on a ready run puts in run.patch instead', () => {
    expect(command('/end').description).toBe('Close the run, saving unapplied changes');
  });

  it('is offered only while a run is live', () => {
    const end = command('/end');

    expect(
      end.guard?.({
        screen: 'workflow',
        phase: 'implementing',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      end.guard?.({
        screen: 'workflow',
        phase: 'complete',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe('No run to end in this phase');
  });

  it('is offered on an open run at rest, whatever phase it stopped in', () => {
    const end = command('/end');

    expect(
      end.guard?.({
        screen: 'workflow',
        phase: 'reviewing-spec',
        plannerSupportsImages: true,
        openRunAtRest: true,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBeUndefined();
    expect(
      end.guard?.({
        screen: 'workflow',
        phase: 'reviewing-spec',
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe('No run to end in this phase');
  });

  it.each([
    ['idle', 'No run to end in this phase'],
    ['researching', undefined],
    ['specifying', undefined],
    ['reviewing-spec', 'No run to end in this phase'],
    ['clarifying', 'No run to end in this phase'],
    ['constitution-check', 'No run to end in this phase'],
    ['planning', undefined],
    ['reviewing-plan', undefined],
    ['reviewing-briefs', 'No run to end in this phase'],
    ['analyzing', 'No run to end in this phase'],
    ['implementing', undefined],
    ['validating-task', undefined],
    ['escalating', undefined],
    ['final-review', undefined],
    ['complete', 'No run to end in this phase'],
  ] as const)('guards an end in %s with %s', (phase, refusal) => {
    expect(
      command('/end').guard?.({
        screen: 'workflow',
        phase,
        plannerSupportsImages: true,
        openRunAtRest: false,
        applyUnfinished: false,
        applying: false,
      }),
    ).toBe(refusal);
  });

  it('is not offered on a run at rest whose Apply did not finish', () => {
    expect(
      command('/end').guard?.({
        screen: 'workflow',
        phase: 'complete',
        plannerSupportsImages: true,
        openRunAtRest: true,
        applyUnfinished: true,
        applying: false,
      }),
    ).toBe('Apply did not finish. Restore or retry Apply first, then end the run.');
  });

  it('ends the run through the end port', async () => {
    const endRun = vi.fn(() => true);

    await command('/end', { endRun }).handler('workflow');

    expect(endRun).toHaveBeenCalledTimes(1);
  });

  it('says so when there is no run to end', async () => {
    expect(await command('/end', { endRun: () => false }).handler('workflow')).toBe(
      'No active run to end.',
    );
  });
});

describe('/queue', () => {
  it('clear reports the removed count', async () => {
    const getQueueCopy = vi.fn((count?: number) => queueCopy({ seat: null, count }));
    const clearQueue = vi.fn<ReturnType<typeof makeCtx>['clearQueue']>(async () => ({
      status: 'cleared',
      count: 3,
    }));
    const setFeedbackMessage = vi.fn();
    const queue = argCommand('/queue', { getQueueCopy, clearQueue, setFeedbackMessage });

    await expect(queue.handler('clear')).resolves.toBeUndefined();

    expect(clearQueue).toHaveBeenCalledExactlyOnceWith();
    expect(getQueueCopy).toHaveBeenCalledExactlyOnceWith(3);
    expect(setFeedbackMessage).toHaveBeenCalledExactlyOnceWith('Cleared 3 queued messages');
  });

  it.each([
    { state: 'parked', phase: 'implementing', openRunAtRest: true },
    { state: 'closed', phase: 'complete', openRunAtRest: false },
  ] as const)(
    'unavailable clear preserves pending messages when $state',
    async ({ phase, openRunAtRest }) => {
      const refusal = 'Queue clear is not available for this workflow.';
      const getQueueCopy = vi.fn(() => queueCopy({ seat: null, count: 2 }));
      const clearQueue = vi.fn<ReturnType<typeof makeCtx>['clearQueue']>(async () => ({
        status: 'unavailable',
        message: refusal,
      }));
      const setFeedbackMessage = vi.fn();
      const onError = vi.fn();
      const commands = workflowCommands(makeCtx({ getQueueCopy, clearQueue, setFeedbackMessage }));

      await runCommandInTest({
        commands,
        raw: '/queue clear',
        screen: 'workflow',
        phase,
        openRunAtRest,
        onError,
      });

      expect(clearQueue).toHaveBeenCalledExactlyOnceWith();
      expect(onError).toHaveBeenCalledExactlyOnceWith(refusal, '/queue clear', 'refused');
      expect(getQueueCopy).not.toHaveBeenCalled();
      expect(setFeedbackMessage).not.toHaveBeenCalled();

      await runCommandInTest({
        commands,
        raw: '/queue',
        screen: 'workflow',
        phase,
        openRunAtRest,
        onError,
      });

      expect(setFeedbackMessage).toHaveBeenCalledExactlyOnceWith('2 queued');
      expect(clearQueue).toHaveBeenCalledExactlyOnceWith();
    },
  );
});
