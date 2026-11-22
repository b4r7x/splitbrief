import { imageLegend } from '../../../core/attachments/references.js';
import { inputTooLargeRefusal } from '../../runners/input-limit.js';
import { createContinuationHolder } from '../continuation/holder.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { saveState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  makeWctx,
  TEST_METADATA,
} from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { cliDetectionsFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { writeConfig } from '../../../core/config/load/io.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { ensureSessionDir, writeSpecFile } from '../../../core/sessions/spec-files.js';
import {
  REVIEW_FILE,
  REVIEW_JSON_FILE,
  REVIEW_PACKET_JSON_FILE,
  reviewChangeFile,
  SPEC_FILE,
  sessionDir,
} from '../../../core/paths.js';
import { formatRecoveryHeadline } from '../../../core/recovery/headline.js';
import { recoveryFactNumber } from '../../../core/schemas/recovery/facts.js';
import { ReviewPacketSchema } from '../../../core/schemas/review/packet.js';
import type { Task } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { awaitsApply } from '../../../core/sessions/run/status.js';
import type { Planner } from '../../planners/types.js';
import { getChangedFilesSnapshot } from '../approval/file-snapshots/capture.js';
import { getChangedFilesSinceSnapshot } from '../approval/file-snapshots/changed-since.js';
import { captureTaskReviewChanges } from '../evidence/review-capture.js';
import { resolveRunUniverse } from '../evidence/review-packet/sections-io.js';
import { loadOrCreateLedger } from '../evidence/ledger.js';
import { writeEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import type { EngineEvent, EventBus } from '../../events/types.js';
import { runFinalReviewPhase } from './phase.js';
import type { FinalReviewResult } from './types.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { haltVerdictlessReview } from './loop/halts.js';
import { buildSummary } from '../summary/build.js';
import { createCliPlanner } from '../../planners/cli.js';
import type { CliPlannerConfig } from '../../../core/schemas/runner/planner.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import { prependPath, trustedShimGate, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';

isolateCliPathPerTest();

const CODEX_CAP = 1_048_576;
// Captured live from `codex exec` (gpt-6.1-sol) on 2026-10-05.
const CODEX_INPUT_TOO_LARGE =
  'Error: turn/start: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1106026}';
const CODEX_REVIEWER = makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'codex' } });
const CLAUDE_REVIEWER = makeNoValidationConfig({ reviewer: { kind: 'cli', tool: 'claude-code' } });
const API_REVIEWER = makeNoValidationConfig({
  reviewer: {
    kind: 'api',
    provider: 'custom-endpoint',
    service: 'custom-endpoint',
    offering: 'payg',
    model: 'test-reviewer',
    apiBase: 'https://unused.example/v1',
    apiKey: 'unused',
  },
});
// Claude Code names no figures when it refuses a prompt as too long.
const CLAUDE_PROMPT_TOO_LONG = 'Prompt is too long';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

// The run's git helpers pause on short real timers, so the fake clock also moves with real time.
function seatClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
}

function nextEvent(bus: EventBus, type: EngineEvent['type']): Promise<EngineEvent> {
  return new Promise((resolve) => {
    const stop = bus.subscribe((event) => {
      if (event.type !== type) return;
      stop();
      resolve(event);
    });
  });
}

function lines(prefix: string, count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `export const ${prefix}${i} = '${'x'.repeat(20)}';\n`,
  ).join('');
}

function project() {
  const projectDir = createTempDir('review-input-cap');
  dirs.push(projectDir);
  execFileSync('git', ['init', '--quiet'], { cwd: projectDir });
  mkdirSync(join(projectDir, 'src'));
  writeFileSync(join(projectDir, 'src/big.ts'), 'export const start = 0;\n');
  const ref = { projectDir, sessionId: 'input-cap' };
  ensureSessionDir(projectDir, ref.sessionId);
  writeSpecFile(ref, SPEC_FILE, 'Grow the module.', null);
  return ref;
}

async function completeTask(
  ref: { projectDir: string; sessionId: string },
  task: Task,
  writes: Record<string, string>,
) {
  const taskStartSnapshot = await getChangedFilesSnapshot(ref.projectDir);
  for (const [path, text] of Object.entries(writes))
    writeFileSync(join(ref.projectDir, path), text);
  await captureTaskReviewChanges({
    ref,
    workspaceDir: ref.projectDir,
    task,
    since: taskStartSnapshot,
    files: await getChangedFilesSinceSnapshot(ref.projectDir, taskStartSnapshot),
  });
  writeEvidenceLedger(ref, loadOrCreateLedger({ ref, state: makeImplState([task]) }));
}

function doneState(task: Task, overrides: Partial<WorkflowState> = {}): WorkflowState {
  return makeImplState([{ ...task, status: 'done' }], {
    changedFilesBaseline: { head: null, runStartChangedFiles: [], fingerprints: {} },
    ...overrides,
  });
}

function countingReviewer(): { reviewer: Planner; prompts: string[] } {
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
  return { reviewer, prompts };
}

/** A review seat that refuses every prompt as too large, as `message` says it. */
function refusingReviewer(message: string): {
  reviewer: Planner;
  invoke: ReturnType<typeof vi.fn>;
  sent: string[];
} {
  const sent: string[] = [];
  const invoke = vi.fn(async (call: { prompt: string }) => {
    sent.push(call.prompt);
    return makeRunnerCallResult({
      status: 'failed',
      text: '',
      error: { code: 'input-too-large', message },
    });
  });
  const reviewer = makePlanner({
    typedCall: (ctx) => ({
      seat: ctx.seat,
      typedOutput: 'strict-native',
      canResume: false,
      invoke,
    }),
  });
  return { reviewer, invoke, sent };
}

async function review(
  ref: { projectDir: string; sessionId: string },
  state: WorkflowState,
  reviewer: Planner,
  bus = makeBusRecorder().bus,
  config = CODEX_REVIEWER,
): Promise<FinalReviewResult> {
  return runFinalReviewPhase({
    modelCache: undefined,
    ...ref,
    workspaceDir: ref.projectDir,
    state,
    config,
    bus,
    callbacks: makeCallbacks().callbacks,
    reviewer,
    metadata: TEST_METADATA,
    summaryBase: {
      feature: 'feature',
      startTime: Date.now(),
      plannerTool: 'test',
      implementerTool: 'test',
    },
  });
}

async function halt(
  ref: { projectDir: string; sessionId: string },
  result: FinalReviewResult,
  config = CODEX_REVIEWER,
): Promise<WorkflowState> {
  const halted = await haltVerdictlessReview({
    wctx: makeWctx({ ...ref, config, bus: makeBusRecorder().bus }),
    state: result.state,
    setTrackedState: vi.fn(),
    review: result,
  });
  if (halted === undefined) throw new Error('the review did not halt');
  return halted;
}

describe('final review input cap', () => {
  it('hands a Claude Code reviewer a 200,000-character change as a file, not in the prompt', {
    timeout: 60_000,
  }, async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': lines('v', 5_000) });
    const { reviewer, prompts } = countingReviewer();

    const result = await review(
      ref,
      doneState(task),
      reviewer,
      makeBusRecorder().bus,
      CLAUDE_REVIEWER,
    );

    const changeFile = join(ref.projectDir, reviewChangeFile(ref.sessionId));
    const change = readFileSync(changeFile, 'utf8');
    expect({ status: result.reviewStatus, failure: result.failure }).toEqual({
      status: 'written',
      failure: undefined,
    });
    expect(change.length).toBeGreaterThan(200_000);
    expect(change).toContain('### src/big.ts — T001');
    expect(change).toContain('+export const v4999 = ');
    expect(prompts[0]).toContain(`The change under review is in \`${changeFile}\``);
    expect(prompts[0]).not.toContain('export const v4999 = ');
    const universe = await resolveRunUniverse({
      workspaceDir: ref.projectDir,
      baseline: { head: null },
      runBase: undefined,
    });
    expect(universe.changedFiles).toEqual(['src/big.ts']);
  });

  it.each(['codex', 'cursor', 'opencode', 'copilot', 'kilo-code', 'command-code'] as const)(
    'hands a %s reviewer the change as a file, not in the prompt',
    async (tool) => {
      const ref = project();
      const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
      await completeTask(ref, task, { 'src/big.ts': lines('v', 100) });
      const { reviewer, prompts } = countingReviewer();

      const result = await review(
        ref,
        doneState(task),
        reviewer,
        makeBusRecorder().bus,
        makeNoValidationConfig({ reviewer: cliReviewer(tool) }),
      );

      const changeFile = join(ref.projectDir, reviewChangeFile(ref.sessionId));
      expect(result.reviewStatus).toBe('written');
      expect(readFileSync(changeFile, 'utf8')).toContain('+export const v99 = ');
      expect(prompts[0]).toContain(`The change under review is in \`${changeFile}\``);
      expect(prompts[0]).not.toContain('+export const v99 = ');
    },
  );

  it('keeps the change in the prompt of an API reviewer and writes no change file', async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': lines('v', 100) });
    const { reviewer, prompts } = countingReviewer();

    const result = await review(
      ref,
      doneState(task),
      reviewer,
      makeBusRecorder().bus,
      API_REVIEWER,
    );

    expect(result.reviewStatus).toBe('written');
    expect(prompts[0]).toContain('+export const v99 = ');
    expect(existsSync(join(ref.projectDir, reviewChangeFile(ref.sessionId)))).toBe(false);
  });

  it("classifies the tool's own input_too_large refusal as review-input-too-large with its numbers", async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const { reviewer, invoke } = refusingReviewer(CODEX_INPUT_TOO_LARGE);
    const { bus, events } = makeBusRecorder();

    const result = await review(ref, doneState(task), reviewer, bus);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.failure).toMatchObject({
      kind: 'input-too-large',
      figures: { unit: 'characters', size: 1_106_026, limit: CODEX_CAP },
    });
    const issue = (await halt(ref, result)).pendingRecovery;
    expect(issue?.reason).toBe('review-input-too-large');
    expect(issue?.availableActions).not.toContain('retry-same-worker');
    expect(recoveryFactNumber(issue?.facts, 'maxChars')).toBe(CODEX_CAP);
    expect(recoveryFactNumber(issue?.facts, 'chars')).toBe(1_106_026);
    expect(issue?.details[1]).toBe(
      `The reviewer reads the change from ${reviewChangeFile(ref.sessionId)} in the run workspace, not from the prompt; the prompt holds the plan, the briefs and the evidence.`,
    );
    expect(issue?.facts?.changeFile).toBe(join(ref.projectDir, reviewChangeFile(ref.sessionId)));
    expect(issue?.details.join('\n')).not.toContain('Largest diffs');
    if (issue === undefined) throw new Error('no pending recovery');
    expect(formatRecoveryHeadline(issue)).toContain('Review input');
    const errorEvent = events.find(
      (event) => event.type === 'error' && event.code === 'review_input_too_large',
    );
    if (errorEvent?.type !== 'error') throw new Error('no final-review error event');
    expect(errorEvent.message).toBe(
      'Review input is 1,106,026 characters; OpenAI Codex CLI takes at most 1,048,576.',
    );
  });

  it('halts before calling a codex reviewer whose prompt is over its cap after the trim, and records the trim', async () => {
    const ref = project();
    writeSpecFile(ref, SPEC_FILE, 's'.repeat(CODEX_CAP + 10_000), null);
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    // Files outside the brief give the drift report findings long enough to trim.
    await completeTask(ref, task, {
      'src/big.ts': 'export const start = 1;\n',
      ...Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`src/extra-${i}.ts`, `export const e${i} = 1;\n`]),
      ),
    });
    const { reviewer, prompts } = countingReviewer();
    const { bus, events } = makeBusRecorder();

    const result = await review(ref, doneState(task), reviewer, bus);

    expect(prompts).toEqual([]);
    expect(result.failure).toMatchObject({
      kind: 'input-too-large',
      figures: { unit: 'characters', limit: CODEX_CAP },
      changeFile: reviewChangeFile(ref.sessionId),
      workspaceDir: ref.projectDir,
    });
    const packet = ReviewPacketSchema.parse(
      JSON.parse(
        readFileSync(
          join(sessionDir(ref.projectDir, ref.sessionId), REVIEW_PACKET_JSON_FILE),
          'utf8',
        ),
      ),
    );
    expect(packet.reviewInput).toMatchObject({
      limit: { max: CODEX_CAP, unit: 'characters' },
      dropped: [{ trim: 'task-evidence', items: ['Deterministic Drift Report'] }],
    });
    expect(packet.reviewInput?.size).toBeGreaterThan(CODEX_CAP);
    expect(
      events.some(
        (event) =>
          event.type === 'warning' &&
          event.message === 'Review input trimmed to fit OpenAI Codex CLI',
      ),
    ).toBe(true);
    const issue = (await halt(ref, result)).pendingRecovery;
    expect(issue?.reason).toBe('review-input-too-large');
    expect(issue?.details.join('\n')).not.toContain('Largest diffs');
  });

  it('shows one Review input trimmed warning while the trimmed review retries a dropped connection twice', async () => {
    const ref = project();
    writeSpecFile(ref, SPEC_FILE, 's'.repeat(CODEX_CAP + 10_000), null);
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    // Files outside the brief give the drift report findings long enough to trim.
    await completeTask(ref, task, {
      'src/big.ts': 'export const start = 1;\n',
      ...Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`src/extra-${i}.ts`, `export const e${i} = 1;\n`]),
      ),
    });
    const { reviewer: measuringReviewer } = countingReviewer();
    const packetPath = join(sessionDir(ref.projectDir, ref.sessionId), REVIEW_PACKET_JSON_FILE);

    const measure = await review(ref, doneState(task), measuringReviewer);

    expect(measure.failure).toMatchObject({ kind: 'input-too-large' });
    const firstPacket = ReviewPacketSchema.parse(JSON.parse(readFileSync(packetPath, 'utf8')));
    const measured = firstPacket.reviewInput?.size;
    if (measured === undefined) throw new Error('the review recorded no input size');
    // Shrink the spec so the prompt still trims, and the trim lands 200 under the cap.
    writeSpecFile(
      ref,
      SPEC_FILE,
      's'.repeat(CODEX_CAP + 10_000 - (measured - CODEX_CAP) - 200),
      null,
    );

    seatClock();
    let calls = 0;
    const invoke = vi.fn(async ({ prompt }: { prompt: string }) => {
      calls += 1;
      if (calls <= 2) {
        return makeRunnerCallResult({
          status: 'failed',
          text: '',
          error: { code: 'codex-turn-failed', message: 'stream error: connection reset by peer' },
        });
      }
      return makeRunnerCallResult({
        status: 'completed',
        text: JSON.stringify(passingReviewVerdict(prompt)),
      });
    });
    const reviewer = makePlanner({
      typedCall: (ctx) => ({
        seat: ctx.seat,
        typedOutput: 'strict-native',
        canResume: false,
        invoke,
      }),
    });
    const { bus, events } = makeBusRecorder();

    const retried = nextEvent(bus, 'seat_retry');
    const running = review(ref, doneState(task), reviewer, bus);
    expect(await Promise.race([retried, running])).toMatchObject({
      type: 'seat_retry',
      seat: 'review',
      attempt: 1,
      delayMs: 2_000,
    });
    const retriedAgain = nextEvent(bus, 'seat_retry');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await Promise.race([retriedAgain, running])).toMatchObject({
      type: 'seat_retry',
      attempt: 2,
      delayMs: 4_000,
    });
    await vi.advanceTimersByTimeAsync(4_000);
    const passed = await running;

    expect(passed.reviewStatus).toBe('written');
    expect(invoke).toHaveBeenCalledTimes(3);
    const trimmedWarnings = events.filter(
      (event) => event.type === 'warning' && event.message.startsWith('Review input trimmed'),
    );
    expect(trimmedWarnings).toHaveLength(1);
    const packet = ReviewPacketSchema.parse(JSON.parse(readFileSync(packetPath, 'utf8')));
    expect(packet.reviewInput?.dropped).toEqual([
      { trim: 'task-evidence', items: ['Deterministic Drift Report'] },
    ]);
  });

  it.each(['continuation', 'repair'] as const)(
    'fits the %s Codex REVIEW prompt with its schema and image legend',
    async (mode) => {
      const ref = project();
      const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
      await completeTask(ref, task, {
        'src/big.ts': 'export const start = 1;\n',
        ...Object.fromEntries(
          Array.from({ length: 20 }, (_, i) => [`src/extra-${i}.ts`, `export const e${i} = 1;\n`]),
        ),
      });
      const image = {
        id: 'target',
        kind: 'image' as const,
        path: join(ref.projectDir, 'target.png'),
        mimeType: 'image/png',
        sizeBytes: 5,
      };
      writeFileSync(image.path, 'image');
      const { bus } = makeBusRecorder();
      const state = enqueueUserMessage({
        ...ref,
        bus,
        state: doneState(task, { phase: 'final-review' }),
        message: { ...plainUserMessage('Compare [image:target].'), images: [image] },
        phase: 'final-review',
        reviewNone: false,
      }).state;
      const sent: string[] = [];
      const reviewer = (rejectFirst: boolean) =>
        makePlanner({
          typedCall: (ctx) => ({
            seat: ctx.seat,
            typedOutput: 'fallback',
            canResume: false,
            promptLimit: { unit: 'characters', max: CODEX_CAP },
            invoke: async ({ prompt }) => {
              const text = prompt + imageLegend(ctx.images ?? []);
              if (text.length > CODEX_CAP)
                throw inputTooLargeRefusal(text.length, { unit: 'characters', max: CODEX_CAP });
              sent.push(text);
              return makeRunnerCallResult({
                status: 'completed',
                text:
                  rejectFirst && sent.length === 1
                    ? 'Invalid verdict. ' + 'x'.repeat(500)
                    : JSON.stringify(passingReviewVerdict(prompt)),
              });
            },
          }),
        });

      const seedSpec = 'Check the greeting.';
      writeSpecFile(ref, SPEC_FILE, seedSpec, null);
      expect((await review(ref, state, reviewer(false), bus)).reviewStatus).toBe('written');
      const sample = sent.pop();
      if (sample === undefined) throw new Error('Expected a sample prompt');
      expect(sample).toContain(imageLegend([image]));
      writeSpecFile(ref, SPEC_FILE, seedSpec + 's'.repeat(CODEX_CAP - sample.length - 40), null);
      saveState(ref, state);
      const steer = plainUserMessage('Check this in the continuation. ' + 'x'.repeat(500));
      const result = await runFinalReviewPhase({
        ...ref,
        workspaceDir: ref.projectDir,
        state,
        config: CODEX_REVIEWER,
        bus,
        callbacks: makeCallbacks().callbacks,
        reviewer: reviewer(mode === 'repair'),
        modelCache: undefined,
        ...(mode === 'continuation' && {
          continuation: createContinuationHolder({ step: { kind: 'review', cycle: 0 }, steer }),
        }),
      });
      expect(result.reviewStatus).toBe('written');
      expect(sent).toHaveLength(mode === 'repair' ? 2 : 1);
      const final = sent.at(-1) ?? '';
      expect(final.length).toBeLessThanOrEqual(CODEX_CAP);
      expect(final).toContain('Omitted for size');
      expect(final).toContain(mode === 'repair' ? 'Invalid verdict.' : steer.text);
      expect(final.split(imageLegend([image]))).toHaveLength(2);
    },
  );

  it('halts the same way when a repair answer grows the prompt over the cap', async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(makeRunnerCallResult({ status: 'completed', text: 'not a verdict' }))
      .mockResolvedValueOnce(
        makeRunnerCallResult({
          status: 'failed',
          text: '',
          error: { code: 'input-too-large', message: CODEX_INPUT_TOO_LARGE },
        }),
      );
    const reviewer = makePlanner({
      typedCall: (ctx) => ({
        seat: ctx.seat,
        typedOutput: 'strict-native',
        canResume: false,
        invoke,
      }),
    });

    const result = await review(ref, doneState(task), reviewer);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(result.failure).toMatchObject({
      kind: 'input-too-large',
      figures: { size: 1_106_026 },
    });
    expect((await halt(ref, result)).pendingRecovery?.reason).toBe('review-input-too-large');
  });

  it('never reports an earlier task-cadence pass as the final verdict of a run whose final review did not run', async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const taskReview = {
      scope: 'task',
      cycle: 0,
      verdict: { tasks: [{ id: 'T001', plan: 'met', note: '' }], criteria: [], findings: [] },
      outcome: 'pass',
      verification: [],
      at: '2026-10-05T00:00:00.000Z',
    };
    writeSpecFile(ref, REVIEW_JSON_FILE, `${JSON.stringify(taskReview)}\n`, null);
    writeSpecFile(ref, REVIEW_FILE, '### Verdict\npass\n', null);
    const { reviewer } = refusingReviewer(CODEX_INPUT_TOO_LARGE);

    const result = await review(ref, doneState(task), reviewer);

    expect(result.failure?.kind).toBe('input-too-large');
    const packet = ReviewPacketSchema.parse(
      JSON.parse(
        readFileSync(
          join(sessionDir(ref.projectDir, ref.sessionId), REVIEW_PACKET_JSON_FILE),
          'utf8',
        ),
      ),
    );
    expect(packet.finalReview.verdict).toBeNull();
    const summary = buildSummary({
      feature: 'feature',
      startTime: Date.now(),
      plannerTool: 'test',
      implementerTool: 'test',
      projectDir: ref.projectDir,
      sessionId: ref.sessionId,
      state: result.state,
    });
    expect(summary.review).toBeUndefined();
  });

  it('skips the review with a note on a workspace run: ready to apply, never reviewed', async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const workspace = {
      kind: 'worktree' as const,
      path: ref.projectDir,
      base: { snapshotId: 'base', head: null },
    };
    const { reviewer } = refusingReviewer(CODEX_INPUT_TOO_LARGE);
    const result = await review(ref, doneState(task, { workspace }), reviewer);
    const halted = await halt(ref, result);
    const issue = halted.pendingRecovery;
    expect(issue?.availableActions).toEqual(expect.arrayContaining(['accept-as-is', 'end-run']));

    const skipped = await applyRecoveryAction({
      ...ref,
      state: halted,
      action: 'accept-as-is',
      comment: plainUserMessage('Reviewed the diff by hand.'),
      bus: makeBusRecorder().bus,
    });

    expect(skipped).toMatchObject({ ok: true, status: 'continued' });
    expect(skipped.state.pendingRecovery).toBeUndefined();
    expect(skipped.state.phase).toBe('complete');
    expect(skipped.state.reviewStatus).not.toBe('passed');
    expect(skipped.state.review).toBeUndefined();
    expect(skipped.state.acceptedAsIs?.findings).toEqual([
      'Review input is 1,106,026 characters; OpenAI Codex CLI takes at most 1,048,576.',
    ]);
    expect(skipped.state.acceptedAsIs?.note).toBe('Reviewed the diff by hand.');
    expect(awaitsApply(skipped.state)).toBe(true);
  });

  it('offers the other REVIEW tools when Codex refuses its input as too large', async () => {
    const ref = project();
    await rememberDetectedTools(
      ref.projectDir,
      cliDetectionsFor('ready', ['codex', 'claude-code', 'opencode']),
    );
    writeConfig(ref.projectDir, CODEX_REVIEWER);
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const { reviewer } = refusingReviewer(CODEX_INPUT_TOO_LARGE);

    const issue = (await halt(ref, await review(ref, doneState(task), reviewer))).pendingRecovery;

    expect(issue?.reason).toBe('review-input-too-large');
    expect(issue?.switchSeat).toEqual({
      seat: 'review',
      from: { tool: 'codex' },
      candidates: [
        { tool: 'claude-code', readiness: 'ready' },
        { tool: 'opencode', readiness: 'ready' },
      ],
    });
    expect(issue?.availableActions).toEqual(['switch-seat', 'accept-as-is', 'end-run']);
    expect(issue?.recommendedAction).toBe('switch-seat');
  });

  it("offers Codex when a reviewer's refusal names no limit: Codex reads the change from its file too", {
    timeout: 60_000,
  }, async () => {
    const ref = project();
    await rememberDetectedTools(
      ref.projectDir,
      cliDetectionsFor('ready', ['claude-code', 'codex', 'opencode']),
    );
    writeConfig(ref.projectDir, CLAUDE_REVIEWER);
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': lines('v', 40_000) });
    const { reviewer, invoke, sent } = refusingReviewer(CLAUDE_PROMPT_TOO_LONG);

    const result = await review(
      ref,
      doneState(task),
      reviewer,
      makeBusRecorder().bus,
      CLAUDE_REVIEWER,
    );

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(sent[0]?.length).toBeLessThan(CODEX_CAP);
    if (result.failure?.kind !== 'input-too-large') throw new Error('no input-too-large failure');
    expect(result.failure.promptSize.characters).toBeLessThan(CODEX_CAP);
    const issue = (await halt(ref, result, CLAUDE_REVIEWER)).pendingRecovery;
    expect(issue?.message).toContain('Claude Code CLI refused it as too large');
    expect(issue?.switchSeat).toEqual({
      seat: 'review',
      from: { tool: 'claude-code' },
      candidates: [
        { tool: 'opencode', readiness: 'ready' },
        { tool: 'codex', readiness: 'ready' },
      ],
    });
    expect(issue?.recommendedAction).toBe('switch-seat');
  });
});

const FIXTURES = join(import.meta.dirname, '../../../../testing/fixtures');

/**
 * A review seat that reads its prompt from stdin (a stream-json `user` line for Antigravity) and
 * answers with the passing verdict for the ids the prompt lists, as `tool` prints its result.
 */
function verdictScript(tool: 'cursor' | 'antigravity', received: string): string {
  const answer =
    tool === 'cursor'
      ? [
          `out({ type: 'system', subtype: 'init', session_id: 's1' });`,
          `out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: 's1' });`,
          `out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1' });`,
        ]
      : [
          `out({ event: 'init', conversation_id: 'c1', init: { cwd: process.cwd() } });`,
          `out({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: text } });`,
        ];
  return [
    `const fs = require('node:fs');`,
    `const input = fs.readFileSync(0, 'utf8');`,
    `fs.writeFileSync(${JSON.stringify(received)}, String(Buffer.byteLength(input)));`,
    `let prompt = input === '' ? process.argv.slice(2).join('\\n') : input;`,
    `try { const line = JSON.parse(input.trim().split('\\n')[0]); if (typeof line?.message?.content === 'string') prompt = line.message.content; } catch {}`,
    `const ids = (label) => { const m = new RegExp('^' + label + ' (.+)$', 'm').exec(prompt); const v = m?.[1]?.trim() ?? 'none'; return v === '' || v === 'none' ? [] : v.split(',').map((id) => id.trim()).filter((id) => id !== ''); };`,
    `const text = JSON.stringify({ tasks: ids('Task ids:').map((id) => ({ id, plan: 'met', note: '' })), criteria: ids('Criterion ids:').map((id) => ({ id, status: 'pass', evidence: '' })), findings: [], fixTasks: [], rejected: [], ask: null });`,
    `const out = (record) => process.stdout.write(JSON.stringify(record) + '\\n');`,
    ...answer,
  ].join('\n');
}

function cliReviewer(tool: CliToolId, extra: Record<string, unknown> = {}): CliPlannerConfig {
  return {
    kind: 'cli',
    tool,
    ...extra,
  } as CliPlannerConfig;
}

describe('a review seat that takes the prompt on stdin', () => {
  it.each([
    ['cursor', { model: 'claude-haiku-5-5-thinking-high' }],
    ['antigravity', {}],
  ] as const)(
    '%s reviews a run whose change is over 300 KB from the change file',
    {
      timeout: 60_000,
    },
    async (tool, extra) => {
      const ref = project();
      const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
      await completeTask(ref, task, { 'src/big.ts': lines('v', 9_000) });
      const shimDir = createTempDir('stdin-reviewer-shim');
      dirs.push(shimDir);
      const received = join(shimDir, 'received-bytes');
      writeFakeNodeCli(shimDir, CLI_TOOL_CATALOG[tool].command, verdictScript(tool, received));
      const restorePath = prependPath(shimDir);
      try {
        await rememberDetectedTools(
          ref.projectDir,
          cliDetectionsFor('ready', [tool, 'claude-code']),
        );
        const seat = cliReviewer(tool, extra);
        const config = makeNoValidationConfig({ reviewer: seat });
        writeConfig(ref.projectDir, config);
        const reviewer = createCliPlanner({
          config: { ...config, planner: seat },
          cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool })),
        });

        const result = await review(ref, doneState(task), reviewer, makeBusRecorder().bus, config);

        expect({ status: result.reviewStatus, failure: result.failure }).toEqual({
          status: 'written',
          failure: undefined,
        });
        const changeFile = join(ref.projectDir, reviewChangeFile(ref.sessionId));
        expect(readFileSync(changeFile, 'utf8').length).toBeGreaterThan(300_000);
        expect(Number(readFileSync(received, 'utf8'))).toBeLessThan(300_000);
      } finally {
        restorePath();
      }
    },
  );
});

describe('an OpenCode reviewer whose provider refuses the credential', () => {
  it('halts the review seat as signed out and takes the declared fallback', {
    timeout: 60_000,
  }, async () => {
    const ref = project();
    const task = makeTask({ id: 'T001', suggestedFiles: ['src/big.ts'], action: 'modify' });
    await completeTask(ref, task, { 'src/big.ts': 'export const start = 1;\n' });
    const shimDir = createTempDir('opencode-401-shim');
    dirs.push(shimDir);
    writeFileSync(
      join(shimDir, CLI_TOOL_CATALOG.opencode.command),
      [
        '#!/bin/bash',
        'cat >/dev/null',
        `cat ${JSON.stringify(join(FIXTURES, 'opencode/provider-auth-401.ndjson'))}`,
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const restorePath = prependPath(shimDir);
    try {
      await rememberDetectedTools(
        ref.projectDir,
        cliDetectionsFor('ready', ['opencode', 'claude-code']),
      );
      const seat = cliReviewer('opencode', { fallback: { tool: 'claude-code' } });
      const config = makeNoValidationConfig({ reviewer: seat });
      writeConfig(ref.projectDir, config);
      const reviewer = createCliPlanner({
        config: { ...config, planner: seat },
        cliSeat: admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'opencode' })),
      });

      const result = await review(ref, doneState(task), reviewer, makeBusRecorder().bus, config);
      const issue = (await halt(ref, result, config)).pendingRecovery;

      expect({
        seat: issue?.seat,
        reason: issue?.reason,
        auto: issue?.switchSeat?.auto?.candidate,
      }).toEqual({
        seat: 'review',
        reason: 'runner-unauthenticated',
        auto: { tool: 'claude-code' },
      });
      expect(issue?.switchSeat?.candidates).toContainEqual({
        tool: 'claude-code',
        readiness: 'ready',
      });
      expect(issue?.details.join('\n')).toContain('Invalid credential');
    } finally {
      restorePath();
    }
  });
});
