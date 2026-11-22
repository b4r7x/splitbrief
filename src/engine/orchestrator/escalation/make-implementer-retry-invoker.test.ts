import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeConfig, defaultContext } from '#testing/helpers/factories/config.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { setupProject } from '#testing/helpers/queue.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { expectImagePathLine } from '#testing/helpers/user-message.js';
import { briefCorrections } from '../../../core/state/lineage.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { readEvidenceLedger, writeEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { createEvidenceLedger } from '../../../core/evidence/ledger-state.js';
import { createEventBus } from '../../events/bus.js';
import { createSteeringPort, type SteerOutcome } from '../../calls/steering.js';
import { buildLanguageContext } from '../../spec/prompts/language-context.js';
import type { ImplementerOptions, RetryOptions } from '../../implementers/types.js';
import { createQueueHandler } from '../queue/submit.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import { recordedApiCreatedPaths } from '../evidence/target-writes.js';
import { recordApiApplyEvidence, recordApiRevertEvidence } from '../evidence/api-apply.js';
import { withContinuationLoop } from '../continuation/loop.js';

import { recordBriefCorrection } from '../state-ops/corrections.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { makeImplementerRetryInvoker } from './make-implementer-retry-invoker.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) cleanupTempDir(directory);
});

function makeRecordingImplementer() {
  let received: RetryOptions | undefined;
  const implementer = makeImplementer({
    retry: async (opts: RetryOptions) => {
      received = opts;
      return { success: true, output: 'fixed' };
    },
  });
  return { implementer, getReceived: () => received };
}

describe('makeImplementerRetryInvoker', () => {
  it.each([
    ['correction', true],
    ['consult', true],
    ['correction', false],
    ['consult', false],
  ] as const)(
    'allows unchanged output for a %s attempt only when it delivers an answer (%s)',
    async (kind, deliversAnswer) => {
      const ref = setupProject(directories);
      const task = makeTask();
      const { implementer, getReceived } = makeRecordingImplementer();
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind,
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('typescript'),
        phase: 'implementing',
      });

      const result = await invoker({
        task,
        lastError: 'Keep the default export.',
        attempts: 0,
        deliversAnswer,
        projectDir: ref.projectDir,
        implementer,
        config: makeConfig(),
        seat: {
          ref: { ...ref, bus: createEventBus() },
          state: makeImplState([task]),
        },
      });

      expect(result.success).toBe(true);
      expect(getReceived()).toMatchObject({ kind, allowNoChange: deliversAnswer });
    },
  );

  it('continues a cut retry on its kept work with the steer from the brief corrections', async () => {
    const ref = setupProject(directories);
    const task = makeTask();
    const state = makeImplState([task]);
    saveState(ref, state);
    const corrected = recordBriefCorrection(ref, state, task.id, 'Keep the helper.');
    const recorded: string[] = [];
    let received: RetryOptions | undefined;
    const implementer = makeImplementer({
      retry: async (opts) => {
        received = opts;
        opts.onOutput('continued the helper', {});
        return { success: true, output: 'continued' };
      },
    });
    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'consult',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: 'implementing',
    });

    await invoker({
      task,
      lastError: 'checks failed',
      attempts: 1,
      projectDir: ref.projectDir,
      implementer,
      config: makeConfig(),
      continuation: { partial: '', kept: ['src/hello.ts'] },
      recordOutput: (text) => recorded.push(text),
      seat: {
        ref: { ...ref, bus: createEventBus() },
        state: corrected,
      },
    });

    expect(received?.continuation).toEqual({
      partial: '',
      kept: ['src/hello.ts'],
      steer: 'Keep the helper.',
    });
    expect(received?.allowNoChange).toBe(true);
    expect(recorded).toEqual(['continued the helper']);
  });

  it.each(['correction', 'consult'] as const)(
    "classifies %s output using the invocation's current BUILD runner",
    async (kind) => {
      const ref = setupProject(directories);
      const { bus, events } = makeBusRecorder();
      const task = makeTask();
      const seat = { ref: { ...ref, bus }, state: makeImplState([task]) };
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind,
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('python'),
        phase: 'implementing',
      });

      for (const writesFiles of ['direct', 'extracted-code'] as const) {
        const implementer = makeImplementer({
          capabilities: { writesFiles },
          retry: async ({ onOutput }) => {
            onOutput('# Load config', { messageStart: true });
            return { success: true, output: 'fixed' };
          },
        });
        await invoker({
          task,
          lastError: 'validation failed',
          attempts: 1,
          projectDir: ref.projectDir,
          config: makeConfig(),
          implementer,
          fileIgnoreProjectDir: '/project',
          seat,
        });

        expect(events.splice(0).filter((event) => event.type === 'planner_text')).toEqual([
          {
            type: 'planner_text',
            ts: expect.any(Number),
            phase: 'implementing',
            role: 'implementer',
            content: writesFiles === 'direct' ? 'markdown' : 'plain',
            text: '# Load config',
            ...(writesFiles === 'direct' ? { messageStart: true } : {}),
          },
        ]);
      }
    },
  );

  it.each([{ createdByThisTask: undefined }, { createdByThisTask: ['src/reverted.ts'] }])(
    'uses current creation proof only when ownership was supplied as $createdByThisTask',
    async ({ createdByThisTask }) => {
      const ref = setupProject(directories);
      const task = makeTask({
        action: 'create',
        suggestedFiles: ['src/reverted.ts', 'src/kept.ts'],
      });
      const state = makeImplState([task]);
      saveState(ref, state);
      const ledger = recordApiApplyEvidence({
        ledger: createEvidenceLedger({ ...ref, feature: 'feat', tasks: [task] }),
        task,
        workspacePath: ref.projectDir,
        result: {
          callId: 'create-files',
          status: 'applied',
          candidatePaths: task.suggestedFiles,
          applied: task.suggestedFiles.map((path) => ({
            path,
            action: 'create',
            beforeSha256: null,
            afterSha256: 'a1',
            diff: '',
            linesAdded: 1,
            linesRemoved: 0,
          })),
          noops: [],
          untouched: [],
        },
      });
      writeEvidenceLedger(
        ref,
        recordApiRevertEvidence({
          ledger,
          workspacePath: ref.projectDir,
          removedPaths: ['src/reverted.ts'],
        }),
      );
      const { implementer, getReceived } = makeRecordingImplementer();
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind: 'correction',
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('typescript'),
        phase: state.phase,
      });

      await invoker({
        task,
        lastError: 'check failed',
        attempts: 1,
        projectDir: ref.projectDir,
        implementer,
        config: makeConfig(),
        createdByThisTask,
        seat: { ref: { ...ref, bus: createEventBus() }, state },
      });

      expect(getReceived()?.createdByThisTask).toEqual(
        createdByThisTask === undefined ? undefined : ['src/kept.ts'],
      );
    },
  );

  it("uses the invocation's current BUILD runner and config for a changed profile", async () => {
    const ref = setupProject(directories);
    const task = makeTask();
    const state = makeImplState([task]);
    saveState(ref, state);
    const claudeCode = { kind: 'cli', tool: 'claude-code' } as const;
    const config = makeConfig({
      implementer: claudeCode,
      implementerProfiles: {
        default: 'small',
        profiles: { big: claudeCode, small: { kind: 'cli', tool: 'codex' } },
      },
    });
    const retry = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        output: '',
        error: "You've hit your usage limit. Try again in 5 minutes.",
      })
      .mockResolvedValueOnce({ success: true, output: 'fixed' });
    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'correction',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: 'implementing',
    });

    const smallConfig = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
    await invoker({
      task,
      lastError: 'correct the first attempt',
      attempts: 0,
      projectDir: ref.projectDir,
      implementer: makeImplementer(),
      config: smallConfig,
      seat: { ref: { ...ref, bus: createEventBus(), implementerProfile: 'small' }, state },
    });

    vi.useFakeTimers();
    const pending = invoker({
      task,
      lastError: 'check failed',
      attempts: 1,
      projectDir: ref.projectDir,
      implementer: makeImplementer({ retry }),
      config,
      seat: {
        ref: { ...ref, bus: createEventBus(), implementerProfile: 'big' },
        state,
      },
    });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    let wait: WorkflowState['seatWait'];
    try {
      while (!settled) {
        wait ??= loadState(ref)?.seatWait;
        await vi.advanceTimersByTimeAsync(vi.getTimerCount() === 0 ? 1 : 30_000);
      }
    } finally {
      vi.useRealTimers();
    }
    const result = await pending;

    expect(retry).toHaveBeenCalledTimes(2);
    expect(result.runner).toBe(config.implementer);
    expect(wait?.holds).toEqual({ tool: 'claude-code', kind: 'cli', profile: 'big' });
  });

  it('passes one steering port to the retry and its correction pass', async () => {
    const ref = setupProject(directories);
    const task = makeTask();
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus, events } = makeBusRecorder();
    const steering = createSteeringPort();
    const delivery = Promise.withResolvers<SteerOutcome>();
    const detach = steering.attach({
      callId: 'prior-build',
      role: 'implementer',
      taskId: task.id,
      send: () => delivery.promise,
    });
    const handler = createQueueHandler({
      config: makeConfig(),
      ...ref,
      steering,
      bus,
      planner: makePlanner(),
      serialize: createWriteSequencer(),
      getState: () => state,
      setState: () => {},
    });
    await handler(plainUserMessage('keep this correction on retries'), state.phase);
    detach();
    const calls: ImplementerOptions[] = [];
    const implementer = makeImplementer({
      retry: async (call) => {
        calls.push(call);
        enqueueUserMessage({
          ...ref,
          state,
          bus,
          message: plainUserMessage('keep the API'),
          phase: state.phase,
          reviewNone: false,
        });
        return { success: true, output: '' };
      },
      implement: async (call) => {
        calls.push(call);
        return { success: true, output: '' };
      },
    });
    const invoke = makeImplementerRetryInvoker({
      steering,
      context: defaultContext,
      kind: 'correction',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: state.phase,
    });
    const running = invoke({
      task,
      lastError: 'checks failed',
      attempts: 1,
      projectDir: ref.projectDir,
      config: makeConfig(),
      implementer,
      seat: { ref: { ...ref, bus }, state },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const callsBeforeDelivery = calls.length;
    delivery.resolve('delivered');
    const result = await running;

    expect(callsBeforeDelivery).toBe(0);
    expect(result.success).toBe(true);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.steering).toBe(steering);
    expect(calls[0]?.continuation?.steer).toContain('keep this correction on retries');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'queue_drained', via: 'mid-call' }),
    );
    expect(calls[1]?.continuation?.steer).toContain('keep the API');
  });

  it.each(['throw', 'return'] as const)(
    'counts retry usage once after an interrupted correction exits by %s and continues',
    async (exit) => {
      const ref = setupProject(directories);
      const task = makeTask();
      const state = makeImplState([task]);
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      let abort: (() => void) | null = null;
      let retries = 0;
      const implementer = makeImplementer({
        retry: async () => {
          retries += 1;
          if (retries === 1) {
            enqueueUserMessage({
              ...ref,
              state,
              bus,
              phase: 'implementing',
              message: plainUserMessage('correct the retry'),
              reviewNone: false,
            });
          }
          return {
            success: true,
            output: 'retried',
          };
        },
        implement: async () => {
          abort?.();
          if (exit === 'throw') throw new DOMException('Stopped', 'AbortError');
          return { success: false, output: '' };
        },
      });
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind: 'correction',
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('typescript'),
        phase: 'implementing',
      });
      await withContinuationLoop({
        ctx: {
          ...ref,
          bus,
          callbacks: makeCallbacks({
            onContinuationNeeded: async () => {
              return plainUserMessage('continue this retry');
            },
          }).callbacks,
          sinks: {
            setAbortHandler: (handler) => {
              abort = handler;
            },
            setQueueHandler: () => {},
          },
        },
        state,
        step: { kind: 'brief', taskId: task.id, attempt: state.attempt },
        body: ({ signal }) =>
          invoker({
            task,
            lastError: 'validation failed',
            attempts: state.attempt,
            projectDir: ref.projectDir,
            implementer,
            config: makeConfig(),
            signal,
            seat: {
              ref: { ...ref, bus },
              state: loadState(ref) ?? state,
            },
          }),
      });

      expect(retries).toBe(2);
    },
  );

  it('records the retry application before a correction transport failure', async () => {
    const ref = setupProject(directories);
    const task = makeTask({ action: 'create', suggestedFiles: ['src/owned.ts'] });
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const implement = vi.fn(async (call: ImplementerOptions) => {
      expect(call.createdByThisTask).toEqual(['src/owned.ts']);
      expect(recordedApiCreatedPaths(ref, task, ref.projectDir)).toEqual(['src/owned.ts']);
      return { success: false, output: '', error: 'connection lost' };
    });
    const implementer = makeImplementer({
      implement,
      retry: async () => {
        enqueueUserMessage({
          ...ref,
          state,
          bus,
          phase: 'implementing',
          message: plainUserMessage('keep the creation'),
          reviewNone: false,
        });
        return {
          success: true,
          output: 'created',
          applyResult: {
            callId: 'retry-create',
            status: 'applied',
            candidatePaths: ['src/owned.ts'],
            applied: [
              {
                path: 'src/owned.ts',
                action: 'create',
                beforeSha256: null,
                afterSha256: 'a1',
                diff: '',
                linesAdded: 1,
                linesRemoved: 0,
              },
            ],
            noops: [],
            untouched: [],
          },
        };
      },
    });
    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'correction',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: 'implementing',
    });

    const result = await invoker({
      task,
      lastError: 'check failed',
      attempts: 1,
      projectDir: ref.projectDir,
      implementer,
      config: makeConfig(),
      createdByThisTask: [],
      seat: { ref: { ...ref, bus }, state },
    });

    expect(result.success).toBe(false);
    expect(result.applyResult).toBeUndefined();
    expect(implement).toHaveBeenCalledTimes(1);
    expect(
      readEvidenceLedger(ref)?.tasks.find((entry) => entry.id === task.id)?.apiApply?.callId,
    ).toBe('retry-create');
  });

  it('forwards invoke args and fixed options into the invoke-arg implementer', async () => {
    const ref = setupProject(directories);
    const { implementer, getReceived } = makeRecordingImplementer();
    const languageContext = buildLanguageContext('typescript');
    const config = makeConfig();
    const task = makeTask({
      fix: { cycle: 1, findings: [{ id: 'F1', text: 'Keep the error', acceptance: null }] },
    });
    const signal = new AbortController().signal;
    const plan = {
      summary: 'Route every write through the registry.',
      decisions: [{ text: 'Keep the registry as the one source of truth', taskId: null }],
      criteria: [],
      checks: [],
      validation: null,
    };

    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'consult',
      sessionId: ref.sessionId,
      languageContext,
      phase: 'implementing',
    });

    const result = await invoker({
      task,
      lastError: 'boom',
      attempts: 3,
      projectDir: '/staged',
      config,
      implementer,
      signal,
      sandboxEnv: { FOO: 'bar' },
      fileIgnoreProjectDir: '/project',
      changeDetection: 'file-hashes',
      createdByThisTask: ['src/owned.ts'],
      seat: {
        ref: { ...ref, bus: createEventBus() },
        state: { ...makeImplState([task]), plan },
      },
    });

    expect(result).toEqual({
      success: true,
      output: 'fixed',

      runner: config.implementer,
    });

    const received = getReceived();
    expect(received).toMatchObject({
      task,
      projectDir: '/staged',
      config,
      context: defaultContext,
      languageContext,
      error: 'boom',
      attempt: 3,
      kind: 'consult',
      sessionId: ref.sessionId,
      phase: 'implementing',
      signal,
      sandboxEnv: { FOO: 'bar' },
      fileIgnoreProjectDir: '/project',
      changeDetection: 'file-hashes',
      createdByThisTask: [],
      plan,
      allowNoChange: true,
    });
  });

  it.each([
    ['an ordinary retry', 'consult', 'success'],
    ['a held correction', 'correction', 'success'],
    ['a rejected retry', 'consult', 'rejected'],
    ['a cancelled retry', 'consult', 'cancelled'],
  ] as const)(
    "uses the invocation's current BUILD runner and config for %s",
    async (_path, kind, outcome) => {
      const ref = setupProject(directories);
      const task = makeTask();
      const seat = { ref: { ...ref, bus: createEventBus() }, state: makeImplState([task]) };
      const first = makeRecordingImplementer();
      const controller = new AbortController();
      const cancelled = new DOMException('Retry stopped', 'AbortError');
      const retry = vi.fn(async (_call: RetryOptions) => {
        if (outcome === 'cancelled') {
          controller.abort(cancelled);
          throw cancelled;
        }
        if (outcome === 'rejected') return { success: false, output: '', error: 'Invalid edit' };
        return { success: true, output: 'fixed' };
      });
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind,
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('typescript'),
        phase: 'implementing',
      });
      const args = { task, attempts: 1, lastError: 'Keep the public signature', seat };
      await invoker({
        ...args,
        projectDir: ref.projectDir,
        implementer: first.implementer,
        config: makeConfig(),
      });

      const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex', model: 'fixture' } });
      const deliversAnswer = kind === 'correction';
      const projectDir = deliversAnswer ? ref.projectDir : '/staged';
      const pending = invoker({
        ...args,
        projectDir,
        config,
        implementer: makeImplementer({ retry }),
        signal: controller.signal,
        deliversAnswer,
      });

      if (outcome === 'cancelled') {
        await expect(pending).rejects.toBe(cancelled);
      } else {
        const result = await pending;
        expect(result.runner).toBe(config.implementer);
        expect(result.success).toBe(outcome === 'success');
        expect(result.error).toBe(outcome === 'rejected' ? 'Invalid edit' : undefined);
      }
      expect(retry).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          kind,
          projectDir,
          signal: controller.signal,
          allowNoChange: deliversAnswer,
        }),
      );
      expect(retry.mock.calls[0]?.[0].config).toBe(config);
    },
  );

  it.each([true, false])(
    'uses the effective retry seat image fact (vision=%s) for its correction pass',
    async (vision) => {
      const ref = setupProject(directories);
      const imagePath = join(ref.projectDir, 'retry-reference.png');
      writeFileSync(imagePath, 'image');
      const task = makeTask();
      const state = makeImplState([task], { attempt: 2 });
      saveState(ref, state);
      const { bus, events } = makeBusRecorder();
      const implement = vi.fn(async (_call: ImplementerOptions) => ({
        success: true,
        output: 'corrected',
      }));
      const retry = vi.fn(async (_call: RetryOptions) => {
        const message = {
          ...plainUserMessage('keep the parser shared'),
          images: [
            {
              id: 'retry-reference',
              kind: 'image' as const,
              path: imagePath,
              mimeType: 'image/png',
              sizeBytes: 12,
            },
          ],
        };
        enqueueUserMessage({
          ...ref,
          state,
          bus,
          phase: 'implementing',
          message,
          reviewNone: false,
        });
        return { success: true, output: 'retried' };
      });
      const implementer = makeImplementer({ implement, retry });
      const config = makeConfig({
        implementer: { kind: 'api', provider: 'lm-studio', model: 'fixture' },
      });
      const invoker = makeImplementerRetryInvoker({
        context: defaultContext,
        kind: 'correction',
        sessionId: ref.sessionId,
        languageContext: buildLanguageContext('typescript'),
        phase: 'implementing',
      });

      await invoker({
        task,
        lastError: 'previous correction',
        attempts: 1,
        projectDir: ref.projectDir,
        implementer: makeImplementer(),
        config: makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }),
        seat: { ref: { ...ref, bus }, state },
      });

      const result = await invoker({
        task,
        lastError: 'validation failed',
        attempts: 2,
        projectDir: ref.projectDir,
        implementer,
        config,
        createdByThisTask: ['src/owned.ts'],
        seat: {
          ref: {
            ...ref,
            bus,
            modelCache: {
              getModelsDevCatalog: () => null,
              getProviderModels: () => [{ id: 'fixture', supportsImages: vision }],
            },
          },
          state,
        },
      });

      expect(retry).toHaveBeenCalledTimes(1);
      expect(implement).toHaveBeenCalledTimes(1);
      const pass = implement.mock.calls[0]?.[0];
      expect(pass?.continuation?.steer).toContain('keep the parser shared');
      expect(pass?.images).toEqual(
        vision ? [expect.objectContaining({ id: 'retry-reference', path: imagePath })] : undefined,
      );
      expectImagePathLine(pass?.continuation?.steer, 'retry-reference', imagePath);
      expect(events.filter((event) => event.type === 'build_images_as_paths')).toEqual(
        vision ? [] : [expect.objectContaining({ taskId: 'T001', count: 1 })],
      );
      expect(pass).toMatchObject({
        task,
        config,
        onOutput: retry.mock.calls[0]?.[0].onOutput,
        allowNoChange: true,
        createdByThisTask: [],
      });
      expect(pass?.continuation?.partial).toBeUndefined();
      expect(result).toMatchObject({
        success: true,
        output: 'corrected',

        runner: config.implementer,
      });
      const saved = loadState(ref);
      expect(saved?.messageQueue[0]?.deliveredTo?.implementer).toBeDefined();
      expect(saved?.attempt).toBe(2);
      expect(saved && briefCorrections(saved, task.id)).toEqual([
        expect.stringContaining('keep the parser shared'),
      ]);
      expect(events.filter((event) => event.type === 'queue_drained')).toEqual([
        expect.objectContaining({ seat: 'build', taskId: task.id, count: 1 }),
      ]);
    },
  );

  it('puts pending messages into the retry steer before the retry call', async () => {
    const ref = setupProject(directories);
    const task = makeTask();
    const initial = makeImplState([task]);
    saveState(ref, initial);
    const { bus } = makeBusRecorder();
    enqueueUserMessage({
      ...ref,
      state: initial,
      bus,
      phase: 'implementing',
      message: plainUserMessage('preserve the public signature'),
      reviewNone: false,
    });
    const { implementer, getReceived } = makeRecordingImplementer();
    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'consult',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: 'implementing',
    });

    await invoker({
      task,
      lastError: 'check failed',
      attempts: 3,
      projectDir: '/staged',
      implementer,
      config: makeConfig(),
      seat: { ref: { ...ref, bus }, state: initial },
    });

    expect(getReceived()?.continuation?.steer).toContain('preserve the public signature');
    expect(getReceived()?.allowNoChange).toBe(false);
    expect(implementer.implement).not.toHaveBeenCalled();
    const saved = loadState(ref);
    expect(saved?.messageQueue[0]?.deliveredTo?.implementer).toBeDefined();
    expect(saved && briefCorrections(saved, task.id)).toEqual([
      expect.stringContaining('preserve the public signature'),
    ]);
  });

  it('leaves a message from a failed retry pending for the retry path', async () => {
    const ref = setupProject(directories);
    const task = makeTask();
    const state = makeImplState([task]);
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const implementer = makeImplementer({
      retry: async () => {
        enqueueUserMessage({
          ...ref,
          state,
          bus,
          phase: 'implementing',
          message: plainUserMessage('keep this pending'),
          reviewNone: false,
        });
        return {
          success: false,
          output: 'bad code',
          error: 'invalid code',
          outcome: 'implementer-effect-invalid',
        };
      },
    });
    const invoker = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'correction',
      sessionId: ref.sessionId,
      languageContext: buildLanguageContext('typescript'),
      phase: 'implementing',
    });

    const result = await invoker({
      task,
      lastError: 'check failed',
      attempts: 2,
      projectDir: ref.projectDir,
      implementer,
      config: makeConfig(),
      seat: { ref: { ...ref, bus }, state },
    });

    expect(result.success).toBe(false);
    expect(implementer.implement).not.toHaveBeenCalled();
    expect(loadState(ref)?.messageQueue[0]?.deliveredTo?.implementer).toBeUndefined();
  });
});
