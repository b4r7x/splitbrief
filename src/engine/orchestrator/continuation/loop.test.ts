import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dirs, setupProjectDir } from '#testing/helpers/continuation.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeBusRecorder, makeCallbacks } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  attachedMessage,
  expectCompactMessage,
  expectResumedMessage,
} from '#testing/helpers/user-message.js';
import { hashTaskBrief } from '../../../core/evidence/brief-hash.js';
import { STATE_FILE } from '../../../core/paths.js';
import type { StepRef } from '../../../core/schemas/run-step.js';
import { taskId } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { readMessages } from '../../../core/sessions/log/reader.js';
import { createInitialState } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { processError } from '../../../lib/process/errors.js';
import { createEventBus } from '../../events/bus.js';
import { createJsonlSink } from '../../events/sinks/jsonl.js';
import { composeContinuation } from '../../spec/prompts/continuation.js';
import { resumeContinuation } from '../run/init/resume-repair.js';
import { parkStoppedRun } from '../state-ops/halts.js';
import type { WorkflowSinks } from '../types.js';
import { type ContinuationLoopCtx, withContinuationLoop } from './loop.js';

function makeSinks(): WorkflowSinks & { trigger: () => boolean; hasHandler: () => boolean } {
  let abortHandler: (() => void) | null = null;
  return {
    setAbortHandler: (h) => {
      abortHandler = h;
    },
    setQueueHandler: () => {},
    hasHandler: () => abortHandler !== null,
    trigger: () => {
      if (!abortHandler) return false;
      abortHandler();
      return true;
    },
  };
}

afterEach(() => {
  for (const d of dirs.splice(0)) cleanupTempDir(d);
});

const PLANNER_STEP: StepRef = { kind: 'planner', call: 'research' };

describe('withContinuationLoop', () => {
  it('delivers an attached file after a parked call and records compact text once', async () => {
    const ref = setupProjectDir();
    const message = attachedMessage(ref.projectDir);
    const { bus, events } = makeBusRecorder();
    bus.subscribe(createJsonlSink(ref));
    let parked = true;
    let prompt = '';
    await withContinuationLoop({
      ctx: {
        ...ref,
        bus,
        callbacks: makeCallbacks({ onContinuationNeeded: async () => message }).callbacks,
        sinks: {
          ...makeSinks(),
          consumeBoundaryInterrupt: () => {
            const result = parked;
            parked = false;
            return result;
          },
        },
      },
      state: { ...createInitialState('feat'), phase: 'planning' },
      step: PLANNER_STEP,
      body: async ({ steer }) => {
        prompt = steer ?? '';
      },
    });
    expect(prompt).toContain('PELICAN-42');
    await expectCompactMessage(ref, events, message);
    await expectResumedMessage(ref, message);
  });

  it('starts an ordinary call without a continuation note', async () => {
    const ref = setupProjectDir();
    const { callbacks } = makeCallbacks();
    const prompts: string[] = [];

    await withContinuationLoop({
      ctx: { ...ref, callbacks, bus: createEventBus(), sinks: makeSinks() },
      state: createInitialState('feat'),
      step: PLANNER_STEP,
      body: async ({ partial, steer }) => {
        prompts.push(
          partial === undefined && steer === undefined
            ? 'PRIMARY PROMPT'
            : composeContinuation({ basePrompt: 'PRIMARY PROMPT', partial, steer }),
        );
        return 'done';
      },
    });

    expect(prompts).toEqual(['PRIMARY PROMPT']);
  });

  it('marks a live cut with no output as a continuation when the same step restarts', async () => {
    const ref = setupProjectDir();
    const sinks = makeSinks();
    const { callbacks } = makeCallbacks({ onContinuationNeeded: async () => plainUserMessage('') });
    const prompts: string[] = [];

    await withContinuationLoop({
      ctx: { ...ref, callbacks, bus: createEventBus(), sinks },
      state: createInitialState('feat'),
      step: PLANNER_STEP,
      body: async ({ partial, steer }) => {
        prompts.push(
          partial === undefined && steer === undefined
            ? 'PRIMARY PROMPT'
            : composeContinuation({ basePrompt: 'PRIMARY PROMPT', partial, steer }),
        );
        if (prompts.length === 1) sinks.trigger();
        return 'done';
      },
    });

    expect(prompts[0]).toBe('PRIMARY PROMPT');
    expect(prompts[1]).toContain('[Continuation]');
    expect(prompts[1]).toContain('No output from an earlier attempt');
  });

  it('adds a continuation note for a kept-workspace seed with no output', async () => {
    const ref = setupProjectDir();
    const { callbacks } = makeCallbacks();
    const prompts: string[] = [];

    await withContinuationLoop({
      ctx: { ...ref, callbacks, bus: createEventBus(), sinks: makeSinks() },
      state: createInitialState('feat'),
      step: PLANNER_STEP,
      seed: { keepWorkspace: true },
      body: async ({ partial, steer }) => {
        prompts.push(
          partial === undefined && steer === undefined
            ? 'PRIMARY PROMPT'
            : composeContinuation({ basePrompt: 'PRIMARY PROMPT', partial, steer }),
        );
        return 'done';
      },
    });

    expect(prompts[0]).toContain('[Continuation]');
    expect(prompts[0]).toContain('No output from an earlier attempt');
  });

  it('continues a kept-workspace cut that printed nothing when a correction resumes it', async () => {
    const ref = setupProjectDir();
    const { callbacks } = makeCallbacks();
    const seen: Array<{ partial: string | undefined; steer: string | undefined }> = [];

    await withContinuationLoop({
      ctx: { ...ref, callbacks, bus: createEventBus(), sinks: makeSinks() },
      state: createInitialState('feat'),
      step: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
      seed: { keepWorkspace: true, steer: plainUserMessage('keep the files') },
      body: async ({ partial, steer }) => {
        seen.push({ partial, steer });
        return 'done';
      },
    });

    expect(seen).toEqual([{ partial: '', steer: 'keep the files' }]);
  });

  it('keeps the BUILD steer at the call boundary when the second Continue is empty', async () => {
    const ref = setupProjectDir();
    const sinks = makeSinks();
    const message = attachedMessage(ref.projectDir);
    const replies = [message];
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => replies.shift() ?? plainUserMessage(''),
    });
    const attempts: { steerId: string | undefined; text: string | undefined }[] = [];

    await withContinuationLoop({
      ctx: { ...ref, callbacks, bus: createEventBus(), sinks },
      state: createInitialState('feat'),
      step: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
      body: async ({ steerId, steerInput }) => {
        attempts.push({ steerId, text: steerInput?.text });
        if (attempts.length < 3) sinks.trigger();
      },
    });

    expect(attempts).toEqual([
      { steerId: undefined, text: undefined },
      { steerId: expect.any(String), text: message.text },
      attempts[1],
    ]);
    const messages = [];
    for await (const entry of readMessages(ref)) messages.push(entry);
    expect(messages).toEqual([
      expect.objectContaining({ role: 'user', text: message.displayText }),
    ]);
  });

  it('restores the BUILD steer and its attachments only for the stopped attempt', async () => {
    const ref = setupProjectDir();
    const task = makeTask({ status: 'in_progress' });
    const step = { kind: 'brief', taskId: task.id, attempt: 0 } as const;
    const fingerprint = hashTaskBrief([task]);
    const message = attachedMessage(ref.projectDir);
    message.images.push({
      id: 'layout',
      kind: 'image',
      path: join(ref.projectDir, 'layout.png'),
      mimeType: 'image/png',
      sizeBytes: 5,
    });
    const sinks = makeSinks();
    const bus = createEventBus();
    const workflow = new AbortController();
    const { callbacks } = makeCallbacks({ onContinuationNeeded: async () => message });
    let state: WorkflowState = {
      ...createInitialState('feat'),
      phase: 'implementing',
      tasks: [task],
    };
    let recordedId: string | undefined;

    await expect(
      withContinuationLoop({
        ctx: { ...ref, callbacks, bus, sinks, signal: workflow.signal },
        state,
        step,
        onStateChange: (next) => {
          state = next;
        },
        body: async ({ signal, steerInput, steerId }) => {
          if (steerInput === undefined) sinks.trigger();
          else {
            recordedId = steerId;
            workflow.abort();
          }
          signal.throwIfAborted();
        },
      }),
    ).rejects.toHaveProperty('name', 'AbortError');
    await parkStoppedRun({ ...ref, bus }, state, false);
    const saved = loadState(ref);
    if (saved === null) throw new Error('Expected a parked BUILD');

    const resumed = await resumeContinuation({
      ref,
      state: saved,
      steer: plainUserMessage('  '),
      reviewNone: false,
    });
    expect(resumed.take({ ...step, attempt: 1 }, fingerprint)).toBeUndefined();
    expect(resumed.take(step, fingerprint)).toEqual({
      keepWorkspace: true,
      steer: message,
      steerId: recordedId,
    });
    expect(resumed.take(step, fingerprint)).toBeUndefined();

    const replacement = plainUserMessage('Use a different layout.');
    const replaced = await resumeContinuation({
      ref,
      state: saved,
      steer: replacement,
      steerId: 'new-instruction',
      reviewNone: false,
    });
    expect(replaced.take(step, fingerprint)).toMatchObject({
      steer: replacement,
      steerId: 'new-instruction',
    });
    const messages = [];
    for await (const entry of readMessages(ref)) messages.push(entry);
    expect(messages).toEqual([
      expect.objectContaining({ role: 'user', messageId: recordedId, text: message.displayText }),
    ]);
  });

  it('records an in-process steer in the authoritative session log', async () => {
    const ref = setupProjectDir();
    const workspaceDir = createTempDir('continuation-workspace');
    dirs.push(workspaceDir);
    const sinks = makeSinks();
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('focus on the parser'),
    });
    let calls = 0;

    await withContinuationLoop({
      ctx: {
        projectDir: workspaceDir,
        sessionId: ref.sessionId,
        persistRef: ref,
        callbacks,
        bus: createEventBus(),
        sinks,
      },
      state: createInitialState('feat'),
      step: PLANNER_STEP,
      body: async () => {
        calls += 1;
        if (calls === 1) sinks.trigger();
        return 'done';
      },
    });

    const messages = [];
    for await (const message of readMessages(ref)) messages.push(message);
    expect(messages).toEqual([
      expect.objectContaining({ role: 'user', text: 'focus on the parser' }),
    ]);
    expect(
      existsSync(join(workspaceDir, '.splitbrief', 'sessions', ref.sessionId, 'session.jsonl')),
    ).toBe(false);
  });

  it('returns the body value on happy path and leaves awaitingContinue false', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { callbacks } = makeCallbacks();
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');
    const ctx: ContinuationLoopCtx = {
      projectDir,
      sessionId,
      callbacks,
      bus: createEventBus(),
      sinks,
    };

    const result = await withContinuationLoop<number>({
      ctx,
      state,
      step: PLANNER_STEP,
      body: async () => 42,
    });

    expect(result.value).toBe(42);
    expect(result.state.awaitingContinue).toBe(false);
  });

  it('enters continuation mode when body throws with per-call signal aborted, then re-runs with a continuation prompt', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const userReplies: string[] = [];
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async (partial) => {
        userReplies.push(partial);
        return plainUserMessage('please finish it');
      },
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    let attempt = 0;
    const seenPartials: (string | undefined)[] = [];
    const seenSteers: (string | undefined)[] = [];

    const result = await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
      state,
      step: PLANNER_STEP,
      body: async ({ signal, partial, steer, recordOutput }) => {
        attempt += 1;
        seenPartials.push(partial);
        seenSteers.push(steer);

        if (attempt === 1) {
          recordOutput('partial-output-1');
          // Body is expected to honour abort — simulate by throwing after sink abort trigger.
          sinks.trigger();
          if (signal.aborted) throw new Error('aborted');
        }
        return 'ok';
      },
    });

    expect(result.value).toBe('ok');
    expect(attempt).toBe(2);
    expect(seenPartials[0]).toBeUndefined();
    expect(seenPartials[1]).toBe('partial-output-1');
    expect(seenSteers[1]).toBe('please finish it');
    expect(userReplies).toEqual(['partial-output-1']);
    // CONTINUE_STEP was the last transition — the loop exited with the park cleared.
    expect(result.state.awaitingContinue).toBe(false);
  });

  it('an aborted call never proceeds as success even when the runner exits cleanly', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('keep going'),
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    let attempt = 0;
    const result = await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
      state,
      step: PLANNER_STEP,
      body: async ({ signal, recordOutput }) => {
        attempt += 1;
        if (attempt === 1) {
          recordOutput('first try');
          sinks.trigger();
          expect(signal.aborted).toBe(true);
          return 'clean-exit-from-killed-runner';
        }
        return 'final-success';
      },
    });

    expect(attempt).toBe(2);
    expect(result.value).toBe('final-success');
  });

  it('a pending boundary interrupt parks at the next call boundary', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    let pending = true;
    const sinks = {
      ...makeSinks(),
      consumeBoundaryInterrupt: () => {
        const wasPending = pending;
        pending = false;
        return wasPending;
      },
    };
    const partials: string[] = [];
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async (partial) => {
        partials.push(partial);
        return plainUserMessage('steer this way');
      },
    });
    const state: WorkflowState = createInitialState('feat');

    const prompts: string[] = [];
    const result = await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
      state,
      step: PLANNER_STEP,
      body: async ({ partial, steer }) => {
        prompts.push(composeContinuation({ basePrompt: 'the primary prompt', partial, steer }));
        return 'done';
      },
    });

    expect(result.value).toBe('done');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('steer this way');
    expect(prompts[0]).toContain('the primary prompt');
    expect(partials).toEqual(['']);
    expect(result.state.awaitingContinue).toBe(false);
  });

  it('a parked boundary interrupt preserves the primary prompt', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const state: WorkflowState = createInitialState('feat');

    const runParked = async (reply: string) => {
      let pending = true;
      const sinks = {
        ...makeSinks(),
        consumeBoundaryInterrupt: () => {
          const wasPending = pending;
          pending = false;
          return wasPending;
        },
      };
      const { callbacks } = makeCallbacks({
        onContinuationNeeded: async () => plainUserMessage(reply),
      });
      const bodyArgs: { partial: string | undefined; steer: string | undefined }[] = [];
      const prompts: string[] = [];
      await withContinuationLoop<string>({
        ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
        state,
        step: PLANNER_STEP,
        body: async ({ partial, steer }) => {
          bodyArgs.push({ partial, steer });
          prompts.push(
            partial === undefined && steer === undefined
              ? 'PRIMARY PROMPT'
              : composeContinuation({ basePrompt: 'PRIMARY PROMPT', partial, steer }),
          );
          return 'done';
        },
      });
      return { bodyArgs, prompts };
    };

    const emptyEnter = await runParked('');
    expect(emptyEnter.bodyArgs).toEqual([{ partial: undefined, steer: undefined }]);
    expect(emptyEnter.prompts).toEqual(['PRIMARY PROMPT']);

    const steered = await runParked('focus on the auth module');
    expect(steered.bodyArgs[0]?.partial).toBeUndefined();
    expect(steered.prompts[0]).toContain('focus on the auth module');
    expect(steered.prompts[0]).toContain('PRIMARY PROMPT');
  });

  it('an outer-signal abort while parked skips the CONTINUE_STEP save', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const outer = new AbortController();
    let resolvePrompt: (message: ReturnType<typeof plainUserMessage>) => void = () => {};
    let promptOpened: () => void = () => {};
    const parked = new Promise<void>((resolve) => {
      promptOpened = resolve;
    });
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: () => {
        promptOpened();
        return new Promise<ReturnType<typeof plainUserMessage>>((resolve) => {
          resolvePrompt = resolve;
        });
      },
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    const loop = withContinuationLoop<string>({
      ctx: {
        projectDir,
        sessionId,
        callbacks,
        bus: createEventBus(),
        sinks,
        signal: outer.signal,
      },
      state,
      step: PLANNER_STEP,
      body: async ({ signal }) => {
        sinks.trigger();
        if (signal.aborted) throw new Error('aborted');
        return 'never';
      },
    });

    await parked;
    outer.abort(new Error('workflow rewound'));
    resolvePrompt(plainUserMessage('resume anyway'));

    await expect(loop).rejects.toThrow('workflow rewound');
    const statePath = join(projectDir, '.splitbrief', 'sessions', sessionId, STATE_FILE);
    const saved = JSON.parse(readFileSync(statePath, 'utf8')) as {
      awaitingContinue?: boolean;
      interruptedStep?: { step: StepRef; source: string };
    };
    expect(saved.awaitingContinue).toBe(true);
    expect(saved.interruptedStep?.step).toEqual(PLANNER_STEP);
    expect(saved.interruptedStep?.source).toBe('user');
  });

  it('a command-idle-timeout failure routes to the continuation prompt', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { bus, events } = makeBusRecorder();
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('retry please'),
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    let attempt = 0;
    const result = await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus, sinks },
      state,
      step: PLANNER_STEP,
      body: async ({ signal, partial, steer, recordOutput }) => {
        attempt += 1;
        if (attempt === 1) {
          recordOutput('silent partial');
          expect(signal.aborted).toBe(false);
          throw processError.idleTimeout({ command: 'opencode', idleMs: 300_000 });
        }
        expect(partial).toContain('silent partial');
        expect(steer).toBe('retry please');
        return 'recovered';
      },
    });

    expect(attempt).toBe(2);
    expect(result.value).toBe('recovered');
    expect(events.filter((e) => e.type === 'turn_interrupted')[0]).toMatchObject({
      source: 'watchdog',
    });
  });

  it('continueAfterAbort publishes turn_interrupted', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { bus, events } = makeBusRecorder();
    const publishedBeforePrompt: boolean[] = [];
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => {
        publishedBeforePrompt.push(events.some((e) => e.type === 'turn_interrupted'));
        return plainUserMessage('go on');
      },
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    let attempt = 0;
    await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus, sinks },
      state,
      step: PLANNER_STEP,
      body: async ({ signal }) => {
        attempt += 1;
        if (attempt === 1) {
          sinks.trigger();
          if (signal.aborted) throw new Error('aborted');
        }
        return 'ok';
      },
    });

    expect(publishedBeforePrompt).toEqual([true]);
    const interrupted = events.filter((e) => e.type === 'turn_interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({ source: 'user', at: 'mid-step', step: PLANNER_STEP });
  });

  // A steered final review read as a stopped review, a 'Run continued' row and a re-run.
  it('an interrupt-and-send continues the cut call without a run resume', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { bus, events } = makeBusRecorder();
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('also add a comment'),
    });
    const sinks = makeSinks();

    let attempt = 0;
    await withContinuationLoop<string>({
      ctx: { projectDir, sessionId, callbacks, bus, sinks },
      state: createInitialState('feat'),
      step: PLANNER_STEP,
      body: async ({ signal }) => {
        attempt += 1;
        if (attempt === 1) {
          sinks.trigger();
          if (signal.aborted) throw new Error('aborted');
        }
        return 'ok';
      },
    });

    const types = events.map((event) => event.type);
    expect(attempt).toBe(2);
    expect(types).toContain('turn_interrupted');
    expect(types).toContain('user_message');
    expect(types).not.toContain('workflow_resumed');
  });

  it('propagates a non-abort throw immediately when no continuation handler is set', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { callbacks } = makeCallbacks();
    // Explicitly remove the default handler — this variant models a planner error path.
    callbacks.onContinuationNeeded = undefined;
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    const err = new Error('planner exploded');
    await expect(
      withContinuationLoop<number>({
        ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
        state,
        step: PLANNER_STEP,
        body: async () => {
          throw err;
        },
      }),
    ).rejects.toBe(err);
  });

  it('propagates abort-throws without entering continuation when the outer signal is also aborted', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('never'),
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');
    const outer = new AbortController();
    outer.abort();

    const err = new Error('aborted');
    await expect(
      withContinuationLoop<number>({
        ctx: {
          projectDir,
          sessionId,
          callbacks,
          bus: createEventBus(),
          sinks,
          signal: outer.signal,
        },
        state,
        step: PLANNER_STEP,
        body: async ({ signal }) => {
          sinks.trigger();
          expect(signal.aborted).toBe(true);
          throw err;
        },
      }),
    ).rejects.toBe(err);
  });

  it('persists continuation transitions through persistRef when execution cwd differs', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const stagedDir = createTempDir('continuation-staged');
    dirs.push(stagedDir);
    const { callbacks } = makeCallbacks({
      onContinuationNeeded: async () => plainUserMessage('resume'),
    });
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    let attempt = 0;
    await withContinuationLoop<string>({
      ctx: {
        projectDir: stagedDir,
        sessionId,
        persistRef: { projectDir, sessionId },
        callbacks,
        bus: createEventBus(),
        sinks,
      },
      state,
      step: PLANNER_STEP,
      body: async ({ signal, recordOutput }) => {
        attempt += 1;
        if (attempt === 1) {
          recordOutput('partial');
          sinks.trigger();
          if (signal.aborted) throw new Error('aborted');
        }
        return 'done';
      },
    });

    const realStatePath = join(projectDir, '.splitbrief', 'sessions', sessionId, STATE_FILE);
    const stagedStatePath = join(stagedDir, '.splitbrief', 'sessions', sessionId, STATE_FILE);
    expect(existsSync(realStatePath)).toBe(true);
    expect(existsSync(stagedStatePath)).toBe(false);
    const saved = JSON.parse(readFileSync(realStatePath, 'utf8')) as {
      awaitingContinue?: boolean;
      interruptedStep?: unknown;
    };
    expect(saved.awaitingContinue).toBe(false);
    expect(saved.interruptedStep).toBeUndefined();
  });

  it('clears the abort handler sink on normal completion and on rethrow', async () => {
    const { projectDir, sessionId } = setupProjectDir();
    const { callbacks } = makeCallbacks();
    const sinks = makeSinks();
    const state: WorkflowState = createInitialState('feat');

    await withContinuationLoop<number>({
      ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
      state,
      step: PLANNER_STEP,
      body: async () => 1,
    });
    expect(sinks.hasHandler()).toBe(false);

    callbacks.onContinuationNeeded = undefined;
    await expect(
      withContinuationLoop<number>({
        ctx: { projectDir, sessionId, callbacks, bus: createEventBus(), sinks },
        state,
        step: PLANNER_STEP,
        body: async () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    expect(sinks.hasHandler()).toBe(false);
  });
});
