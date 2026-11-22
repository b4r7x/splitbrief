import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { makeMessage, setupProject } from '#testing/helpers/queue.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { expectImagePathLine } from '#testing/helpers/user-message.js';
import { briefCorrections } from '../../../core/state/lineage.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import type { ImplementerResult } from '../../implementers/types.js';
import { recordBriefCorrection } from '../state-ops/corrections.js';
import { transitionAndSave } from '../state-ops/transition.js';
import { clearPendingQueue } from './clear.js';
import { formatDrainedMessages } from './prompt.js';
import { enqueueUserMessage } from './enqueue.js';
import {
  absorbBuildCorrections,
  absorbBuildCorrectionsById,
  buildCorrectionInput,
  buildSeatSupportsImages,
  recordSteerCorrection,
  runWithCorrectionPasses,
} from './build-corrections.js';
import { createSteeringPort, type SteerOutcome } from '../../calls/steering.js';
import { createQueueHandler } from './submit.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import { makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { trackMidCallDelivery } from './mid-call.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import type { ModelCacheAccessor } from '../../providers/model/runtime-snapshot.js';
import type { ConfiguredProviderRuntime } from '../../detection/provider-outcomes.js';
import { resolveAutoModel } from '../../../core/providers/model-selection.js';

describe('buildSeatSupportsImages', () => {
  const config = makeConfig({
    implementer: { kind: 'api', provider: 'lm-studio', model: 'fixture' },
  });
  const catalog = {
    lmstudio: {
      id: 'lmstudio',
      models: { fixture: { id: 'fixture', modalities: { input: ['text', 'image'] } } },
    },
  };

  it.each([true, false])('uses the runtime image fact %s before the catalog', (supportsImages) => {
    expect(
      buildSeatSupportsImages({
        config,
        modelCache: {
          getProviderModels: () => [{ id: 'fixture', supportsImages }],
          getModelsDevCatalog: () => catalog,
        },
      }),
    ).toBe(supportsImages);
  });

  it.each([null, [{ id: 'fixture' }]])(
    'uses the catalog when runtime has no image fact: %j',
    (models) => {
      expect(
        buildSeatSupportsImages({
          config,
          modelCache: {
            getProviderModels: () => models,
            getModelsDevCatalog: () => catalog,
          },
        }),
      ).toBe(true);
    },
  );

  it('resolves the automatic model before looking up its image fact', () => {
    const automatic = makeConfig({
      implementer: { kind: 'api', provider: 'ollama', model: 'auto' },
    });
    const id = resolveAutoModel('auto', 'ollama');
    if (id === undefined) throw new Error('Fixture provider has no automatic model');
    expect(
      buildSeatSupportsImages({
        config: automatic,
        modelCache: {
          getProviderModels: (provider, kind) =>
            provider === 'ollama' && kind === 'api' ? [{ id, supportsImages: true }] : null,
          getModelsDevCatalog: () => null,
        },
      }),
    ).toBe(true);
  });

  it('treats a missing cache and a different model as unknown', () => {
    expect(buildSeatSupportsImages({ config })).toBe(false);
    expect(
      buildSeatSupportsImages({
        config,
        modelCache: {
          getProviderModels: () => [{ id: 'other-model', supportsImages: true }],
          getModelsDevCatalog: () => null,
        },
      }),
    ).toBe(false);
    expect(
      buildSeatSupportsImages({
        config: makeConfig({ implementer: { kind: 'agent', command: 'cat', model: 'fixture' } }),
      }),
    ).toBe(false);
  });
});

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) cleanupTempDir(directory);
});

function writeImage(projectDir: string, id: string) {
  const path = join(projectDir, `${id}.png`);
  writeFileSync(path, 'image');
  return { id, path, kind: 'image' as const, mimeType: 'image/png', sizeBytes: 5 };
}

function setupBuild() {
  const { bus, events } = makeBusRecorder();
  const ref = {
    ...setupProject(directories),
    config: makeConfig({ implementer: { kind: 'cli', tool: 'codex', model: 'fixture' } }),
    bus,
  };
  const task = makeTask();
  let state = makeImplState([task]);
  saveState(ref, state);
  const enqueue = (text: string) => {
    state = enqueueUserMessage({
      ...ref,
      state,
      message: plainUserMessage(text),
      phase: 'implementing',
      bus,
      reviewNone: false,
    }).state;
  };
  const absorb = () => {
    const result = absorbBuildCorrections({ ...ref, state, taskId: task.id, bus });
    state = result.state;
    return result.count;
  };
  return {
    ref,
    task,
    bus,
    events,
    enqueue,
    absorb,
    getState: () => state,
    correctionOptions: {
      application: {
        wctx: { ...ref, bus },
        state: () => state,
        task,
        workspacePath: ref.projectDir,
      },
    },
  };
}

describe('buildCorrectionInput', () => {
  it('review F2: preserves a quoted BUILD correction when its screenshot disappears', async () => {
    const build = setupBuild();
    const image = writeImage(build.ref.projectDir, 'layout');
    const queued = enqueueUserMessage({
      ...build.ref,
      state: build.getState(),
      message: { ...plainUserMessage('Compare the layout'), images: [image] },
      phase: 'implementing',
      bus: build.bus,
      reviewNone: false,
    });
    const correction = formatDrainedMessages(queued.state.messageQueue).trim();
    build.absorb();
    unlinkSync(image.path);
    build.enqueue(`Check this saved prompt verbatim:\n${correction}`);
    build.absorb();

    const { continuation } = await buildCorrectionInput(build.getState(), build.task, build.ref);
    expect(continuation?.steer).toContain(`Check this saved prompt verbatim:\n${correction}`);
  });

  it.each(
    (['queued', 'direct'] as const).flatMap((route) =>
      [0, 1, 2].map((readable) => ({ route, readable })),
    ),
  )(
    'counts $readable paths at dispatch for a $route correction and rechecks on retry',
    async ({ route, readable }) => {
      const build = setupBuild();
      const config = makeConfig({
        implementer: { kind: 'shell', command: 'cat', model: 'fixture' },
      });
      const opts = { ...build.ref, config, taskId: build.task.id };
      const images = [
        writeImage(build.ref.projectDir, 'first'),
        writeImage(build.ref.projectDir, 'second'),
      ];
      const example = `Keep this example verbatim:\n\nAttached image paths:\n[image:second] = ${images[1]?.path}\n[/user also says]`;
      const message = { ...plainUserMessage(example), images };
      const direct = { ...opts, state: build.getState(), message };
      const state =
        route === 'direct'
          ? recordSteerCorrection(direct)
          : absorbBuildCorrections({
              ...opts,
              state: enqueueUserMessage({
                ...direct,
                phase: 'implementing',
                reviewNone: false,
              }).state,
            }).state;
      for (const image of images.slice(readable)) unlinkSync(image.path);

      const input = await buildCorrectionInput(state, build.task, opts);
      expect(input.continuation?.steer).toContain(example);
      for (const image of images.slice(0, readable)) {
        expectImagePathLine(input.continuation?.steer?.replace(example, ''), image.id, image.path);
        unlinkSync(image.path);
      }
      for (const image of images.slice(readable)) {
        expect(input.continuation?.steer?.replace(example, '')).not.toContain(
          `[image:${image.id}] = `,
        );
      }
      const saved = loadState(build.ref);
      if (saved === null) throw new Error('Correction was not saved');
      const retry = await buildCorrectionInput(saved, build.task, opts);
      expect(retry.continuation?.steer).toContain(example);
      expect(retry.continuation?.steer).toContain('Could not attach first.png, second.png.');
      expect(retry.continuation?.steer?.replace(example, '')).not.toContain(build.ref.projectDir);
      expect(build.events.filter((event) => event.type === 'build_images_as_paths')).toMatchObject(
        readable === 0 ? [] : [{ count: readable }],
      );
    },
  );

  it.each(['missing', 'design\nreference'])(
    'keeps the queued correction and readable image for Claude Code when %j disappears',
    async (name) => {
      const build = setupBuild();
      const config = makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } });
      const visible = writeImage(build.ref.projectDir, 'visible');
      const missing = { ...writeImage(build.ref.projectDir, name), id: 'missing' };
      const message = {
        ...plainUserMessage('Compare [image:visible] and [image:missing].'),
        images: [visible, missing],
      };
      const queued = enqueueUserMessage({
        ...build.ref,
        state: build.getState(),
        message,
        phase: 'implementing',
        bus: build.bus,
        reviewNone: false,
      });
      unlinkSync(missing.path);
      const { state } = absorbBuildCorrections({
        ...build.ref,
        config,
        state: queued.state,
        taskId: build.task.id,
        bus: build.bus,
      });

      const input = await buildCorrectionInput(state, build.task, { ...build.ref, config });

      expect(input.images).toEqual([visible]);
      expect(input.continuation?.steer).toContain(message.text);
      expectImagePathLine(input.continuation?.steer, visible.id, visible.path);
      expect(input.continuation?.steer).not.toContain(`[image:${missing.id}] = `);
      expect(input.continuation?.steer?.split(`${name}.png`)).toHaveLength(2);
      expect(input.continuation?.steer).toContain(`Could not attach ${name}.png.`);
      expect(state.lineages?.T001?.correctionImages).toEqual(message.images);
    },
  );

  it.each([true, false])(
    'uses the BUILD runtime image fact %s when two API seats share a provider',
    async (supportsImages) => {
      const build = setupBuild();
      const config = makeConfig({
        planner: {
          kind: 'api',
          provider: 'lm-studio',
          model: 'private-model',
          apiBase: 'http://localhost:1234/v1',
        },
        implementer: { kind: 'api', provider: 'lm-studio', model: 'private-model' },
      });
      const configuredProviders: ConfiguredProviderRuntime[] = [
        {
          connection: { role: 'planner', provider: 'lm-studio', contextKey: 'planner' },
          state: 'fresh',
          catalog: 'populated',
          models: [{ id: 'private-model', supportsImages: !supportsImages }],
          fetchedAt: 1,
          validatedAt: 1,
        },
        {
          connection: { role: 'implementer', provider: 'lm-studio', contextKey: 'implementer' },
          state: 'fresh',
          catalog: 'populated',
          models: [{ id: 'private-model', supportsImages }],
          fetchedAt: 1,
          validatedAt: 1,
        },
      ];
      const modelCache: ModelCacheAccessor = {
        getProviderModels: () => null,
        getModelsDevCatalog: () => ({
          lmstudio: {
            id: 'lmstudio',
            models: { 'public-model': { id: 'public-model' } },
          },
        }),
        getScopedProviderRuntime: ({ role, provider }) =>
          configuredProviders.find(
            ({ connection }) => connection.role === role && connection.provider === provider,
          ) ?? null,
      };
      const image = writeImage(build.ref.projectDir, 'reference');
      const images = [image];
      const opts = {
        ...build.ref,
        config,
        modelCache,
        taskId: build.task.id,
      };
      const state = recordSteerCorrection({
        ...opts,
        state: build.getState(),
        message: { ...plainUserMessage('use the image'), images },
      });
      const input = await buildCorrectionInput(state, build.task, opts);

      expect(input.images).toEqual(supportsImages ? images : undefined);
      expect(input.continuation?.steer).toContain('use the image');
      expectImagePathLine(input.continuation?.steer, image.id, image.path);
      expect(build.events).toEqual(
        supportsImages
          ? []
          : [
              expect.objectContaining({
                type: 'build_images_as_paths',
                phase: 'implementing',
                taskId: build.task.id,
                count: 1,
              }),
            ],
      );
    },
  );
});

describe('recordBriefCorrection', () => {
  it('persists and deduplicates correction images on the task lineage', async () => {
    const build = setupBuild();
    const image = writeImage(build.ref.projectDir, 'reference');
    const first = recordBriefCorrection(
      build.ref,
      build.getState(),
      build.task.id,
      'use the image',
      [image],
    );
    const duplicate = recordBriefCorrection(build.ref, first, build.task.id, 'use the image', [
      image,
    ]);
    expect(duplicate.stateRevision).toBe(first.stateRevision);
    const saved = loadState(build.ref);
    if (saved === null) throw new Error('Correction was not saved');
    const input = await buildCorrectionInput(saved, build.task, build.ref);
    const pathLine = expectImagePathLine(input.continuation?.steer, image.id, image.path);
    expect(input).toEqual({
      images: [image],
      continuation: {
        steer: `use the image\n\nAttached image paths:\n${pathLine}`,
      },
    });
    expect(await buildCorrectionInput(saved, makeTask({ id: 'T099' }), build.ref)).toEqual({});
    const child = await buildCorrectionInput(
      saved,
      makeTask({ id: 'T002', parentId: build.task.id }),
      build.ref,
    );
    const childPathLine = expectImagePathLine(child.continuation?.steer, image.id, image.path);
    expect(child.images).toEqual(input.images);
    expect(child.continuation?.steer?.replace(childPathLine, pathLine)).toBe(
      input.continuation?.steer,
    );
  });

  it('rebases a stale caller before recording a new correction', () => {
    const build = setupBuild();
    const stale = build.getState();
    build.enqueue('keep the queue');
    transitionAndSave(build.ref, build.getState(), {
      type: 'RECORD_CORRECTION',
      taskId: build.task.id,
      text: 'keep the saved correction',
    });

    const next = recordBriefCorrection(build.ref, stale, build.task.id, 'add the next correction');

    expect(briefCorrections(next, build.task.id)).toEqual([
      'keep the saved correction',
      'add the next correction',
    ]);
    expect(next.messageQueue[0]?.text).toBe('keep the queue');
    expect(loadState(build.ref)).toEqual(next);
  });

  it('returns the saved head without writing an already recorded correction', () => {
    const build = setupBuild();
    const stale = build.getState();
    const saved = transitionAndSave(build.ref, stale, {
      type: 'RECORD_CORRECTION',
      taskId: build.task.id,
      text: 'keep this correction once',
    });

    const next = recordBriefCorrection(
      build.ref,
      stale,
      build.task.id,
      'keep this correction once',
    );

    expect(next).toEqual(saved);
    expect(loadState(build.ref)).toEqual(saved);
    expect(briefCorrections(next, build.task.id)).toEqual(['keep this correction once']);
  });
});

describe('absorbBuildCorrections', () => {
  it('review F1: counts only readable paths delivered to a text-only BUILD seat', async () => {
    const build = setupBuild();
    const config = makeConfig({ implementer: { kind: 'shell', command: 'cat', model: 'fixture' } });
    const available = writeImage(build.ref.projectDir, 'available');
    const missing = writeImage(build.ref.projectDir, 'missing');
    const queued = enqueueUserMessage({
      ...build.ref,
      state: build.getState(),
      message: { ...plainUserMessage('Compare the screenshots'), images: [available, missing] },
      phase: 'implementing',
      bus: build.bus,
      reviewNone: false,
    });
    unlinkSync(missing.path);
    const { state } = absorbBuildCorrections({
      ...build.ref,
      config,
      taskId: build.task.id,
      state: queued.state,
      bus: build.bus,
    });
    const input = await buildCorrectionInput(state, build.task, { ...build.ref, config });
    expectImagePathLine(input.continuation?.steer, available.id, available.path);
    expect(input.continuation?.steer).not.toContain(`[image:${missing.id}] = `);
    expect(build.events.filter((event) => event.type === 'build_images_as_paths')).toMatchObject([
      { count: 1 },
    ]);
  });

  it('records two deliveries of the same image separately while retaining one correction image', async () => {
    const build = setupBuild();
    const config = makeConfig({
      implementer: { kind: 'shell', command: 'cat', model: 'fixture' },
    });
    const image = writeImage(build.ref.projectDir, 'repeated');
    let state = build.getState();
    for (let delivery = 0; delivery < 2; delivery += 1) {
      state = enqueueUserMessage({
        ...build.ref,
        state,
        message: { ...plainUserMessage('Use the reference'), images: [image] },
        phase: 'implementing',
        bus: build.bus,
        reviewNone: false,
      }).state;
      state = absorbBuildCorrections({
        ...build.ref,
        config,
        state,
        taskId: build.task.id,
        bus: build.bus,
      }).state;
      expect(
        (await buildCorrectionInput(state, build.task, { ...build.ref, config })).images,
      ).toBeUndefined();
    }
    expect(state.lineages?.T001?.correctionImages).toEqual([image]);
    expect(build.events.filter((event) => event.type === 'build_images_as_paths')).toEqual([
      expect.objectContaining({ taskId: build.task.id, count: 1 }),
      expect.objectContaining({ taskId: build.task.id, count: 1 }),
    ]);
  });

  it.each([
    [
      'vision API',
      makeConfig({ implementer: { kind: 'api', provider: 'lm-studio', model: 'fixture' } }),
      true,
      true,
    ],
    [
      'text API',
      makeConfig({ implementer: { kind: 'api', provider: 'lm-studio', model: 'fixture' } }),
      false,
      false,
    ],
    [
      'unknown API',
      makeConfig({ implementer: { kind: 'api', provider: 'lm-studio', model: 'fixture' } }),
      undefined,
      false,
    ],
    [
      'codex',
      makeConfig({ implementer: { kind: 'cli', tool: 'codex', model: 'fixture' } }),
      undefined,
      true,
    ],
    [
      'cursor with an unknown image fact',
      makeConfig({ implementer: { kind: 'cli', tool: 'cursor', model: 'fixture' } }),
      undefined,
      true,
    ],
    [
      'text-only cursor',
      makeConfig({ implementer: { kind: 'cli', tool: 'cursor', model: 'fixture' } }),
      false,
      false,
    ],
    [
      'shell',
      makeConfig({ implementer: { kind: 'shell', command: 'cat', model: 'fixture' } }),
      undefined,
      false,
    ],
  ] as const)(
    'gates correction images for %s and records path delivery once',
    async (_name, config, vision, supported) => {
      const build = setupBuild();
      const image = writeImage(build.ref.projectDir, 'reference');
      const modelCache: ModelCacheAccessor = {
        getModelsDevCatalog: () => null,
        getProviderModels: () =>
          vision === undefined ? null : [{ id: 'fixture', supportsImages: vision }],
      };
      const state = enqueueUserMessage({
        ...build.ref,
        state: build.getState(),
        message: { ...plainUserMessage('CORRECTION'), images: [image] },
        phase: 'implementing',
        bus: build.bus,
        reviewNone: false,
      }).state;
      const opts = {
        ...build.ref,
        config,
        modelCache,
        state,
        taskId: build.task.id,
        bus: build.bus,
      };
      const result = absorbBuildCorrections(opts);
      const input = await buildCorrectionInput(result.state, build.task, opts);
      expect(input.images).toEqual(supported ? [image] : undefined);
      expect(input.continuation?.steer).toContain('CORRECTION');
      expectImagePathLine(input.continuation?.steer, image.id, image.path);
      expect(build.events.filter((event) => event.type === 'build_images_as_paths')).toEqual(
        supported
          ? []
          : [expect.objectContaining({ phase: 'implementing', taskId: 'T001', count: 1 })],
      );
      expect(absorbBuildCorrections({ ...opts, state: result.state }).count).toBe(0);
      await buildCorrectionInput(result.state, build.task, opts);
      expect(build.events.filter((event) => event.type === 'build_images_as_paths')).toHaveLength(
        supported ? 0 : 1,
      );
    },
  );

  it('retains images from the delivered mid-call message and leaves other images pending', async () => {
    const build = setupBuild();
    const messages = ['delivered', 'pending'].map((id) => ({
      ...plainUserMessage(`Use the ${id} screenshot`),
      images: [writeImage(build.ref.projectDir, id)],
    }));
    let state = build.getState();
    for (const message of messages) {
      state = enqueueUserMessage({
        ...build.ref,
        state,
        message,
        phase: 'implementing',
        bus: build.bus,
        reviewNone: false,
      }).state;
    }
    const id = state.messageQueue[0]?.id;
    if (id === undefined) throw new Error('Image message was not queued');
    const result = absorbBuildCorrectionsById({
      ...build.ref,
      state,
      taskId: build.task.id,
      bus: build.bus,
      ids: [id],
      via: 'mid-call',
    });
    expect(result.count).toBe(1);
    expect(result.state.messageQueue[0]?.deliveredMidCall).toBe(true);
    expect(result.state.messageQueue[1]?.deliveredTo?.implementer).toBeUndefined();
    const input = await buildCorrectionInput(result.state, build.task, build.ref);
    expect(input.images).toEqual(messages[0]?.images);
    expectImagePathLine(
      input.continuation?.steer,
      'delivered',
      join(build.ref.projectDir, 'delivered.png'),
    );
    expect(input.continuation?.steer).not.toContain('/pending.png');
  });

  it('delivers only the supplied IDs and keeps the other messages pending', () => {
    const build = setupBuild();
    build.enqueue('deliver this message');
    const id = build.getState().messageQueue[0]?.id;
    if (id === undefined) throw new Error('expected a message');
    build.enqueue('keep this message pending');
    const result = absorbBuildCorrectionsById({
      ...build.ref,
      state: build.getState(),
      taskId: build.task.id,
      bus: build.bus,
      ids: [id],
      via: 'mid-call',
    });

    expect(result.count).toBe(1);
    expect(result.state.messageQueue[0]?.deliveredMidCall).toBe(true);
    expect(result.state.messageQueue[1]?.drainedAt).toBeUndefined();
    expect(briefCorrections(result.state, build.task.id)).toEqual([
      expect.stringContaining('deliver this message'),
    ]);
    expect(briefCorrections(result.state, build.task.id)[0]).not.toContain(
      'keep this message pending',
    );
    expect(
      absorbBuildCorrectionsById({
        ...build.ref,
        state: result.state,
        taskId: build.task.id,
        bus: build.bus,
        ids: [id],
        via: 'mid-call',
      }).count,
    ).toBe(0);
  });

  it('delivers two pending messages as one correction and drains them once', () => {
    const build = setupBuild();
    build.enqueue('keep the parser shared');
    build.enqueue('preserve the error text');

    expect(build.absorb()).toBe(2);
    const saved = loadState(build.ref);
    expect(saved?.messageQueue).toHaveLength(2);
    for (const message of saved?.messageQueue ?? []) {
      expect(message.deliveredTo?.implementer).toBeDefined();
      expect(message.drainedAt).toBeDefined();
    }
    const corrections = briefCorrections(build.getState(), build.task.id);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toContain('keep the parser shared');
    expect(corrections[0]).toContain('preserve the error text');
    expect(build.events.filter((event) => event.type === 'queue_drained')).toEqual([
      expect.objectContaining({ seat: 'build', taskId: build.task.id, count: 2 }),
    ]);

    expect(build.absorb()).toBe(0);
    expect(briefCorrections(build.getState(), build.task.id)).toEqual(corrections);
    expect(build.events.filter((event) => event.type === 'queue_drained')).toHaveLength(1);
  });

  it('leaves drained and natively delivered messages untouched', () => {
    const build = setupBuild();
    const ts = new Date().toISOString();
    const messages = [
      { ...makeMessage('already drained'), id: 'drained', drainedAt: ts },
      {
        ...makeMessage('already native'),
        id: 'native',
        deliveredViaNative: true,
        nativeDeliveryState: 'delivered' as const,
      },
      {
        ...makeMessage('already delivered to BUILD'),
        id: 'build',
        deliveredTo: { implementer: ts },
      },
    ];
    saveState(build.ref, { ...build.getState(), messageQueue: messages });

    expect(build.absorb()).toBe(0);
    expect(loadState(build.ref)?.messageQueue).toEqual(messages);
    expect(briefCorrections(build.getState(), build.task.id)).toEqual([]);
    expect(build.events).toEqual([]);
  });

  it('does not deliver a cleared message from a stale caller', () => {
    const build = setupBuild();
    build.enqueue('never mind');
    clearPendingQueue({ ...build.ref, state: build.getState(), bus: build.bus });

    expect(build.absorb()).toBe(0);
    expect(loadState(build.ref)?.messageQueue).toEqual([]);
    expect(briefCorrections(build.getState(), build.task.id)).toEqual([]);
    expect(build.events.filter((event) => event.type === 'queue_drained')).toEqual([]);
  });

  it('keeps persisted corrections and does not record the same batch twice', () => {
    const build = setupBuild();
    build.enqueue('use the existing formatter');
    const correction = formatDrainedMessages(build.getState().messageQueue).trim();
    let saved = transitionAndSave(build.ref, build.getState(), {
      type: 'RECORD_CORRECTION',
      taskId: build.task.id,
      text: 'keep the public signature',
    });
    saved = transitionAndSave(build.ref, saved, {
      type: 'RECORD_CORRECTION',
      taskId: build.task.id,
      text: correction,
    });

    expect(build.absorb()).toBe(1);
    expect(briefCorrections(build.getState(), build.task.id)).toEqual(
      briefCorrections(saved, build.task.id),
    );
    expect(loadState(build.ref)?.messageQueue[0]?.deliveredTo?.implementer).toBeDefined();
  });
});

describe('runWithCorrectionPasses', () => {
  it.each(['first call', 'correction pass'] as const)(
    'counts completed usage once when stopped while settling delivery after the %s',
    async (call) => {
      const build = setupBuild();
      const controller = new AbortController();
      const delivery = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();

      const complete = async (): Promise<ImplementerResult> => {
        trackMidCallDelivery(build.ref, 'pending-delivery', delivery.promise);
        returned.resolve();
        return { success: true, output: 'completed' };
      };
      const pass = vi.fn(complete);
      const running = runWithCorrectionPasses({
        ...build.correctionOptions,
        ref: build.ref,
        first:
          call === 'first call'
            ? complete
            : async (): Promise<ImplementerResult> => {
                build.enqueue('correct this brief');
                return {
                  success: true,
                  output: 'first',
                };
              },
        pass,
        absorb: build.absorb,
        signal: controller.signal,
      });
      await returned.promise;
      await Promise.resolve();
      controller.abort();
      delivery.resolve();
      const result = await running;

      expect(result.output).toBe('completed');

      expect(pass).toHaveBeenCalledTimes(call === 'first call' ? 0 : 1);
    },
  );

  it.each(['delivered', 'uncertain'] as const)(
    'settles a %s mid-call message before the correction pass',
    async (outcome) => {
      const build = setupBuild();
      let state = build.getState();
      const steering = createSteeringPort();
      const send = Promise.withResolvers<SteerOutcome>();
      steering.attach({
        callId: 'build-call',
        role: 'implementer',
        taskId: build.task.id,
        send: () => send.promise,
      });
      const handler = createQueueHandler({
        ...build.ref,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        bus: build.bus,
        planner: makePlanner(),
        serialize: createWriteSequencer(),
        steering,
      });
      const absorb = vi.fn(() => {
        const result = absorbBuildCorrections({
          ...build.ref,
          state,
          taskId: build.task.id,
          bus: build.bus,
        });
        state = result.state;
        return result.count;
      });
      const pass = vi.fn(async () => ({ success: true }));
      const returned = Promise.withResolvers<void>();
      const running = runWithCorrectionPasses({
        ...build.correctionOptions,
        ref: build.ref,
        first: async () => {
          await handler(plainUserMessage('keep the correction'), 'implementing');
          returned.resolve();
          return { success: true };
        },
        pass,
        absorb,
      });
      await returned.promise;
      await Promise.resolve();
      expect(absorb).not.toHaveBeenCalled();

      send.resolve(outcome);
      await running;

      expect(pass).toHaveBeenCalledTimes(outcome === 'delivered' ? 0 : 1);
      expect(briefCorrections(state, build.task.id)).toHaveLength(1);
      if (outcome === 'uncertain')
        expect(briefCorrections(state, build.task.id)[0]).toContain(
          'You may have seen this message already during your last call:',
        );
      expect(build.events.filter((event) => event.type === 'queue_drained')).toHaveLength(1);
    },
  );

  it.each(['success', 'failure', 'abort'] as const)(
    'records the first application before absorbing or returning after %s',
    async (outcome) => {
      const build = setupBuild();
      const controller = new AbortController();
      const applied: ImplementerResult = {
        success: outcome !== 'failure',
        output: 'first',
        applyResult: {
          callId: 'first-call',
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
      const receipt = () =>
        readEvidenceLedger(build.ref)?.tasks.find((entry) => entry.id === build.task.id)?.apiApply;
      const pass = vi.fn(async (): Promise<ImplementerResult> => {
        expect(receipt()?.callId).toBe('first-call');
        return { success: false, output: 'transport failed' };
      });
      const absorb = vi.fn(() => {
        expect(receipt()?.callId).toBe('first-call');
        return build.absorb();
      });

      await runWithCorrectionPasses({
        ...build.correctionOptions,
        ref: build.ref,
        first: async () => {
          build.enqueue('keep the creation');
          if (outcome === 'abort') controller.abort();
          return applied;
        },
        pass,
        absorb,
        signal: controller.signal,
        application: {
          wctx: { ...build.ref, bus: build.bus },
          state: build.getState,
          task: build.task,
          workspacePath: build.ref.projectDir,
        },
      });

      expect(receipt()?.callId).toBe('first-call');
      expect(pass).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
    },
  );

  it('corrects the same brief after a message arrives during the first call and sums usage', async () => {
    const build = setupBuild();
    const first = vi.fn(async (): Promise<ImplementerResult> => {
      build.enqueue('name the helper parseAmount');
      return {
        success: true,
        output: 'first',
      };
    });
    const steers: string[] = [];
    const pass = vi.fn(async (): Promise<ImplementerResult> => {
      steers.push(briefCorrections(build.getState(), build.task.id).join('\n\n'));
      return {
        success: true,
        output: 'corrected',
      };
    });

    const result = await runWithCorrectionPasses({
      ...build.correctionOptions,
      ref: build.ref,
      first,
      pass,
      absorb: build.absorb,
    });

    expect(first).toHaveBeenCalledTimes(1);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(steers[0]).toContain('name the helper parseAmount');
    expect(result.output).toBe('corrected');
  });

  it('runs only the first call when no messages arrive', async () => {
    const build = setupBuild();
    const result = { success: true, output: 'done' };
    const first = vi.fn(async () => result);
    const pass = vi.fn(async () => result);

    expect(
      await runWithCorrectionPasses({
        ...build.correctionOptions,
        ref: build.ref,
        first,
        pass,
        absorb: build.absorb,
      }),
    ).toEqual(result);
    expect(first).toHaveBeenCalledTimes(1);
    expect(pass).not.toHaveBeenCalled();
  });

  it('leaves pending messages for the retry after a failed first call', async () => {
    const build = setupBuild();
    const failure = { success: false, output: 'failed', error: 'invalid code' };
    const first = async () => {
      build.enqueue('keep the error');
      return failure;
    };
    const pass = vi.fn(async () => failure);

    expect(
      await runWithCorrectionPasses({
        ...build.correctionOptions,
        ref: build.ref,
        first,
        pass,
        absorb: build.absorb,
      }),
    ).toEqual(failure);
    expect(pass).not.toHaveBeenCalled();
    expect(loadState(build.ref)?.messageQueue[0]?.deliveredTo?.implementer).toBeUndefined();
    expect(briefCorrections(build.getState(), build.task.id)).toEqual([]);
  });

  it('leaves pending messages when the signal aborts during the first call', async () => {
    const build = setupBuild();
    const controller = new AbortController();
    const success = { success: true, output: 'done' };
    const first = async () => {
      build.enqueue('wait for me');
      controller.abort();
      return success;
    };
    const pass = vi.fn(async () => success);

    await runWithCorrectionPasses({
      ...build.correctionOptions,
      ref: build.ref,
      first,
      pass,
      absorb: build.absorb,
      signal: controller.signal,
    });

    expect(pass).not.toHaveBeenCalled();
    expect(loadState(build.ref)?.messageQueue[0]?.deliveredTo?.implementer).toBeUndefined();
  });

  it('runs another pass for a message that arrives during a correction pass', async () => {
    const build = setupBuild();
    const first = async () => {
      build.enqueue('first correction');
      return { success: true, output: 'first' };
    };
    const steers: string[] = [];
    const pass = vi.fn(async () => {
      steers.push(briefCorrections(build.getState(), build.task.id).join('\n\n'));
      if (steers.length === 1) build.enqueue('second correction');
      return {
        success: true,
        output: `pass ${steers.length}`,
      };
    });

    const result = await runWithCorrectionPasses({
      ...build.correctionOptions,
      ref: build.ref,
      first,
      pass,
      absorb: build.absorb,
    });

    expect(pass).toHaveBeenCalledTimes(2);
    expect(steers[0]).toContain('first correction');
    expect(steers[0]).not.toContain('second correction');
    expect(steers[1]).toContain('first correction');
    expect(steers[1]).toContain('second correction');
    expect(result.output).toBe('pass 2');

    expect(
      loadState(build.ref)?.messageQueue.every((m) => m.deliveredTo?.implementer !== undefined),
    ).toBe(true);
  });

  it('returns a failed pass with all usage and leaves later messages pending', async () => {
    const build = setupBuild();
    const first = async () => {
      build.enqueue('first correction');
      return { success: true, output: 'first' };
    };
    const pass = vi.fn(async () => {
      build.enqueue('next correction');
      return {
        success: false,
        output: 'failed pass',
        error: 'bad edit',
      };
    });

    const result = await runWithCorrectionPasses({
      ...build.correctionOptions,
      ref: build.ref,
      first,
      pass,
      absorb: build.absorb,
    });

    expect(pass).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      success: false,
      output: 'failed pass',
      error: 'bad edit',
    });
    expect(
      loadState(build.ref)?.messageQueue.find((m) => m.text === 'next correction')?.deliveredTo
        ?.implementer,
    ).toBeUndefined();
  });
});

it('rr-r14 F1: a resumed BUILD reports the paths first delivered after restart', async () => {
  const build = setupBuild();
  const config = makeConfig({ implementer: { kind: 'shell', command: 'cat', model: 'fixture' } });
  const opts = { ...build.ref, config, taskId: build.task.id };
  const visible = writeImage(opts.projectDir, 'visible');
  const missing = writeImage(opts.projectDir, 'removed');
  recordSteerCorrection({
    ...opts,
    state: build.getState(),
    message: { ...plainUserMessage('Compare both screenshots'), images: [visible, missing] },
  });

  unlinkSync(missing.path);
  const saved = loadState(opts);
  if (saved === null) throw new Error('Expected a saved correction');
  const resumed = makeBusRecorder();
  const input = await buildCorrectionInput(saved, build.task, { ...opts, bus: resumed.bus });
  expectImagePathLine(input.continuation?.steer, visible.id, visible.path);
  expect(input.continuation?.steer).toContain('Could not attach removed.png.');
  const counts = [...build.events, ...resumed.events].flatMap((event) =>
    event.type === 'build_images_as_paths' ? [event.count] : [],
  );
  expect(counts).toEqual([1]);
});
