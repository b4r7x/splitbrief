import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewPacketJsonPath } from '../../../src/core/paths.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeReviewPacket } from '#testing/helpers/factories/review-packet.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { runPublishSmoke, PUBLISH_ARTIFACT_ID } from './publish-smoke.js';

const mocks = vi.hoisted(() => ({
  detect: vi.fn<typeof import('../../../src/engine/detection/detect.js').detectAvailableCliTools>(),
  prepare:
    vi.fn<
      typeof import('../../../src/engine/runners/prepare-execution/prepare.js').prepareExecution
    >(),
  workflow: vi.fn<typeof import('../../../src/engine/orchestrator/run/workflow.js').runWorkflow>(),
  apply: vi.fn<typeof import('../../../src/engine/orchestrator/apply/run.js').runApply>(),
  evaluate: vi.fn<typeof import('./artifact-assertions.js').evaluateTsArtifact>(),
}));

vi.mock('../../../src/engine/detection/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/engine/detection/detect.js')>()),
  detectAvailableCliTools: mocks.detect,
}));
vi.mock('../../../src/engine/runners/prepare-execution/prepare.js', () => ({
  prepareExecution: mocks.prepare,
}));
vi.mock('../../../src/engine/orchestrator/run/workflow.js', () => ({
  runWorkflow: mocks.workflow,
}));
vi.mock('../../../src/engine/orchestrator/apply/run.js', () => ({ runApply: mocks.apply }));
vi.mock('./artifact-assertions.js', () => ({ evaluateTsArtifact: mocks.evaluate }));

const originalCwd = process.cwd();
let root: string;
const order: string[] = [];
beforeEach(() => {
  root = createTempDir('live-row-caller');
  process.chdir(root);
  vi.stubEnv('SPLITBRIEF_REAL_CLI_E2E', '1');
  mocks.detect.mockResolvedValue([cliDetectionFor('ready', 'claude-code')]);
  mocks.prepare.mockImplementation(async (input) => {
    if (!('projectDir' in input)) throw new Error('expected a new workflow preparation');
    return {
      kind: 'prepared',
      execution: makePreparedExecution({
        projectDir: input.projectDir,
        sessionId: 'caller-session',
        feature: input.feature,
        config: input.effectiveConfig,
      }),
    };
  });
});

afterEach(() => {
  process.chdir(originalCwd);
  cleanupTempDir(root);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  order.length = 0;
});

describe('publish smoke', () => {
  it('waits for an aborted workflow to settle before starting the next row', async () => {
    vi.useFakeTimers();
    let probes = 0;
    mocks.detect.mockImplementation(async () => {
      order.push(`probe ${++probes}`);
      return [cliDetectionFor('ready', 'claude-code')];
    });
    mocks.workflow.mockImplementationOnce(async ({ signal }) => {
      if (signal === undefined) throw new Error('workflow has no row signal');
      order.push('first workflow');
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            order.push('first aborted');
            setTimeout(resolve, 1_000);
          },
          { once: true },
        );
      });
      order.push('first settled');
      return makeSummary();
    });
    mocks.workflow.mockImplementationOnce(async () => {
      order.push('second workflow');
      throw new Error('second workflow finished');
    });
    const first = runPublishSmoke(30_000);
    let firstSettled = false;
    const firstRejected = expect(
      first.finally(() => {
        firstSettled = true;
      }),
    ).rejects.toThrow('Live row timed out after 20000ms.');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(order).toEqual(['probe 1', 'first workflow', 'first aborted']);
    expect(firstSettled).toBe(false);
    const second = runPublishSmoke(30_000);
    const secondRejected = expect(second).rejects.toThrow('second workflow finished');
    await vi.advanceTimersByTimeAsync(999);
    expect(order).toEqual(['probe 1', 'first workflow', 'first aborted']);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([firstRejected, secondRejected]);
    expect(order).toEqual([
      'probe 1',
      'first workflow',
      'first aborted',
      'first settled',
      'probe 2',
      'second workflow',
    ]);
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.evaluate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails the publish smoke when Claude Code is unavailable', async () => {
    mocks.detect.mockResolvedValue([cliDetectionFor('unavailable', 'claude-code')]);
    await expect(runPublishSmoke(30_000)).rejects.toThrow('claude-code is not ready (unavailable)');
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('applies the workflow artifact before evaluating it', async () => {
    const artifact = { path: 'src/live-easy.ts', accessor: 'mod.liveEasy', expected: 'live-easy' };
    const content = 'export const liveEasy = "live-easy";\n';
    mocks.workflow.mockImplementation(async ({ prepared }) => {
      order.push('workflow');
      expect(prepared.config).toMatchObject({
        planner: { tool: 'claude-code', model: 'opus' },
        implementer: { tool: 'claude-code', model: 'sonnet' },
        reviewer: { tool: 'claude-code', model: 'opus' },
      });
      const ref = prepared.session.ref;
      expect(existsSync(join(ref.projectDir, artifact.path))).toBe(false);
      saveState(
        ref,
        makeWorkflowState({
          ...RUN_CREW,
          phase: 'complete',
          reviewStatus: 'passed',
          tasks: [makeTask({ status: 'done', suggestedFiles: [artifact.path] })],

          workspace: {
            kind: 'staged-copy',
            path: join(ref.projectDir, 'workspace'),
            base: { snapshotId: 'baseline', head: null },
          },
        }),
      );
      writeFileSync(
        reviewPacketJsonPath(ref),
        JSON.stringify(makeReviewPacket({ sessionId: ref.sessionId })),
      );
      return makeSummary();
    });
    mocks.apply.mockImplementation(async ({ wctx, state }) => {
      order.push('apply');
      const path = join(wctx.projectDir, artifact.path);
      expect(existsSync(path)).toBe(false);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return {
        outcome: 'applied',
        files: [artifact.path],
        state: { ...state, closed: { as: 'applied', at: new Date().toISOString() } },
      };
    });
    mocks.evaluate.mockImplementation((path, accessor) => {
      order.push('evaluation');
      expect(accessor).toBe(artifact.accessor);
      expect(readFileSync(path, 'utf-8')).toBe(content);
      return artifact.expected;
    });

    await expect(runPublishSmoke(30_000)).resolves.toBeUndefined();
    expect(order).toEqual(['workflow', 'apply', 'evaluation']);
    const saved = readFileSync(
      join(root, '.test-artifacts/live', PUBLISH_ARTIFACT_ID, 'summary.json'),
      'utf-8',
    );
    expect(JSON.parse(saved).status).toBe('complete');
  });
});
