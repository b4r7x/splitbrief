import { plainUserMessage } from '../../../core/types/user-input.js';

import { afterEach, describe, it, expect } from 'vitest';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dispatchNativeInjection } from './native-injection.js';
import { createEventBus } from '../../events/bus.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { transition } from '../../../core/state/machine.js';
import type { EngineEvent } from '../../events/types.js';

import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';

import { fauxPlanner } from '#testing/helpers/faux/planner.js';
import { readQueueForPrompt, releaseQueuedMessage } from './drain.js';

import { makeResearchingState, setupProject } from '#testing/helpers/queue.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { trustedShimGate } from '#testing/helpers/command-shim.js';
import { createClaudeCodePlanner } from '../../planners/claude-code/planner.js';
import { withPlannerCallPublishing } from '../run/call-publishing.js';
import { drainAndFormat } from '../planning/queue-drain.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { clearPendingQueue } from './clear.js';
import { attachedMessage } from '#testing/helpers/user-message.js';
import { makePlanner } from '#testing/helpers/orchestrator-factories.js';

const message: QueuedMessage = {
  id: 'msg-1',
  ...plainUserMessage('please continue'),
  queuedAt: new Date().toISOString(),
  phase: 'researching',
  deliveredViaNative: false,
  nativeDeliveryState: 'pending',
};

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) cleanupTempDir(d);
  dirs = [];
});

describe('dispatchNativeInjection', () => {
  it.each([true, false])(
    'routes a queued image to a native planner with image support=%s',
    async (supportsImages) => {
      const ref = setupProject(dirs);
      const attached = {
        ...message,
        text: 'Use @notes.md\n\nPELICAN-42',
        images: [
          {
            id: 'image-1',
            kind: 'image' as const,
            path: '/outside/shot.png',
            mimeType: 'image/png',
            sizeBytes: 5,
          },
        ],
        attachedInputs: [
          { kind: 'text' as const, path: '/outside/notes.md' },
          { kind: 'image' as const, path: '/outside/shot.png' },
        ],
      };
      let state = { ...makeResearchingState(), messageQueue: [attached] };
      saveState(ref, state);
      const { planner } = fauxPlanner();
      const { bus, events } = makeBusRecorder();
      let received: unknown;
      planner.injectUserTurn = async (turn) => {
        received = turn;
        return { status: 'delivered' };
      };
      const result = await dispatchNativeInjection({
        ...ref,
        message: attached,
        planner: { ...planner, capabilities: { ...planner.capabilities, supportsImages } },
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus,
      });

      expect(result.status).toBe('delivered');
      expect(received).toMatchObject({
        text: expect.stringContaining(attached.text),
        images: supportsImages ? attached.images : [],
        attachedInputs: supportsImages
          ? attached.attachedInputs
          : attached.attachedInputs.slice(0, 1),
      });
      expect(received).toMatchObject({ text: attached.text });
      if (!supportsImages) {
        expect(events.filter((event) => event.type === 'planner_attachments_dropped')).toEqual([
          expect.objectContaining({ count: 1, reason: 'unsupported-backend' }),
        ]);
      }
      expect(received).not.toMatchObject({ text: expect.stringContaining('/outside/shot.png') });
      expect(loadState(ref)?.messageQueue[0]).toMatchObject({
        text: attached.text,
        images: attached.images,
        attachedInputs: attached.attachedInputs,
        deliveredViaNative: true,
      });
    },
  );

  it.each(['missing session', 'unsupported'] as const)(
    'an unsupported planner or missing session keeps the words pending (%s)',
    async (kind) => {
      const shimDir = createTempDir('native-injection-claude-shim');
      dirs.push(shimDir);
      const marker = join(shimDir, 'spawned');
      const shimPath = join(shimDir, 'claude');
      writeFileSync(shimPath, ['#!/bin/bash', `touch '${marker}'`, ''].join('\n'), 'utf8');
      chmodSync(shimPath, 0o755);

      const events: EngineEvent[] = [];
      const bus = createEventBus();
      bus.subscribe((event) => events.push(event));
      const { projectDir, sessionId } = setupProject(dirs);
      const correction: QueuedMessage = {
        ...message,
        ...plainUserMessage('use JWT instead'),
        phase: 'researching',
      };
      let state: WorkflowState = { ...makeResearchingState(), messageQueue: [correction] };
      saveState({ projectDir, sessionId }, state);
      const claude = withPlannerCallPublishing(
        createClaudeCodePlanner({
          cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'claude-code' })),
        }),
        { bus, getPhase: () => state.phase },
      );
      const planner = kind === 'unsupported' ? makePlanner() : claude;

      const result = await dispatchNativeInjection({
        message: correction,
        planner,
        projectDir,
        sessionId,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus,
      });

      expect(result).toEqual({
        status: 'not-delivered',
        reason: kind === 'unsupported' ? 'unsupported' : 'not-ready',
      });
      expect(existsSync(marker)).toBe(false);
      expect(loadState({ projectDir, sessionId })?.messageQueue).toEqual([correction]);
      expect(events.some((event) => event.type.startsWith('runner_call_'))).toBe(false);
      expect(events.some((event) => event.type === 'message_injected_native')).toBe(false);

      const next = await drainAndFormat(projectDir, sessionId, state, bus);
      expect(next.prefix).toContain('use JWT instead');
      expect(next.state.messageQueue[0]?.drainedAt).toBeDefined();
      expect(events.filter((event) => event.type === 'queue_drained')).toHaveLength(1);
    },
  );

  it('idle supported PLAN delivers natively once', async () => {
    const { planner } = fauxPlanner();
    planner.injectUserTurn = async () => ({ status: 'delivered' });
    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((event) => events.push(event));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };
    const dispatch = () =>
      dispatchNativeInjection({
        message,
        planner,
        projectDir,
        sessionId,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus,
      });

    await expect(dispatch()).resolves.toEqual({ status: 'delivered' });
    await expect(dispatch()).resolves.toEqual({ status: 'not-delivered', reason: 'already-owned' });
    expect(loadState({ projectDir, sessionId })?.messageQueue[0]?.nativeDeliveryState).toBe(
      'delivered',
    );
    expect(events.filter((event) => event.type === 'message_injected_native')).toHaveLength(1);

    expect(readQueueForPrompt({ projectDir, sessionId, state }).messages).toEqual([]);
  });

  it('does not resurrect a message cleared while the seat reported not ready', async () => {
    const { planner } = fauxPlanner();
    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((event) => events.push(event));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };
    planner.injectUserTurn = async () => {
      saveState({ projectDir, sessionId }, { ...state, messageQueue: [] });
      return { status: 'not-delivered', reason: 'not-ready' };
    };

    const result = await dispatchNativeInjection({
      message,
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      bus,
    });

    expect(result).toEqual({ status: 'not-delivered', reason: 'cleared' });
    expect(loadState({ projectDir, sessionId })?.messageQueue).toEqual([]);
    expect(readQueueForPrompt({ projectDir, sessionId, state }).messages).toEqual([]);
    expect(events.some((event) => event.type === 'message_injected_native')).toBe(false);
  });

  it('keeps the message queued, says so in a SPLITBRIEF row and records the cause', async () => {
    const { planner } = fauxPlanner();
    planner.injectUserTurn = async () => {
      throw new Error('socket closed');
    };

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };

    await expect(
      dispatchNativeInjection({
        message,
        planner,
        projectDir,
        sessionId,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus,
      }),
    ).resolves.toEqual({ status: 'not-delivered', reason: 'failed' });

    expect(loadState({ projectDir, sessionId })?.messageQueue).toEqual([
      expect.objectContaining({ id: 'msg-1', nativeDeliveryState: 'pending' }),
    ]);
    expect(events.some((e) => e.type === 'message_injected_native')).toBe(false);
    expect(events.filter((e) => e.type === 'info')).toEqual([
      expect.objectContaining({ message: 'Your message stays queued for the next call.' }),
    ]);
    expect(events.filter((e) => e.type === 'debug')).toEqual([
      expect.objectContaining({ message: 'native injection failed: socket closed' }),
    ]);
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });

  it('publishes a redacted preview for injected messages', async () => {
    const { planner } = fauxPlanner();
    planner.injectUserTurn = async () => ({ status: 'delivered' });

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));

    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };

    const result = await dispatchNativeInjection({
      message: {
        ...message,
        ...plainUserMessage(`secret sk-proj-abcdefghijklmnopqrstuvwxyz\n${'x'.repeat(100)}`),
      },
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (s) => {
        state = s;
      },
      bus,
    });

    expect(result).toEqual({ status: 'delivered' });
    const injected = events.find((event) => event.type === 'message_injected_native');
    if (injected?.type !== 'message_injected_native')
      throw new Error('message_injected_native event missing');
    expect(injected.preview).toContain('sk-***REDACTED***');
    expect(injected.preview).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('does not inject when the workflow signal is already aborted', async () => {
    const { planner } = fauxPlanner();
    let injected = false;
    planner.injectUserTurn = async () => {
      injected = true;
      return { status: 'delivered' };
    };

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));
    const state = makeResearchingState();
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    const result = await dispatchNativeInjection({
      message,
      planner,
      projectDir: '/tmp/does-not-matter',
      sessionId: 'sess-1',
      getState: () => state,
      setState: () => {},
      bus,
      signal: controller.signal,
    });

    expect(result).toEqual({ status: 'not-delivered', reason: 'aborted' });
    expect(injected).toBe(false);
    expect(events.find((event) => event.type === 'message_injected_native')).toBeUndefined();
    expect(events.find((event) => event.type === 'warning')).toBeUndefined();
  });

  it('does not mark delivered when aborted after injectUserTurn resolves', async () => {
    const { planner } = fauxPlanner();
    const controller = new AbortController();
    planner.injectUserTurn = async () => {
      controller.abort(new Error('cancelled'));
      return { status: 'delivered' };
    };

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };

    const result = await dispatchNativeInjection({
      message,
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      bus,
      signal: controller.signal,
    });

    expect(result).toEqual({ status: 'not-delivered', reason: 'aborted' });

    expect(events.some((event) => event.type === 'message_injected_native')).toBe(false);
  });

  it('clear during delivery does not resurrect the message', async () => {
    const { planner } = fauxPlanner();
    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };

    const offered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    planner.injectUserTurn = async () => {
      offered.resolve();
      await finish.promise;
      return { status: 'delivered' };
    };

    const delivery = dispatchNativeInjection({
      message,
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      bus,
    });

    try {
      await offered.promise;
      expect(loadState({ projectDir, sessionId })?.messageQueue[0]?.nativeDeliveryState).toBe(
        'injecting',
      );
      const cleared = clearPendingQueue({ projectDir, sessionId, state, bus });
      expect(cleared.count).toBe(1);
      expect(loadState({ projectDir, sessionId })?.messageQueue).toEqual([]);
    } finally {
      finish.resolve();
      await expect(delivery).resolves.toEqual({ status: 'not-delivered', reason: 'cleared' });
    }
    expect(loadState({ projectDir, sessionId })?.messageQueue).toEqual([]);
    expect(events.some((event) => event.type === 'message_injected_native')).toBe(false);
  });

  it('cold resume drains a pending message exactly once', async () => {
    const ref = setupProject(dirs);
    const pending = { ...message, ...attachedMessage(ref.projectDir) };
    const history = {
      ...message,
      id: 'history',
      text: 'already read',
      deliveredViaNative: true,
      nativeDeliveryState: 'delivered' as const,
    };
    saveState(ref, { ...makeResearchingState(), messageQueue: [history, pending] });
    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((event) => events.push(event));
    const resume = async () => {
      const state = loadState(ref);
      if (!state) throw new Error('Expected saved PLAN messages');
      return drainAndFormat(ref.projectDir, ref.sessionId, state, bus);
    };

    const first = await resume();
    expect(first.messages).toEqual([pending]);
    expect(first.prefix).toContain(pending.text);
    expect((await resume()).messages).toEqual([]);
    expect(loadState(ref)?.messageQueue).toEqual([
      expect.objectContaining(history),
      expect.objectContaining({ id: pending.id, drainedAt: expect.any(String) }),
    ]);
    expect(events.filter((event) => event.type === 'queue_drained')).toEqual([
      expect.objectContaining({ seat: 'plan', ids: [pending.id], count: 1 }),
    ]);
  });

  it('does not erase persisted rewindPending or rewind phase when injection completes after a rewind', async () => {
    const { planner } = fauxPlanner();

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((e) => events.push(e));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };
    saveState({ projectDir, sessionId }, state);
    planner.injectUserTurn = async () => {
      saveState(
        { projectDir, sessionId },
        transition(
          { ...state, phase: 'reviewing-plan' },
          { type: 'CORRECT_PLAN', comment: 'change architecture' },
        ),
      );
      return { status: 'delivered' };
    };

    const result = await dispatchNativeInjection({
      message,
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      bus,
    });

    expect(result).toEqual({ status: 'delivered' });
    expect(state.phase).toBe('reviewing-plan');
    expect(state.rewindPending).toEqual({ target: 'plan', comment: 'change architecture' });
    expect(loadState({ projectDir, sessionId })?.rewindPending).toEqual({
      target: 'plan',
      comment: 'change architecture',
    });
    expect(loadState({ projectDir, sessionId })?.phase).toBe('reviewing-plan');
    expect(events.some((event) => event.type === 'message_injected_native')).toBe(true);
  });

  it('keeps a live native owner out of prompt drain', async () => {
    const { planner } = fauxPlanner();
    let finishInjection: () => void = () => {
      throw new Error('native injection was not started');
    };
    planner.injectUserTurn = async () =>
      new Promise((resolve) => {
        finishInjection = () => resolve({ status: 'delivered' });
      });

    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((event) => events.push(event));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };
    const native = dispatchNativeInjection({
      message,
      planner,
      projectDir,
      sessionId,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      bus,
    });

    await Promise.resolve();
    const prompt = readQueueForPrompt({ projectDir, sessionId, state });
    expect(prompt.messages).toEqual([]);

    finishInjection();

    await expect(native).resolves.toEqual({ status: 'delivered' });

    expect(state.messageQueue[0]?.nativeDeliveryState).toBe('delivered');
    expect(events.filter((event) => event.type === 'message_injected_native')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'queue_drained')).toHaveLength(0);
  });

  it('does not inject a message after a prompt reader has claimed it', async () => {
    const { planner } = fauxPlanner();
    planner.injectUserTurn = async () => ({
      status: 'delivered',
    });
    const events: EngineEvent[] = [];
    const bus = createEventBus();
    bus.subscribe((event) => events.push(event));
    const { projectDir, sessionId } = setupProject(dirs);
    let state: WorkflowState = { ...makeResearchingState(), messageQueue: [message] };
    const prompt = readQueueForPrompt({ projectDir, sessionId, state });

    expect(prompt.messages).toEqual([expect.objectContaining({ id: message.id })]);
    await expect(
      dispatchNativeInjection({
        message,
        planner,
        projectDir,
        sessionId,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus,
      }),
    ).resolves.toEqual({ status: 'not-delivered', reason: 'already-owned' });
    expect(events.filter((event) => event.type === 'message_injected_native')).toHaveLength(0);

    releaseQueuedMessage({ projectDir, sessionId }, message.id, 'prompt');
  });
});
