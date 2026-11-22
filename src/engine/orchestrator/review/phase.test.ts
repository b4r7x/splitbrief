import { plainUserMessage } from '../../../core/types/user-input.js';
import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { imageLegend } from '../../../core/attachments/references.js';
import { preparePrompt } from '../../runners/cli-tools/prompt-transport.js';
import { CLI_PLANNER_ADAPTERS } from '../../runners/cli-tools/registry.js';
import { inputLine } from '../../runners/cli-tools/claude-code/steering.js';
import { prepareOpenAiMessages } from '../../providers/image-attach.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { makeMessage, setupProject } from '#testing/helpers/queue.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { expectCopiedImage } from '#testing/helpers/user-message.js';
import {
  failedReviewVerdict,
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { createEvidenceLedger } from '../../../core/evidence/ledger-state.js';
import { writeEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { hashTaskBrief } from '../../../core/evidence/brief-hash.js';
import { statePath } from '../../../core/state/file.js';
import { loadState } from '../../../core/state/persistence.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { isQueuedMessagePendingReviewer } from '../../../core/queue/state.js';
import { createQueueHandler } from '../queue/submit.js';
import { buildCorrectionInput, recordSteerCorrection } from '../queue/build-corrections.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import { runFinalReviewPhase } from './phase.js';
import { createContinuationHolder } from '../continuation/holder.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { createSteeringPort } from '../../calls/steering.js';
import type { TypedCallContext } from '../../planners/types.js';
import { settleMidCallDeliveries, trackMidCallDelivery } from '../queue/mid-call.js';
import { transitionAndSave } from '../state-ops/transition.js';

const git = vi.hoisted(() => ({ beforeStatus: undefined as (() => void) | undefined }));

const imageRead = vi.hoisted(() => ({
  observe: undefined as ((path: unknown, operation: 'probe' | 'read') => void) | undefined,
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    accessSync: (...args: Parameters<typeof fs.accessSync>) => {
      imageRead.observe?.(args[0], 'probe');
      return fs.accessSync(...args);
    },
  };
});

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      imageRead.observe?.(args[0], 'read');
      return fs.readFile(...args);
    },
  };
});

vi.mock('simple-git', () => ({
  simpleGit: () => ({
    raw: async () => '',
    diff: async () => '',
    status: async () => {
      const beforeStatus = git.beforeStatus;
      git.beforeStatus = undefined;
      beforeStatus?.();
      return { files: [], not_added: [] };
    },
  }),
}));

const dirs: string[] = [];

afterEach(() => {
  git.beforeStatus = undefined;
  imageRead.observe = undefined;
  for (const dir of dirs) cleanupTempDir(dir);
  dirs.length = 0;
});

function setupReview(kind: 'cli' | 'api') {
  const ref = setupProject(dirs);
  mkdirSync(join(ref.projectDir, '.git'));
  const state = makeImplState([makeTask({ id: 'T001', status: 'done' })], {
    phase: 'final-review',
    changedFilesBaseline: { head: null, fingerprints: {}, runStartChangedFiles: [] },
  });
  writeEvidenceLedger(
    ref,
    createEvidenceLedger({
      sessionId: ref.sessionId,
      feature: state.feature,
      tasks: state.tasks,
      briefHash: hashTaskBrief(state.tasks),
    }),
  );
  const { bus, events } = makeBusRecorder();
  const config = makeNoValidationConfig({
    reviewer:
      kind === 'cli'
        ? { kind: 'cli', tool: 'claude-code' }
        : {
            kind: 'api',
            provider: 'lm-studio',
            apiBase: 'https://api.example.com/v1',
            model: 'reviewer',
          },
  });
  const enqueue = (text: string) =>
    enqueueUserMessage({
      ...ref,
      state: loadState(ref) ?? state,
      message: plainUserMessage(text),
      phase: 'final-review',
      bus,
      reviewNone: false,
    });
  return {
    ...ref,
    workspaceDir: ref.projectDir,
    state,
    config,
    callbacks: makeCallbacks().callbacks,
    bus,
    events,
    enqueue,
    modelCache:
      kind === 'api'
        ? makeModelCacheAccessor({
            providerModels: { 'lm-studio': [{ id: 'reviewer', supportsImages: true }] },
          })
        : undefined,
  };
}

async function deliverReviewPrompt(
  tool: 'cursor' | 'codex',
  projectDir: string,
  raw: string,
  images: readonly Attachment[],
) {
  const adapter = CLI_PLANNER_ADAPTERS[tool];
  const args = adapter.buildArgs({
    projectDir,
    model: undefined,
    sessionId: null,
    effort: undefined,
    configuredArgs: [],
    imagePaths: images.map(({ path }) => path),
  });
  return preparePrompt(
    adapter,
    {
      executable: { path: '/usr/bin/true', fingerprint: { dev: 0, ino: 0, size: 0, mtimeMs: 0 } },
      args,
      environment: {},
      cwd: projectDir,
      signal: undefined,
      images,
    },
    args,
    raw,
  );
}

describe('final review queue delivery', () => {
  it.each(
    (['BUILD text-only', 'BUILD image', 'REVIEW image'] as const).flatMap((seat) =>
      (['fresh', 'resumed'] as const).flatMap((call) =>
        (['present', 'missing before call', 'removed at read'] as const).map((file) => ({
          seat,
          call,
          file,
        })),
      ),
    ),
  )(
    '$seat / $call / $file delivers only images read into the call',
    async ({ seat, call, file }) => {
      const opts = setupReview('cli');
      const images = ['first', 'second'].map((id): Attachment => {
        const path = join(opts.projectDir, `${id}.png`);
        writeFileSync(path, id);
        return { id, kind: 'image', path, mimeType: 'image/png', sizeBytes: id.length };
      });
      const [first, second] = images;
      if (first === undefined || second === undefined) throw new Error('Expected two images');
      const message = { ...plainUserMessage('Compare the screenshots.'), images };
      const task = makeTask();
      let state: WorkflowState;
      if (seat === 'REVIEW image') {
        state = enqueueUserMessage({
          ...opts,
          message,
          phase: 'final-review',
          reviewNone: false,
        }).state;
      } else {
        state = makeImplState([task]);
        saveState(opts, state);
        state = recordSteerCorrection({ ...opts, state, taskId: task.id, message });
      }
      const current = call === 'fresh' ? opts : { ...opts, ...makeBusRecorder() };
      if (call === 'resumed') {
        const saved = loadState(opts);
        if (saved === null) throw new Error('Expected a saved correction');
        state = saved;
      }
      if (file === 'missing before call') unlinkSync(second.path);
      const reads: string[] = [];
      const probes: string[] = [];
      const canonicalDir = realpathSync(opts.projectDir);
      imageRead.observe = (path, operation) => {
        const image = images.find(
          ({ path: original }) =>
            path === original || path === join(canonicalDir, basename(original)),
        );
        if (image === undefined) return;
        if (operation === 'probe') {
          probes.push(image.id);
        } else {
          if (image === second && file === 'removed at read' && !reads.includes(image.id)) {
            unlinkSync(image.path);
          }
          reads.push(image.id);
        }
      };

      let payload = '';
      if (seat === 'REVIEW image') {
        const reviewer = makePlanner({
          typedCall: (ctx) => ({
            seat: ctx.seat,
            typedOutput: 'fallback',
            canResume: false,
            invoke: async ({ prompt }) => {
              payload = await inputLine(prompt, ctx.images);
              return makeRunnerCallResult({
                status: 'completed',
                text: JSON.stringify(passingReviewVerdict(prompt)),
              });
            },
          }),
        });
        const result = await runFinalReviewPhase({ ...current, state, reviewer });
        expect.soft(result.reviewStatus, result.reviewText).toBe('written');
      } else {
        const input = await buildCorrectionInput(state, task, {
          ...current,
          config:
            seat === 'BUILD text-only'
              ? makeNoValidationConfig({
                  implementer: { kind: 'shell', command: 'cat', model: 'fixture' },
                })
              : makeNoValidationConfig({ implementer: { kind: 'cli', tool: 'claude-code' } }),
        });
        const text = input.continuation?.steer ?? '';
        payload =
          seat === 'BUILD text-only'
            ? text
            : await inputLine(text, input.images).catch((cause: unknown) => String(cause));
      }

      const expected = file === 'present' ? images : [first];
      if (seat === 'BUILD text-only' && file === 'present') unlinkSync(second.path);
      const delivered = images.filter((image) =>
        seat === 'BUILD text-only'
          ? payload.split('\n').some((line) => {
              const prefix = `[image:${image.id}] = `;
              if (!line.startsWith(prefix)) return false;
              const path = line.slice(prefix.length);
              expect(path).not.toBe(image.path);
              return readFileSync(path, 'utf8') === image.id;
            })
          : payload.includes(`"data":"${Buffer.from(image.id).toString('base64')}"`),
      );
      expect.soft(payload).toContain(message.text);
      expect.soft(delivered.map(({ id }) => id)).toEqual(expected.map(({ id }) => id));
      expect
        .soft(payload.match(/Could not attach [^.]+\.png\./g) ?? [])
        .toEqual(file === 'present' ? [] : ['Could not attach second.png.']);
      const counts = current.events.flatMap((event) =>
        event.type === 'build_images_as_paths' ? [event.count] : [],
      );
      expect.soft(counts).toEqual(seat === 'BUILD text-only' ? [expected.length] : []);
      if (seat !== 'BUILD text-only') {
        expect.soft(payload.match(/"type":"image"/g) ?? []).toHaveLength(expected.length);
      }
      expect.soft(reads.toSorted()).toEqual(images.map(({ id }) => id).toSorted());
      expect(probes).toEqual([]);
    },
  );

  it.each(['cli', 'api'] as const)(
    'sends the %s verdict when a queued image has disappeared',
    async (kind) => {
      const opts = setupReview(kind);
      const available: Attachment = {
        id: 'available',
        kind: 'image',
        path: join(opts.projectDir, 'available.png'),
        mimeType: 'image/png',
        sizeBytes: 5,
      };
      const missing = { ...available, id: 'missing', path: join(opts.projectDir, 'missing.png') };
      writeFileSync(available.path, 'image');
      writeFileSync(missing.path, 'image');
      const message = {
        ...plainUserMessage('Compare both reference images before giving a verdict.'),
        images: [missing, available, { ...missing, id: 'same-file' }],
      };
      enqueueUserMessage({ ...opts, message, phase: 'final-review', reviewNone: false });
      unlinkSync(missing.path);
      const delivered: string[] = [];
      const reviewer = makePlanner({
        typedCall: (ctx) => ({
          seat: ctx.seat,
          typedOutput: 'fallback',
          canResume: false,
          invoke: async ({ prompt }) => {
            const images = [...(ctx.images ?? [])];
            const transport =
              kind === 'cli'
                ? await inputLine(prompt, images)
                : JSON.stringify(
                    await prepareOpenAiMessages([{ role: 'user', content: prompt }], images),
                  );
            delivered.push(transport);
            return makeRunnerCallResult({
              status: 'completed',
              text: JSON.stringify(passingReviewVerdict(prompt)),
            });
          },
        }),
      });

      const result = await runFinalReviewPhase({ ...opts, reviewer });

      expect(result.reviewStatus, result.reviewText).toBe('written');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toContain(message.text);
      expect(delivered[0]?.match(/Could not attach missing\.png\./g)).toHaveLength(1);
      expect(delivered[0]).toContain('[image:available] = attached image 1');
      expect(delivered[0]).not.toContain('[image:missing] = attached image');
      expect(delivered[0]).toContain('aW1hZ2U=');
    },
  );

  it('L3: rebinds a v4 REVIEW message after the render image without changing its authored example', async () => {
    const opts = setupReview('cli');
    const image = {
      id: 'target',
      kind: 'image' as const,
      path: join(opts.projectDir, 'target.png'),
      mimeType: 'image/png',
      sizeBytes: 5,
    };
    writeFileSync(image.path, 'image');
    const example =
      '\n\nImages referenced above, in attachment order:\n[image:example] = attached image 1';
    const displayText = `Compare [image:target].${example}${imageLegend([image])}`;
    const render = { ...image, id: 'render', path: join(opts.projectDir, 'render.png') };
    writeFileSync(render.path, 'image');
    const queued = enqueueUserMessage({
      ...opts,
      phase: 'final-review',
      reviewNone: false,
      message: {
        ...plainUserMessage(displayText),
        text: displayText + '\n\nRequirements.',
        images: [image],
      },
    });
    writeFileSync(statePath(opts), JSON.stringify({ ...queued.state, stateVersion: 4 }));
    const replacementConfig = makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'cursor' } });
    const delivered: string[] = [];
    const reviewer = makePlanner({
      typedCall: (ctx) => ({
        seat: ctx.seat,
        typedOutput: 'fallback',
        canResume: false,
        invoke: async ({ prompt }) => {
          const sent = await deliverReviewPrompt('cursor', opts.projectDir, prompt, [
            render,
            ...(ctx.images ?? []),
          ]);
          delivered.push(sent.stdin);
          return makeRunnerCallResult({
            status: 'completed',
            text: JSON.stringify(passingReviewVerdict(prompt)),
          });
        },
      }),
    });
    const result = await runFinalReviewPhase({ ...opts, config: replacementConfig, reviewer });
    expect(result.reviewStatus).toBe('written');
    expect(delivered[0]).toContain(example);
    expect(delivered[0]?.match(/^\[image:target\] = attached image 1$/gm)).toBeNull();
    expect(delivered[0]?.match(/^\[image:target\] = attached image 2$/gm)).toHaveLength(1);
    expect(delivered[0]?.match(/^\[image:render\] = attached image 1$/gm)).toHaveLength(1);
    const paths: unknown[] = JSON.parse(delivered[0]?.split('\nAttached image paths\n')[1] ?? '[]');
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe(render.path);
    expectCopiedImage(paths[1], image.path);
    expect(delivered[0]).toContain('Requirements.');
  });

  it.each(['cursor', 'codex', 'shell'] as const)(
    'carries a REVIEW message to the %s replacement until a verdict is accepted',
    async (tool) => {
      const opts = setupReview('cli');
      const image = {
        id: 'target',
        kind: 'image' as const,
        path: join(opts.projectDir, 'target.png'),
        mimeType: 'image/png',
        sizeBytes: 5,
      };
      writeFileSync(image.path, 'image');
      const message = { ...plainUserMessage('Compare with [image:target].'), images: [image] };
      enqueueUserMessage({ ...opts, message, phase: 'final-review', reviewNone: false });
      const refused = await runFinalReviewPhase({
        ...opts,
        reviewer: makePlanner({
          typedCall: typedCallPlanAndReview(
            () => planFromTasks([]),
            () => 'invalid verdict',
          ),
        }),
      });
      expect(refused.reviewStatus).toBe('failed');
      const config = makeNoValidationConfig({
        reviewer: tool === 'shell' ? { kind: 'shell', command: 'node' } : { kind: 'cli', tool },
      });
      const calls: { text: string; images: readonly string[]; args: readonly string[] }[] = [];
      const reviewer = makePlanner({
        typedCall: (ctx) => ({
          seat: ctx.seat,
          typedOutput: 'fallback',
          canResume: false,
          invoke: async ({ prompt }) => {
            const images = ctx.images ?? [];
            const sent =
              tool === 'shell'
                ? { stdin: prompt, args: [] }
                : await deliverReviewPrompt(tool, opts.projectDir, prompt, images);
            calls.push({
              text: sent.stdin,
              args: sent.args,
              images: images.map(({ path }) => path),
            });
            return makeRunnerCallResult({
              status: 'completed',
              text: JSON.stringify(passingReviewVerdict(prompt)),
            });
          },
        }),
      });
      const accepted = await runFinalReviewPhase({
        ...opts,
        state: refused.state,
        config,
        reviewer,
      });
      expect(accepted.reviewStatus).toBe('written');
      expect(calls[0]?.text).toContain(message.text);
      expect(calls[0]?.images).toEqual(tool === 'shell' ? [] : [image.path]);
      if (tool !== 'shell') expect(calls[0]?.text).toContain(imageLegend([image]));
      if (tool === 'cursor') {
        const paths: unknown[] = JSON.parse(
          calls[0]?.text.split('\nAttached image paths\n')[1] ?? '[]',
        );
        expect(paths).toHaveLength(1);
        expectCopiedImage(paths[0], image.path);
      }
      if (tool === 'codex')
        expect(calls[0]?.args).toEqual(expect.arrayContaining(['--image', image.path]));
      await runFinalReviewPhase({ ...opts, state: accepted.state, config, reviewer });
      expect(calls[1]?.text).not.toContain(message.text);
    },
  );

  it.each([
    { kind: 'cli', withSinks: false },
    { kind: 'cli', withSinks: true },
    { kind: 'api', withSinks: false },
    { kind: 'api', withSinks: true },
  ] as const)(
    'refreshes text and images for the $kind verdict repair with sinks=$withSinks',
    async ({ kind, withSinks }) => {
      const opts = setupReview(kind);
      const message = {
        ...plainUserMessage('Inspect the queued repair image [image:repair-shot]'),
        images: [
          {
            id: 'repair-shot',
            kind: 'image' as const,
            path: join(opts.projectDir, 'repair.png'),
            mimeType: 'image/png',
            sizeBytes: 5,
          },
        ],
      };
      writeFileSync(join(opts.projectDir, 'repair.png'), 'image');
      const contexts: TypedCallContext[] = [];
      const prompts: string[] = [];
      const typedCall = typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          prompts.push(prompt);
          if (call === 1) {
            enqueueUserMessage({
              ...opts,
              state: loadState(opts) ?? opts.state,
              message,
              phase: 'final-review',
              reviewNone: false,
            });
            return 'invalid verdict';
          }
          return passingReviewVerdict(prompt);
        },
      );
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          return typedCall(ctx);
        },
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        ...(withSinks && { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } }),
      });

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain(message.text);
      expect(prompts[1]).toContain(message.text);
      expect(prompts[1]).toContain('It failed validation:');
      expect(contexts[0]?.images ?? []).toHaveLength(0);
      expect(contexts[1]?.images).toEqual(message.images);
      expect(result.state.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(0);
      expect(loadState(opts)?.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
      expect(opts.events.filter((event) => event.type === 'queue_drained')).toEqual([
        expect.objectContaining({ seat: 'review', count: 1 }),
      ]);
    },
  );

  it.each([false, true])(
    'delivers queued images to the verdict with sinks=%s',
    async (withSinks) => {
      const opts = setupReview('cli');
      const message = {
        ...plainUserMessage('Inspect [image:queue-shot]\n\nPELICAN-42'),
        images: [
          {
            id: 'queue-shot',
            kind: 'image' as const,
            path: join(opts.projectDir, 'shot.png'),
            mimeType: 'image/png',
            sizeBytes: 5,
          },
        ],
        attachedInputs: [{ kind: 'image' as const, path: join(opts.projectDir, 'shot.png') }],
      };
      writeFileSync(join(opts.projectDir, 'shot.png'), 'image');
      enqueueUserMessage({ ...opts, message, phase: 'final-review', reviewNone: false });
      const contexts: TypedCallContext[] = [];
      const prompts: string[] = [];
      const typedCall = typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt) => {
          prompts.push(prompt);
          return passingReviewVerdict(prompt);
        },
      );
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          return typedCall(ctx);
        },
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        ...(withSinks && { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } }),
      });

      expect(result.reviewStatus).toBe('written');
      expect(prompts[0]).toContain(message.text);
      expect(contexts[0]?.images).toEqual(message.images);
      expect(loadState(opts)?.messageQueue[0]?.images).toEqual(message.images);
    },
  );

  it.each([false, true])(
    'hands the continuation steer images to each verdict call with sinks=%s',
    async (withSinks) => {
      const opts = setupReview('cli');
      const steer = {
        ...plainUserMessage('Compare with [image:steer-shot]'),
        images: [
          {
            id: 'steer-shot',
            kind: 'image' as const,
            path: join(opts.projectDir, 'steer.png'),
            mimeType: 'image/png',
            sizeBytes: 5,
          },
        ],
      };
      writeFileSync(join(opts.projectDir, 'steer.png'), 'image');
      const contexts: TypedCallContext[] = [];
      const typedCall = typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          if (call === 1) opts.enqueue('check the missing guard');
          return passingReviewVerdict(prompt);
        },
      );
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          return typedCall(ctx);
        },
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        ...(withSinks && { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } }),
        continuation: createContinuationHolder({ step: { kind: 'review', cycle: 0 }, steer }),
      });

      expect(result.reviewStatus).toBe('written');
      expect(contexts).toHaveLength(2);
      expect(contexts[0]?.images).toEqual(steer.images);
      expect(contexts[1]?.images).toEqual(steer.images);
    },
  );

  it('uses one task verdict when BUILD owns an arrival during the call', async () => {
    const opts = setupReview('cli');
    const prompts: string[] = [];
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          prompts.push(prompt);
          if (call === 1)
            enqueueUserMessage({
              ...opts,
              state: loadState(opts) ?? { ...opts.state, phase: 'implementing' },
              message: plainUserMessage('correct the running brief'),
              phase: 'implementing',
              reviewNone: false,
            });
          return passingReviewVerdict(prompt);
        },
      ),
    });

    const result = await runFinalReviewPhase({
      ...opts,
      state: { ...opts.state, phase: 'implementing' },
      scope: 'task',
      reviewer,
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts).toHaveLength(1);
    expect(result.state.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(1);
    expect(opts.events).toContainEqual(
      expect.objectContaining({ type: 'message_queued', seat: 'build' }),
    );
  });

  it('keeps mid-call REVIEW messages in a later verdict prompt with a second arrival', async () => {
    const opts = setupReview('cli');
    const steering = createSteeringPort();
    const prompts: string[] = [];
    let state: WorkflowState = {
      ...opts.state,
      review: {
        cycle: 0,
        verdict: { tasks: [], criteria: [], findings: [] },
        outcome: 'pass',
        verification: [],
        at: '2026-10-10T00:01:00Z',
      },
      messageQueue: [
        {
          ...makeMessage('old review history'),
          deliveredTo: { reviewer: '2026-10-10T00:00:00Z' },
        },
      ],
    };
    const handler = createQueueHandler({
      ...opts,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      planner: makePlanner(),
      steering,
      serialize: createWriteSequencer(),
    });
    const typedCall = typedCallPlanAndReview(
      () => planFromTasks([]),
      (prompt) => {
        prompts.push(prompt);
        return passingReviewVerdict(prompt);
      },
    );
    let calls = 0;
    const reviewer = makePlanner({
      typedCall: (ctx) => {
        const call = typedCall(ctx);
        return {
          ...call,
          invoke: async (input) => {
            if (input.schema?.name === 'review_answer' && ++calls === 1) {
              const detach = steering.attach({
                callId: 'review-live',
                role: 'review',
                taskId: null,
                send: async () => 'delivered',
              });
              expect(
                await handler(plainUserMessage('message received mid-call'), 'final-review'),
              ).toMatchObject({
                status: 'accepted',
              });
              await settleMidCallDeliveries(opts);
              detach();
              expect(
                await handler(plainUserMessage('second pending message'), 'final-review'),
              ).toMatchObject({
                status: 'accepted',
              });
            }
            return call.invoke(input);
          },
        };
      },
    });

    const result = await runFinalReviewPhase({
      ...opts,
      state,
      reviewer,
      steering,
      setTrackedState: (next) => {
        state = next;
      },
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain('message received mid-call');
    expect(prompts[1]).toContain('message received mid-call');
    expect(prompts[1]).toContain('second pending message');
    expect(prompts[1]).not.toContain('old review history');
    expect(prompts[1]?.split('message received mid-call')).toHaveLength(2);
  });

  it.each(['before-verdict', 'during-verdict'] as const)(
    'waits for mid-call persistence %s without repeating the delivered message',
    async (when) => {
      const opts = setupReview('cli');
      const pending = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const prompts: string[] = [];
      const track = () => {
        const queued = opts.enqueue('already read in the live call');
        if (queued.result.status !== 'accepted') throw new Error('Expected an accepted message');
        const id = queued.result.messageId;
        trackMidCallDelivery(
          opts,
          id,
          pending.promise.then(() => {
            transitionAndSave(opts, loadState(opts) ?? opts.state, {
              type: 'DRAIN_QUEUE',
              ids: [id],
              destination: 'reviewer',
            });
          }),
        );
      };
      if (when === 'before-verdict') {
        track();
        opts.bus.subscribe((event) => {
          if (event.type === 'drift_report') started.resolve();
        });
      }
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt) => {
            prompts.push(prompt);
            if (when === 'during-verdict' && prompts.length === 1) {
              track();
              started.resolve();
            }
            return passingReviewVerdict(prompt);
          },
        ),
      });
      const run = runFinalReviewPhase({ ...opts, reviewer });
      await started.promise;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(prompts).toHaveLength(when === 'before-verdict' ? 0 : 1);
      pending.resolve();
      const result = await run;

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(1);
      if (when === 'before-verdict') expect(prompts[0]).toContain('already read in the live call');
      else expect(prompts[0]).not.toContain('already read in the live call');
      expect(result.state.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
    },
  );

  it.each([false, true])(
    'passes the port only to verdict calls with sinks=%s',
    async (withSinks) => {
      const opts = setupReview('cli');
      const steering = createSteeringPort();
      const contexts: TypedCallContext[] = [];
      const typedCall = typedCallPlanAndReview(() => planFromTasks([]), passingReviewVerdict);
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          return typedCall(ctx);
        },
      });

      const result = await runFinalReviewPhase({
        ...opts,
        steering,
        reviewer,
        ...(withSinks && { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } }),
      });

      expect(result.reviewStatus).toBe('written');
      expect(contexts).toHaveLength(1);
      expect(contexts[0]?.callbacks.steering).toBe(steering);
    },
  );

  it.each(['cli', 'api'] as const)(
    'includes pending messages in the %s verdict prompt',
    async (kind) => {
      const opts = setupReview(kind);
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt) => {
            prompts.push(prompt);
            return passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({
        ...opts,
        state: { ...opts.state, messageQueue: [makeMessage('check timezone handling')] },
        reviewer,
      });

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('check timezone handling');
      expect(result.state.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
      expect(opts.events).toContainEqual(
        expect.objectContaining({ type: 'queue_drained', seat: 'review' }),
      );
    },
  );

  it.each(['cli', 'api'] as const)(
    'reads arrivals during prompt preparation before the %s verdict',
    async (kind) => {
      const opts = setupReview(kind);
      const prompts: string[] = [];
      opts.bus.subscribe((event) => {
        if (event.type === 'drift_report')
          git.beforeStatus = () => {
            opts.enqueue('check the latest requirement');
          };
      });
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt) => {
            prompts.push(prompt);
            return passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({ ...opts, reviewer });

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('check the latest requirement');
      expect(result.state.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
    },
  );

  it.each([
    { kind: 'cli', withSinks: false },
    { kind: 'cli', withSinks: true },
    { kind: 'api', withSinks: false },
    { kind: 'api', withSinks: true },
  ] as const)(
    'replaces the $kind verdict after an arrival with sinks=$withSinks',
    async ({ kind, withSinks }) => {
      const opts = setupReview(kind);
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt, call) => {
            prompts.push(prompt);
            if (call === 1) {
              opts.enqueue('check the missing guard');
              return passingReviewVerdict(prompt);
            }
            return failedReviewVerdict(prompt, 'The guard is missing.');
          },
        ),
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        ...(withSinks ? { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } } : {}),
      });

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain('check the missing guard');
      expect(prompts[1]).toContain('check the missing guard');
      expect(result.verdict?.verdict.findings[0]?.text).toBe('The guard is missing.');
      expect(result.fixWork?.fixTasks).toHaveLength(1);
      expect(result.state.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
      expect(loadState(opts)?.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
      expect(opts.events.filter((event) => event.type === 'queue_drained')).toHaveLength(1);
    },
  );

  it.each(['cli', 'api'] as const)(
    'keeps reviewing %s arrivals until the queue is delivered',
    async (kind) => {
      const opts = setupReview(kind);
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt, call) => {
            prompts.push(prompt);
            if (call < 3) {
              opts.enqueue(`requirement ${call}`);
              return failedReviewVerdict(prompt, `superseded verdict ${call}`);
            }
            return passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({ ...opts, reviewer });

      expect(result.reviewStatus).toBe('written');
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain('requirement 1');
      expect(prompts[2]).toContain('requirement 2');
      expect(result.verdict?.outcome.kind).toBe('pass');
      expect(result.state.messageQueue).toHaveLength(2);
      expect(
        result.state.messageQueue.every((message) => message.deliveredTo?.reviewer !== undefined),
      ).toBe(true);
    },
  );

  it.each([
    { kind: 'cli', withSinks: false, successfulCalls: 0 },
    { kind: 'cli', withSinks: true, successfulCalls: 0 },
    { kind: 'api', withSinks: false, successfulCalls: 0 },
    { kind: 'api', withSinks: true, successfulCalls: 0 },
    { kind: 'cli', withSinks: false, successfulCalls: 1 },
    { kind: 'cli', withSinks: true, successfulCalls: 1 },
    { kind: 'api', withSinks: false, successfulCalls: 1 },
    { kind: 'api', withSinks: true, successfulCalls: 1 },
  ] as const)(
    'halts after exhausted $kind protocol attempts with sinks=$withSinks and $successfulCalls prior verdicts',
    async ({ kind, withSinks, successfulCalls }) => {
      const opts = setupReview(kind);
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt, call) => {
            prompts.push(prompt);
            if (call <= successfulCalls) {
              opts.enqueue('request another verdict');
              return passingReviewVerdict(prompt);
            }
            if (call === successfulCalls + 1) opts.enqueue('check the pending requirement');
            return call <= successfulCalls + 2 ? 'invalid verdict' : passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        ...(withSinks ? { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } } : {}),
      });

      expect(result.reviewStatus).toBe('failed');
      expect(result.verdict).toBeNull();
      expect(result.fixWork).toBeNull();
      expect(result.failure).toMatchObject({
        kind: 'seat-protocol-error',
        error: { data: { attempts: 2 } },
      });
      expect(prompts).toHaveLength(successfulCalls + 2);
      expect(prompts[successfulCalls + 1]).toContain('check the pending requirement');
      expect(result.state.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(0);
      expect(loadState(opts)?.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(0);
      expect(opts.events.filter((event) => event.type === 'queue_drained')).toHaveLength(
        successfulCalls + 1,
      );
    },
  );

  it.each([
    { kind: 'cli', withSinks: false },
    { kind: 'cli', withSinks: true },
    { kind: 'api', withSinks: false },
    { kind: 'api', withSinks: true },
  ] as const)(
    'keeps arrivals pending when cancellation races with a $kind verdict with sinks=$withSinks',
    async ({ kind, withSinks }) => {
      const opts = setupReview(kind);
      const controller = new AbortController();
      const prompts: string[] = [];
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt, call) => {
            prompts.push(prompt);
            if (call === 1) {
              opts.enqueue('check after resume');
              controller.abort();
            }
            return passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        signal: controller.signal,
        ...(withSinks ? { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } } : {}),
      });

      expect(result.reviewStatus).toBe('failed');
      expect(result.verdict).toBeNull();
      expect(prompts).toHaveLength(1);
      expect(result.state.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(1);
      expect(loadState(opts)?.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(1);
      expect(opts.events.filter((event) => event.type === 'queue_drained')).toHaveLength(0);
    },
  );

  it.each([
    { kind: 'cli', withSinks: false },
    { kind: 'cli', withSinks: true },
    { kind: 'api', withSinks: false },
    { kind: 'api', withSinks: true },
  ] as const)(
    'keeps messages pending when cancelled before the $kind verdict dispatch with sinks=$withSinks',
    async ({ kind, withSinks }) => {
      const opts = setupReview(kind);
      const controller = new AbortController();
      const prompts: string[] = [];
      opts.bus.subscribe((event) => {
        if (event.type === 'drift_report')
          git.beforeStatus = () => {
            opts.enqueue('check after resume');
            controller.abort();
          };
      });
      const reviewer = makePlanner({
        typedCall: typedCallPlanAndReview(
          () => planFromTasks([]),
          (prompt) => {
            prompts.push(prompt);
            return passingReviewVerdict(prompt);
          },
        ),
      });

      const result = await runFinalReviewPhase({
        ...opts,
        reviewer,
        signal: controller.signal,
        ...(withSinks ? { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } } : {}),
      });

      expect(result.reviewStatus).toBe('failed');
      expect(result.verdict).toBeNull();
      expect(prompts).toHaveLength(0);
      expect(loadState(opts)?.messageQueue.filter(isQueuedMessagePendingReviewer)).toHaveLength(1);
      expect(opts.events.filter((event) => event.type === 'queue_drained')).toHaveLength(0);
    },
  );

  it('retains the continuation note when a queued message requires another verdict', async () => {
    const opts = setupReview('cli');
    const prompts: string[] = [];
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          prompts.push(prompt);
          if (call === 1) opts.enqueue('check the missing guard');
          return passingReviewVerdict(prompt);
        },
      ),
    });

    const result = await runFinalReviewPhase({
      ...opts,
      reviewer,
      sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} },
      continuation: createContinuationHolder({
        step: { kind: 'review', cycle: 0 },
        steer: plainUserMessage('focus on validation'),
        partial: 'stale interrupted review output',
      }),
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('focus on validation');
    expect(prompts[0]).toContain('stale interrupted review output');
    expect(prompts[1]).toContain('focus on validation');
    expect(prompts[1]).not.toContain('stale interrupted review output');
    expect(prompts[1]).not.toContain('The previous attempt of this step was interrupted.');
    expect(prompts[1]).toContain('check the missing guard');
  });

  it('reads the queue inside a verdict continuation after an interrupt', async () => {
    const opts = setupReview('cli');
    const prompts: string[] = [];
    let abort: (() => void) | null = null;
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          prompts.push(prompt);
          if (call === 1) abort?.();
          return passingReviewVerdict(prompt);
        },
      ),
    });

    const result = await runFinalReviewPhase({
      ...opts,
      reviewer,
      callbacks: {
        ...opts.callbacks,
        onContinuationNeeded: async () => {
          opts.enqueue('check the pending correction');
          return plainUserMessage('focus on validation');
        },
      },
      sinks: {
        setAbortHandler: (handler) => {
          abort = handler;
        },
        setQueueHandler: () => {},
      },
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('check the pending correction');
    expect(prompts[1]).toContain('focus on validation');
    expect(result.state.messageQueue[0]?.deliveredTo?.reviewer).toBeDefined();
  });

  it('sends the first REVIEW steer again after a second stop and empty Continue', async () => {
    const opts = setupReview('cli');
    const message = plainUserMessage('Check the exported function signature.');
    const replies = [message];
    const prompts: string[] = [];
    let abort: (() => void) | null = null;
    const reviewer = makePlanner({
      typedCall: typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt, call) => {
          prompts.push(prompt);
          if (call <= 2) abort?.();
          return passingReviewVerdict(prompt);
        },
      ),
    });

    const result = await runFinalReviewPhase({
      ...opts,
      reviewer,
      callbacks: {
        ...opts.callbacks,
        onContinuationNeeded: async () => replies.shift() ?? plainUserMessage(''),
      },
      sinks: {
        setAbortHandler: (handler) => {
          abort = handler;
        },
        setQueueHandler: () => {},
      },
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts.map((prompt) => prompt.split(message.text).length - 1)).toEqual([0, 1, 1]);
  });
});

it('rr-r14 F2: REVIEW delivers the verdict request when an image disappears before encoding', async () => {
  const opts = setupReview('cli');
  const path = join(opts.projectDir, 'reference.png');
  writeFileSync(path, 'image');
  const message = {
    ...plainUserMessage('Check the saved layout.'),
    images: [
      { id: 'reference', kind: 'image' as const, path, mimeType: 'image/png', sizeBytes: 5 },
    ],
  };
  enqueueUserMessage({ ...opts, message, phase: 'final-review', reviewNone: false });
  const received: string[] = [];
  let removed = false;
  const reviewer = makePlanner({
    typedCall: (ctx) => ({
      seat: ctx.seat,
      typedOutput: 'fallback',
      canResume: false,
      invoke: async ({ prompt }) => {
        if (!removed) {
          unlinkSync(path);
          removed = true;
        }
        received.push(await inputLine(prompt, ctx.images));
        return makeRunnerCallResult({
          status: 'completed',
          text: JSON.stringify(passingReviewVerdict(prompt)),
        });
      },
    }),
  });

  const review = await runFinalReviewPhase({ ...opts, reviewer });
  expect(review.reviewStatus, review.reviewText).toBe('written');
  expect(received[0]).toContain(message.text);
});
