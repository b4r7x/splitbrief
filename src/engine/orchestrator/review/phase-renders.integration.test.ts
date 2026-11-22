import { createContinuationHolder } from '../continuation/holder.js';
import { prepareDraftSubmission } from '../../../core/composer/submission.js';
import { encodeImagePaths } from '../../runners/cli-tools/prompt-transport.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { withUpdatedTask } from '#testing/helpers/evidence-ledger.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { chmodSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRunnerCallRecorder } from '../../calls/recorder/create.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  isTuiShotsFrame,
  S9_RENDER_CHECKS,
  TUI_SHOTS_PNG,
  writeTuiShotsRender,
} from '#testing/helpers/tui-shots-renders.js';
import { prependPath, trustedShimGate } from '#testing/helpers/command-shim.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { createEvidenceLedger } from '../../../core/evidence/ledger-state.js';
import { writeEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { PLAN_FILE, rendersDir, sessionDir } from '../../../core/paths.js';
import { writeSpecFile } from '../../../core/sessions/spec-files.js';
import { sha256Hex } from '../../../utils/sha256.js';
import type { TypedCallContext } from '../../planners/types.js';
import {
  captureChangedFilesBaseline,
  serializeChangedFilesBaseline,
} from '../changed-files-baseline.js';
import { currentCandidateId } from '../evidence/record-checks.js';
import { runFinalReviewPhase } from './phase.js';
import { withPlannerCallPublishing, withReviewerCallPublishing } from '../run/call-publishing.js';
import { createJsonlSink } from '../../events/sinks/jsonl.js';
import { readRunEvents } from '../../events/replay.js';
import { NO_VISION_REVIEW } from './renders.js';
import { createCliPlanner } from '../../planners/cli.js';
import type { ConfiguredProviderRuntime } from '../../detection/provider-outcomes.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { error } from '../../../utils/error.js';

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

describe('final review render delivery', () => {
  it.each([
    { withSinks: false, withImage: true },
    { withSinks: true, withImage: true },
    { withSinks: false, withImage: false },
    { withSinks: true, withImage: false },
    { withSinks: true, withImage: false, noRenders: true },
    { withSinks: false, withImage: false, textOnly: true },
  ])(
    'records review activity with sinks=$withSinks image=$withImage no renders=$noRenders text only=$textOnly',
    async ({ withSinks, withImage, noRenders, textOnly }) => {
      const { projectDir, sessionId } = setupGitSessionProject({
        prefix: 'final-review-renders',
        sessionId: 'sess-renders',
      });
      dirs.push(projectDir);
      const ref = { projectDir, sessionId };
      writeSpecFile(ref, PLAN_FILE, 'Render the dashboard.', null);
      const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
        'base64',
      );
      writeFileSync(png, pngBytes);
      const task = makeTask({ id: 'T001', status: 'done' });
      const baseline = await captureChangedFilesBaseline(projectDir);
      const candidateId = await currentCandidateId(projectDir, baseline);
      const state = makeImplState([task], {
        changedFilesBaseline: serializeChangedFilesBaseline(baseline),
        plan: {
          summary: 'Render the dashboard.',
          decisions: [],
          criteria: [
            { id: 'C1', text: 'The dashboard is readable', checkIds: noRenders ? [] : ['K1'] },
          ],
          checks: noRenders ? [] : [{ id: 'K1', kind: 'render', value: 'dashboard' }],
          validation: null,
        },
      });
      const ledger = withUpdatedTask(
        createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
        task.id,
        (entry) => ({
          ...entry,
          checks: [
            {
              id: 'K1',
              command: 'render dashboard',
              exitCode: 0,
              artifacts: [{ path: png, sha256: sha256Hex(pngBytes) }],
              workspaceSnapshotId: withImage || textOnly ? candidateId : 'older-candidate',
              ts: '2026-10-06T03:00:00.000Z',
            },
          ],
        }),
      );
      writeEvidenceLedger(ref, ledger);
      const contexts: TypedCallContext[] = [];
      const prompts: string[] = [];
      const { bus } = makeBusRecorder();
      bus.subscribe(createJsonlSink(ref));
      const call = typedCallPlanAndReview(
        () => planFromTasks([]),
        (prompt) => {
          prompts.push(prompt);
          const verdict = passingReviewVerdict(prompt);
          return {
            ...verdict,
            criteria: verdict.criteria.map((criterion) => ({
              ...criterion,
              evidence: 'dashboard: labels are readable and columns align.',
            })),
          };
        },
      );
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          contexts.push(ctx);
          const typed = call(ctx);
          return {
            ...typed,
            invoke: async (input) => {
              const recorder = createRunnerCallRecorder({
                context: {
                  callId: 'direct-review',
                  role: 'review',
                  backendKind: 'cli',
                  runnerName: 'Codex',
                },
                onEvent: ctx.callbacks.onCallEvent,
              });
              recorder.toolUseDone({ toolUse: { id: 'check-diff', name: 'grep', input: {} } });
              recorder.finishCompleted();
              return typed.invoke(input);
            },
          };
        },
      });

      const result = await runFinalReviewPhase({
        modelCache: textOnly
          ? makeModelCacheAccessor({
              providerModels: { opencode: [{ id: 'text-only', supportsImages: false }] },
            })
          : undefined,
        ...ref,
        workspaceDir: projectDir,
        state,
        config: makeNoValidationConfig({
          reviewer: textOnly
            ? { kind: 'cli', tool: 'opencode', model: 'text-only' }
            : { kind: 'cli', tool: 'codex' },
        }),
        reviewer: withReviewerCallPublishing(reviewer, { bus, getPhase: () => 'final-review' }),
        callbacks: makeCallbacks().callbacks,
        bus,
        ...(withSinks ? { sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} } } : {}),
      });

      expect(result.reviewStatus).toBe('written');
      expect(
        (await readRunEvents(ref)).events.filter((event) => event.type === 'runner_call_tool_use'),
      ).toEqual([
        expect.objectContaining({
          stage: 'done',
          toolUse: expect.objectContaining({ id: 'check-diff' }),
        }),
      ]);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]).toMatchObject({ seat: 'reviewer', projectDir });
      expect(prompts).toHaveLength(1);
      if (withImage) {
        expect(contexts[0]?.images).toEqual([
          expect.objectContaining({
            path: realpathSync(png),
            kind: 'image',
            mimeType: 'image/png',
          }),
        ]);
        expect(prompts[0]).toContain('The rendered scenarios are attached as images.');
        expect(prompts[0]).toContain('Write one critique per rendered scenario');
        expect(prompts[0]).not.toContain(NO_VISION_REVIEW);
        expect(result.verdict?.outcome.kind).toBe('pass');
        expect(result.state.review?.verdict.criteria[0]?.evidence).toContain('dashboard:');
      } else if (!noRenders) {
        expect(contexts[0]?.images).toBeUndefined();
        expect(prompts[0]).toContain(NO_VISION_REVIEW);
        if (!textOnly) expect(prompts[0]).toContain('dashboard → no image produced');
        expect(result.verdict?.outcome.kind).toBe('fail');
        expect(result.verdict?.outcome.unverifiedCriteria).toEqual(['C1']);
        expect(result.state.review?.verdict.criteria[0]?.status).toBe('unverified');
        expect(result.state.review?.unseenRenderCriteria).toEqual(textOnly ? ['C1'] : undefined);
      }
    },
  );

  it('verifies a render check on an API reviewer whose detected model takes images', async () => {
    const { projectDir, sessionId } = setupGitSessionProject({
      prefix: 'final-review-renders-api',
      sessionId: 'sess-renders-api',
    });
    dirs.push(projectDir);
    const ref = { projectDir, sessionId };
    writeSpecFile(ref, PLAN_FILE, 'Render the dashboard.', null);
    const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(png, pngBytes);
    const task = makeTask({ id: 'T001', status: 'done' });
    const baseline = await captureChangedFilesBaseline(projectDir);
    const candidateId = await currentCandidateId(projectDir, baseline);
    const state = makeImplState([task], {
      changedFilesBaseline: serializeChangedFilesBaseline(baseline),
      plan: {
        summary: 'Render the dashboard.',
        decisions: [],
        criteria: [{ id: 'C1', text: 'The dashboard is readable', checkIds: ['K1'] }],
        checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
        validation: null,
      },
    });
    writeEvidenceLedger(
      ref,
      withUpdatedTask(
        createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
        task.id,
        (entry) => ({
          ...entry,
          checks: [
            {
              id: 'K1',
              command: 'render dashboard',
              exitCode: 0,
              artifacts: [{ path: png, sha256: sha256Hex(pngBytes) }],
              workspaceSnapshotId: candidateId,
              ts: '2026-10-06T03:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const contexts: TypedCallContext[] = [];
    const prompts: string[] = [];
    const call = typedCallPlanAndReview(
      () => planFromTasks([]),
      (prompt) => {
        prompts.push(prompt);
        const verdict = passingReviewVerdict(prompt);
        return {
          ...verdict,
          criteria: verdict.criteria.map((criterion) => ({
            ...criterion,
            evidence: 'dashboard: labels are readable and columns align.',
          })),
        };
      },
    );
    const reviewer = makePlanner({
      typedCall: (ctx) => {
        contexts.push(ctx);
        return call(ctx);
      },
    });
    const reviewerRuntime = (supportsImages: boolean): ConfiguredProviderRuntime => ({
      connection: { role: 'reviewer', provider: 'lm-studio', contextKey: 'reviewer' },
      state: 'fresh',
      catalog: 'populated',
      models: [{ id: 'vision-model', supportsImages }],
      fetchedAt: 1,
      validatedAt: 1,
    });

    const result = await runFinalReviewPhase({
      ...ref,
      workspaceDir: projectDir,
      state,
      config: makeNoValidationConfig({
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          model: 'vision-model',
          apiBase: 'http://localhost:1234/v1',
        },
      }),
      reviewer,
      callbacks: makeCallbacks().callbacks,
      bus: makeBusRecorder().bus,
      modelCache: {
        getProviderModels: () => null,
        getModelsDevCatalog: () => null,
        getScopedProviderRuntime: ({ role }) => reviewerRuntime(role === 'reviewer'),
      },
    });

    expect(result.reviewStatus).toBe('written');
    expect(contexts[0]?.images).toEqual([
      expect.objectContaining({ path: realpathSync(png), kind: 'image' }),
    ]);
    expect(prompts[0]).not.toContain(NO_VISION_REVIEW);
    expect(result.verdict?.outcome.unverifiedCriteria).toEqual([]);
    expect(result.verdict?.outcome.kind).toBe('pass');
  });

  // opencode 2.0.14 lists `opencode-go/qwen3.7-max` with input ["text"]: OpenCode sends images,
  // this model cannot read them.
  it('holds a render criterion unverified on an OpenCode reviewer whose model reads only text', async () => {
    const { projectDir, sessionId } = setupGitSessionProject({
      prefix: 'final-review-renders-text-only',
      sessionId: 'sess-renders-text-only',
    });
    dirs.push(projectDir);
    const ref = { projectDir, sessionId };
    writeSpecFile(ref, PLAN_FILE, 'Render the dashboard.', null);
    const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(png, pngBytes);
    const task = makeTask({ id: 'T001', status: 'done' });
    const baseline = await captureChangedFilesBaseline(projectDir);
    const candidateId = await currentCandidateId(projectDir, baseline);
    const state = makeImplState([task], {
      changedFilesBaseline: serializeChangedFilesBaseline(baseline),
      plan: {
        summary: 'Render the dashboard.',
        decisions: [],
        criteria: [{ id: 'C1', text: 'The dashboard is readable', checkIds: ['K1'] }],
        checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
        validation: null,
      },
    });
    writeEvidenceLedger(
      ref,
      withUpdatedTask(
        createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
        task.id,
        (entry) => ({
          ...entry,
          checks: [
            {
              id: 'K1',
              command: 'render dashboard',
              exitCode: 0,
              artifacts: [{ path: png, sha256: sha256Hex(pngBytes) }],
              workspaceSnapshotId: candidateId,
              ts: '2026-10-06T03:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const contexts: TypedCallContext[] = [];
    const prompts: string[] = [];
    const call = typedCallPlanAndReview(
      () => planFromTasks([]),
      (prompt) => {
        prompts.push(prompt);
        const verdict = passingReviewVerdict(prompt);
        return {
          ...verdict,
          criteria: verdict.criteria.map((criterion) => ({
            ...criterion,
            evidence: 'dashboard: labels are readable and columns align.',
          })),
        };
      },
    );
    const reviewer = makePlanner({
      typedCall: (ctx) => {
        contexts.push(ctx);
        return call(ctx);
      },
    });

    const result = await runFinalReviewPhase({
      ...ref,
      workspaceDir: projectDir,
      state,
      config: makeNoValidationConfig({
        reviewer: { kind: 'cli', tool: 'opencode', model: 'opencode-go/qwen3.7-max' },
      }),
      reviewer,
      callbacks: makeCallbacks().callbacks,
      bus: makeBusRecorder().bus,
      modelCache: makeModelCacheAccessor({
        providerModels: { opencode: [{ id: 'opencode-go/qwen3.7-max', supportsImages: false }] },
      }),
    });

    expect(result.reviewStatus).toBe('written');
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.images).toBeUndefined();
    expect(prompts[0]).toContain(NO_VISION_REVIEW);
    expect(result.verdict?.outcome.kind).toBe('fail');
    expect(result.verdict?.outcome.unverifiedCriteria).toEqual(['C1']);
    expect(result.state.review?.verdict.criteria[0]?.status).toBe('unverified');
    expect(result.state.review?.unseenRenderCriteria).toEqual(['C1']);
  });

  it('hands the attached render to the Codex reviewer process as --image', async () => {
    const { projectDir, sessionId } = setupGitSessionProject({
      prefix: 'final-review-render-argv',
      sessionId: 'sess-render-argv',
    });
    dirs.push(projectDir);
    const ref = { projectDir, sessionId };
    writeSpecFile(ref, PLAN_FILE, 'Render the dashboard.', null);
    const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(png, pngBytes);
    const task = makeTask({ id: 'T001', status: 'done' });
    const baseline = await captureChangedFilesBaseline(projectDir);
    const candidateId = await currentCandidateId(projectDir, baseline);
    const state = makeImplState([task], {
      changedFilesBaseline: serializeChangedFilesBaseline(baseline),
      plan: {
        summary: 'Render the dashboard.',
        decisions: [],
        criteria: [{ id: 'C1', text: 'The dashboard is readable', checkIds: ['K1'] }],
        checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
        validation: null,
      },
    });
    writeEvidenceLedger(
      ref,
      withUpdatedTask(
        createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
        task.id,
        (entry) => ({
          ...entry,
          checks: [
            {
              id: 'K1',
              command: 'render dashboard',
              exitCode: 0,
              artifacts: [{ path: png, sha256: sha256Hex(pngBytes) }],
              workspaceSnapshotId: candidateId,
              ts: '2026-10-06T03:00:00.000Z',
            },
          ],
        }),
      ),
    );
    const shimDir = createTempDir('final-review-render-shim');
    dirs.push(shimDir);
    const argvFile = join(shimDir, 'argv.txt');
    const verdict = JSON.stringify({
      tasks: [{ id: 'T001', plan: 'met', note: '' }],
      criteria: [
        {
          id: 'C1',
          status: 'pass',
          evidence: 'dashboard: labels are readable and columns align.',
        },
      ],
      findings: [],
      fixTasks: [],
      rejected: [],
      ask: null,
    });
    const line = (value: unknown): string =>
      `printf '%s\\n' '${JSON.stringify(value).replace(/'/g, "'\\''")}'`;
    writeFileSync(
      join(shimDir, 'codex'),
      [
        '#!/bin/bash',
        'cat > /dev/null',
        `printf '%s\\n' "$@" > '${argvFile}'`,
        line({ type: 'thread.started', thread_id: 'codex-review-thread' }),
        line({ type: 'item.completed', item: { type: 'agent_message', text: verdict } }),
        line({ type: 'turn.completed' }),
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(join(shimDir, 'codex'), 0o755);
    const restorePath = prependPath(shimDir);
    try {
      const reviewer = createCliPlanner({
        config: makeNoValidationConfig({ planner: { kind: 'cli', tool: 'codex' } }),
        cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'codex' })),
      });

      const result = await runFinalReviewPhase({
        modelCache: undefined,
        ...ref,
        workspaceDir: projectDir,
        state,
        config: makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'codex' } }),
        reviewer,
        callbacks: makeCallbacks().callbacks,
        bus: makeBusRecorder().bus,
      });

      expect(result.reviewStatus).toBe('written');
      const argv = readFileSync(argvFile, 'utf8').split('\n');
      expect(argv).toContain('--image');
      expect(argv[argv.indexOf('--image') + 1]).toBe(realpathSync(png));
    } finally {
      restorePath();
    }
  });
  it('passes every render criterion of six tui-shots checks that recorded 80 PNGs', async () => {
    const { projectDir, sessionId } = setupGitSessionProject({
      prefix: 'final-review-renders-s9',
      sessionId: 'sess-renders-s9',
    });
    dirs.push(projectDir);
    const ref = { projectDir, sessionId };
    writeSpecFile(ref, PLAN_FILE, 'Render the run screen.', null);
    const written = S9_RENDER_CHECKS.map((render) => ({
      render,
      paths: writeTuiShotsRender(rendersDir(ref, render.checkId), render),
    }));
    const task = makeTask({ id: 'T001', status: 'done' });
    const baseline = await captureChangedFilesBaseline(projectDir);
    const candidateId = await currentCandidateId(projectDir, baseline);
    const state = makeImplState([task], {
      changedFilesBaseline: serializeChangedFilesBaseline(baseline),
      plan: {
        summary: 'Render the run screen.',
        decisions: [],
        criteria: S9_RENDER_CHECKS.map((render, index) => ({
          id: `C${index + 1}`,
          text: `${render.scenario} reads as designed`,
          checkIds: [render.checkId],
        })),
        checks: S9_RENDER_CHECKS.map((render) => ({
          id: render.checkId,
          kind: 'render' as const,
          value: render.scenario,
        })),
        validation: null,
      },
    });
    writeEvidenceLedger(
      ref,
      withUpdatedTask(
        createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
        task.id,
        (entry) => ({
          ...entry,
          checks: written.map(({ render, paths }) => ({
            id: render.checkId,
            command: `npm run tui-shots -- --scenario ${render.scenario}`,
            exitCode: 0,
            artifacts: paths.map((path) => ({ path, sha256: sha256Hex(TUI_SHOTS_PNG) })),
            workspaceSnapshotId: candidateId,
            ts: '2026-10-06T23:07:27.690Z',
          })),
        }),
      ),
    );
    const contexts: TypedCallContext[] = [];
    const prompts: string[] = [];
    const call = typedCallPlanAndReview(
      () => planFromTasks([]),
      (prompt) => {
        prompts.push(prompt);
        const verdict = passingReviewVerdict(prompt);
        return {
          ...verdict,
          criteria: verdict.criteria.map((criterion) => ({
            ...criterion,
            evidence: 'frame at every size: rows align and nothing is cut.',
          })),
        };
      },
    );
    const reviewer = makePlanner({
      typedCall: (ctx) => {
        contexts.push(ctx);
        return call(ctx);
      },
    });

    const result = await runFinalReviewPhase({
      modelCache: undefined,
      ...ref,
      workspaceDir: projectDir,
      state,
      config: makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'claude-code' } }),
      reviewer,
      callbacks: makeCallbacks().callbacks,
      bus: makeBusRecorder().bus,
    });

    expect(result.reviewStatus).toBe('written');
    expect(prompts[0]).not.toContain(NO_VISION_REVIEW);
    expect(result.verdict?.outcome.unverifiedCriteria).toEqual([]);
    expect(result.verdict?.outcome.kind).toBe('pass');
    const images = (contexts[0]?.images ?? []).map((image) => image.path);
    for (const { paths } of written) {
      for (const frame of paths.filter(isTuiShotsFrame)) {
        expect(images).toContain(realpathSync(frame));
      }
    }
  });
});

describe('path review render evidence', () => {
  it.each([
    { attempt: 'initial', read: true, taskReview: false, precedingReads: 255 },
    { attempt: 'initial', read: true, taskReview: false, precedingReads: 256 },
    { attempt: 'initial', read: true, taskReview: true, precedingReads: 255, twoRenders: true },
    { attempt: 'initial', read: true, taskReview: false, alias: true },
    { attempt: 'initial', read: true, taskReview: true, relativePath: true },
    { attempt: 'initial', read: false, taskReview: true },
    { attempt: 'repaired', read: true, taskReview: true },
    { attempt: 'repaired', read: false, taskReview: false },
    { attempt: 'retried', read: false, taskReview: false },
    { attempt: 'interrupted', read: false, taskReview: true },
    { attempt: 'initial', read: true, taskReview: false, seeded: true },
    {
      attempt: 'initial',
      read: true,
      taskReview: false,
      seeded: true,
      twoRenders: true,
      several: true,
    },
    { attempt: 'reissued', read: true, taskReview: false },
    { attempt: 'reissued', read: false, taskReview: false },
    { attempt: 'reissued', read: false, taskReview: false, switchSeat: true },
    { attempt: 'reissued', read: false, taskReview: true, switchSeat: true },
  ])(
    'the accepted $attempt review owns its render reads (read=$read, task=$taskReview, switch=$switchSeat, preceding=$precedingReads, alias=$alias, relative=$relativePath, two=$twoRenders, seeded=$seeded, several=$several)',
    async ({
      attempt,
      read,
      taskReview,
      switchSeat,
      precedingReads,
      alias,
      relativePath,
      twoRenders,
      seeded,
      several,
    }) => {
      const { projectDir, sessionId } = setupGitSessionProject({
        prefix: 'path-review-renders',
        sessionId: 'sess-path-renders',
      });
      dirs.push(projectDir);
      const ref = { projectDir, sessionId };
      const png = join(sessionDir(projectDir, sessionId), 'dashboard.png');
      const second = join(sessionDir(projectDir, sessionId), 'details.png');
      const queued = {
        id: 'target',
        kind: 'image' as const,
        path: join(sessionDir(projectDir, sessionId), 'queued.png'),
        mimeType: 'image/png' as const,
        sizeBytes: TUI_SHOTS_PNG.length,
      };
      writeFileSync(queued.path, TUI_SHOTS_PNG);
      writeFileSync(png, TUI_SHOTS_PNG);
      if (twoRenders) writeFileSync(second, TUI_SHOTS_PNG);
      const task = makeTask({ id: 'T001', status: 'done', criteria: ['C1'] });
      const baseline = await captureChangedFilesBaseline(projectDir);
      const state = makeImplState([task], {
        changedFilesBaseline: serializeChangedFilesBaseline(baseline),
        plan: {
          summary: 'Render the dashboard.',
          decisions: [],
          criteria: [{ id: 'C1', text: 'The dashboard is readable', checkIds: ['K1'] }],
          checks: [{ id: 'K1', kind: 'render', value: 'dashboard' }],
          validation: null,
        },
      });
      const candidateId = await currentCandidateId(projectDir, baseline);
      writeEvidenceLedger(
        ref,
        withUpdatedTask(
          createEvidenceLedger({ sessionId, feature: state.feature, tasks: [task] }),
          task.id,
          (entry) => ({
            ...entry,
            checks: [
              {
                id: 'K1',
                command: 'render dashboard',
                exitCode: 0,
                artifacts: (twoRenders ? [png, second] : [png]).map((path) => ({
                  path,
                  sha256: sha256Hex(TUI_SHOTS_PNG),
                })),
                workspaceSnapshotId: candidateId,
                ts: '2026-10-06T03:00:00.000Z',
              },
            ],
          }),
        ),
      );
      const { bus, events } = makeBusRecorder();
      saveState(ref, { ...state, phase: 'final-review' });
      const submission = prepareDraftSubmission(
        {
          version: 1,
          parts: [
            { kind: 'text', text: 'Compare ' },
            { kind: 'image', attachment: queued },
            ...(several
              ? [{ kind: 'image' as const, attachment: { ...queued, id: 'target-2' } }]
              : []),
          ],
        },
        { supportsImages: true, projectDir },
      );
      if (!submission.ok) throw new Error('Expected the queued image to resolve');
      enqueueUserMessage({
        ...ref,
        state: loadState(ref) ?? state,
        bus,
        phase: 'final-review',
        message: submission.message,
        reviewNone: false,
      });

      bus.subscribe(createJsonlSink(ref));
      let stopCall: (() => void) | null = null;
      const retryDelay = Promise.withResolvers<number>();
      bus.subscribe((event) => {
        if (event.type === 'seat_retry') retryDelay.resolve(event.delayMs);
      });
      const prompts: string[] = [];
      const encodedPrompts: string[] = [];
      const images: TypedCallContext['images'][] = [];
      const path = realpathSync(png);
      const aliasPath = join(sessionDir(projectDir, sessionId), 'alias.png');
      if (alias) symlinkSync(path, aliasPath);
      const readPath = alias
        ? aliasPath
        : relativePath
          ? relative(realpathSync(projectDir), path)
          : path;
      const reviewer = makePlanner({
        typedCall: (ctx) => {
          images.push(ctx.images);
          return {
            seat: ctx.seat,
            typedOutput: 'fallback',
            canResume: false,
            invoke: async ({ prompt }) => {
              prompts.push(prompt);
              if (ctx.images?.some((image) => image.id === queued.id)) {
                encodedPrompts.push(
                  await encodeImagePaths({
                    invocation: {
                      executable: {
                        path: '/bin/false',
                        fingerprint: { dev: 0, ino: 0, size: 0, mtimeMs: 0 },
                      },
                      args: [],
                      baseArgs: [],
                      cwd: projectDir,
                      environment: {},
                      signal: undefined,
                      images: ctx.images,
                    },
                    prompt,
                  }),
                );
              }
              const earlier = attempt !== 'initial' && prompts.length === 1;
              if (earlier && attempt === 'reissued' && !switchSeat) {
                enqueueUserMessage({
                  ...ref,
                  state: loadState(ref) ?? state,
                  bus,
                  phase: 'final-review',
                  message: plainUserMessage('Check the dashboard again.'),
                  reviewNone: false,
                });
              }
              const verdict = passingReviewVerdict(prompt);
              const recorder = createRunnerCallRecorder({
                context: {
                  callId: `render-call-${prompts.length}`,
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
                  input: { path: readPath },
                  output: { error: { message: 'Permission denied' } },
                },
              });
              for (let index = 0; index < (precedingReads ?? 0); index += 1) {
                recorder.toolUseDone({
                  toolUse: { id: `other-${index}`, name: 'grep', input: {} },
                });
              }
              if (earlier ? !read : read) {
                const files = twoRenders ? [readPath, second] : [readPath];
                for (const [index, file] of files.entries()) {
                  recorder.toolUseDone({
                    toolUse: {
                      id: `read-${index}`,
                      name: 'read',
                      input: { path: file },
                      output: { success: { path: file } },
                    },
                  });
                }
              }
              recorder.text({
                channel: 'assistant',
                text: JSON.stringify(
                  earlier && attempt === 'repaired' ? { ...verdict, tasks: [] } : verdict,
                ),
              });
              if (earlier && attempt === 'retried') {
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                recorder.finishCompleted();
                throw error('runner-call-failed', 'Temporary connection reset', {
                  status: 'failed',
                  error: { code: 'ECONNRESET', message: 'read ECONNRESET' },
                });
              }
              if (earlier && attempt === 'interrupted') stopCall?.();
              return recorder.finishCompleted();
            },
          };
        },
      });
      const steer = {
        ...plainUserMessage('Use [image:steer] to compare the layout.'),
        images: [
          { ...queued, id: 'steer', path },
          ...(several ? [{ ...queued, id: 'steer-2', path: second }, queued] : []),
        ],
      };
      const runner = { kind: 'cli', tool: 'cursor' } as const;
      const options = {
        ...ref,
        modelCache: undefined,
        workspaceDir: projectDir,
        state: loadState(ref) ?? state,
        ...(taskReview && { scope: 'task' as const, afterTaskId: task.id }),
        config: makeNoValidationConfig(taskReview ? { planner: runner } : { reviewer: runner }),
        reviewer: taskReview
          ? withPlannerCallPublishing(reviewer, { bus, getPhase: () => 'implementing' })
          : withReviewerCallPublishing(reviewer, { bus, getPhase: () => 'final-review' }),
        ...(seeded && {
          continuation: createContinuationHolder({ step: { kind: 'review', cycle: 0 }, steer }),
        }),
        callbacks: makeCallbacks(
          attempt === 'interrupted' ? { onContinuationNeeded: async () => steer } : {},
        ).callbacks,
        ...(attempt === 'interrupted' && {
          sinks: {
            setAbortHandler: (handler: (() => void) | null) => {
              stopCall = handler;
            },
            setQueueHandler: () => {},
          },
        }),
        bus,
      };
      const running = runFinalReviewPhase(options);
      if (attempt === 'retried') {
        const delayMs = await Promise.race([retryDelay.promise, running]);
        expect(delayMs).toBe(2_000);
        if (typeof delayMs === 'number') await vi.advanceTimersByTimeAsync(delayMs);
        vi.useRealTimers();
      }
      const first = await running;
      const result = switchSeat
        ? await runFinalReviewPhase({
            ...options,
            state: first.state,
            config: makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'command-code' } }),
          })
        : first;
      if (switchSeat) expect(first.verdict?.outcome.kind).toBe('pass');
      expect(result.reviewStatus, JSON.stringify(result.failure)).toBe('written');
      expect(prompts).toHaveLength(attempt === 'initial' ? 1 : 2);
      expect(
        (await readRunEvents(ref)).events.flatMap((event) =>
          event.type === 'runner_call_tool_use' &&
          event.stage === 'done' &&
          event.toolUse.id === 'denied-read'
            ? [{ callId: event.callId, stage: event.stage, output: event.toolUse.output }]
            : [],
        ),
      ).toEqual(
        prompts.map((_, index) => ({
          callId: `render-call-${index + 1}`,
          stage: 'done',
          output: { error: { message: 'Permission denied' } },
        })),
      );
      for (const prompt of prompts) {
        expect(prompt).toContain('Open each selected render file');
        expect(prompt).not.toContain(NO_VISION_REVIEW);
      }
      expect(images.every((offered) => offered?.some((image) => image.path === path))).toBe(true);
      expect(result.state.review?.verdict.criteria).toEqual([
        expect.objectContaining({ id: 'C1', status: read ? 'pass' : 'unverified' }),
      ]);
      expect(result.state.review?.unseenRenderCriteria).toBeUndefined();
      expect(result.verdict?.outcome.kind).toBe(read ? 'pass' : 'fail');
      expect(encodedPrompts.length).toBeGreaterThan(0);
      for (const [index, encoded] of encodedPrompts.entries()) {
        const hasSteer = seeded || (attempt === 'interrupted' && index === 1);
        expect(encoded).toContain('Compare [image:target]');
        const renders = twoRenders ? 2 : 1;
        const steers = hasSteer ? (several ? 2 : 1) : 0;
        if (hasSteer) {
          expect(encoded).toContain(steer.text);
          expect(encoded).toContain(`[image:steer] = attached image ${renders + 1}`);
        }
        if (several) {
          expect(encoded).toContain('[image:steer-2] = attached image 4');
          expect(encoded).toContain('[image:target-2] = attached image 6');
        }
        expect(encoded.match(/^\[image:target\] = attached image \d+$/gm)).toEqual([
          `[image:target] = attached image ${renders + steers + 1}`,
        ]);
        expect(encoded).not.toContain(`[image:target] = ${queued.path}`);
      }
      if (attempt === 'reissued' && !switchSeat) {
        expect(prompts[0]).not.toContain('Check the dashboard again.');
        expect(prompts[1]).toContain('Check the dashboard again.');
        expect(events.filter((event) => event.type === 'queue_drained')).toHaveLength(2);
      }
    },
  );
});
