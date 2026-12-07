import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { blockerLines } from './blockers.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { runApply } from '../../../src/engine/orchestrator/apply/run.js';
import { createRecoveryBus } from '../../../src/engine/orchestrator/recovery/bus.js';
import { finalizeRunAtRest } from '../../../src/engine/orchestrator/session-lifecycle/finalize.js';
import { formatRecoveryHeadline } from '../../../src/core/recovery/headline.js';
import { resolveReviewCadence } from '../../../src/core/config/runtime/resolve.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { loadState } from '../../../src/core/state/persistence.js';
import type { WorkflowState } from '../../../src/core/schemas/workflow/state.js';
import type { SessionRef } from '../../../src/core/types/session-ref.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import type { WorkflowSinks } from '../../../src/engine/orchestrator/types.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { releasePreparedSession } from '../../../src/core/sessions/prepared-rollback.js';
import {
  sessionDir,
  DRIFT_REPORT_FILE,
  EVIDENCE_FILE,
  PLAN_JSON_FILE,
  REVIEW_FILE,
  RUN_PATCH_FILE,
  SESSION_LOG_FILE,
  STATE_FILE,
  SUMMARY_FILE,
  TASKS_FILE,
} from '../../../src/core/paths.js';
import { CLI_TOOL_IDS } from '../../../src/core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../src/core/runners/cli-tool/types.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { includes } from '../../../src/utils/type-guards.js';
import type { Summary } from '../../../src/core/schemas/summary.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { makeCallbacks } from '#testing/helpers/orchestrator-factories.js';
import { TEST_WORKFLOW_SINKS } from '#testing/helpers/orchestrator-context.js';

async function liveToolBlocker(tool: string, signal: AbortSignal): Promise<string | null> {
  if (!includes(CLI_TOOL_IDS, tool)) return `${tool} is not in the CLI tool catalog`;
  const [detection] = await detectAvailableCliTools({
    tools: [tool],
    projectDir: process.cwd(),
    signal,
  });
  signal.throwIfAborted();
  if (detection === undefined) return `${tool} produced no detection record`;
  if (detectionPresentation(detection).diagnostic.state !== 'ready') {
    return `${tool} is not ready (${detectionPresentation(detection).diagnostic.state})`;
  }
  return null;
}

export type LiveRowGate = Readonly<{ kind: 'run' }> | Readonly<{ kind: 'skip'; reason: string }>;

export async function requireLiveTools(
  tools: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  for (const tool of new Set(tools)) {
    const blocker = await liveToolBlocker(tool, signal);
    if (blocker !== null) throw new Error(blocker);
  }
}

let liveRowSettled: Promise<void> = Promise.resolve();

export async function runLiveRowWithDeadline<T>(opts: {
  timeoutMs: number;
  run: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const controller = new AbortController();
  const deadlineMs = opts.timeoutMs - 10_000;
  const timer = setTimeout(() => {
    controller.abort(new Error(`Live row timed out after ${deadlineMs}ms.`));
  }, deadlineMs);
  const row = liveRowSettled.then(async () => {
    controller.signal.throwIfAborted();
    const result = await opts.run(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  });
  liveRowSettled = row.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await row;
  } finally {
    clearTimeout(timer);
  }
}

export function liveRunFailureReason(opts: {
  state: WorkflowState | null;
  events: readonly EngineEvent[];
}): string | null {
  const issue = opts.state?.pendingRecovery;
  if (issue !== undefined) {
    return [
      formatRecoveryHeadline(issue),
      `${issue.reason}: ${issue.message}`,
      ...issue.details,
    ].join('\n');
  }
  if (opts.state?.lastFailure !== undefined) return opts.state.lastFailure.message;
  return opts.events.findLast((event) => event.type === 'error')?.message ?? null;
}

export async function liveSessionFailureReason(ref: SessionRef): Promise<string | null> {
  const { events } = await readRunEvents(ref);
  return liveRunFailureReason({ state: loadState(ref), events });
}

export async function applyLiveRun(opts: SessionRef & { reviewNone: boolean }): Promise<Summary> {
  const { projectDir, sessionId, reviewNone } = opts;
  const ref = { projectDir, sessionId };
  const state = loadState(ref);
  if (state === null) {
    throw new Error((await liveSessionFailureReason(ref)) ?? 'Live run has no saved state.');
  }
  const status = deriveRunStatus({ state, liveness: 'not-alive', reviewNone });
  if (status.kind !== 'ready-to-apply') {
    throw new Error(
      (await liveSessionFailureReason(ref)) ??
        `Live run must be ready-to-apply before Apply; status is ${status.kind}.`,
    );
  }
  const bus = createRecoveryBus(ref);
  const result = await runApply({ wctx: { ...ref, bus }, state, reviewNone });
  if (result.outcome !== 'applied') {
    throw new Error(
      `Live Apply must finish applied; outcome is ${result.outcome}.\n` +
        ((await liveSessionFailureReason(ref)) ?? ''),
    );
  }
  return finalizeRunAtRest({ ref, state: result.state });
}

export async function executeLiveWorkflow(opts: {
  projectDir: string;
  feature: string;
  effectiveConfig: Config;
  signal: AbortSignal;
  onSession?: (sessionId: string) => void;
  /** The run's queue and abort handlers go here; a caller that submits a message mid-run passes its own. */
  sinks?: WorkflowSinks;
  runWorkflow?: typeof runWorkflow;
}): Promise<{ summary: Summary; sessionId: string }> {
  const preparation = await prepareExecution({
    projectDir: opts.projectDir,
    feature: opts.feature,
    effectiveConfig: opts.effectiveConfig,
    configWarnings: [],
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      unverifiedAuth: 'allowed',
      allowRepoRunners: false,
      allowHooks: false,
    },
    signal: opts.signal,
  });
  if (preparation.kind === 'failed') throw preparation.error;
  if (preparation.kind === 'blocked') {
    throw new Error(
      `Live CLI preparation was blocked:\n${blockerLines(preparation.report).join('\n')}`,
    );
  }
  if (preparation.kind !== 'prepared') {
    throw new Error(`Live CLI preparation ended with '${preparation.kind}'.`);
  }
  if (preparation.execution.session.kind === 'new') {
    releasePreparedSession({
      ref: preparation.execution.session.ref,
      ownership: preparation.execution.session.ownership,
    });
  }
  const sessionId = preparation.execution.session.ref.sessionId;
  opts.onSession?.(sessionId);
  await (opts.runWorkflow ?? runWorkflow)({
    prepared: preparation.execution,
    signal: opts.signal,
    callbacks: makeCallbacks().callbacks,
    sinks: opts.sinks ?? TEST_WORKFLOW_SINKS,
  });
  opts.signal.throwIfAborted();
  const summary = await applyLiveRun({
    projectDir: opts.projectDir,
    sessionId,
    reviewNone: resolveReviewCadence(opts.effectiveConfig) === 'none',
  });
  return { summary, sessionId };
}

export async function runLiveToolRow(opts: {
  tool: string;
  timeoutMs: number;
  run: (signal: AbortSignal) => Promise<void>;
}): Promise<LiveRowGate> {
  if (process.env.SPLITBRIEF_REAL_CLI_E2E !== '1') {
    throw new Error('Live scenario invoked without SPLITBRIEF_REAL_CLI_E2E=1.');
  }
  return runLiveRowWithDeadline({
    timeoutMs: opts.timeoutMs,
    run: async (signal) => {
      const blocker = await liveToolBlocker(opts.tool, signal);
      if (blocker !== null) return { kind: 'skip', reason: blocker };
      await opts.run(signal);
      return { kind: 'run' };
    },
  });
}

export type LiveSeat = Readonly<{ tool: string; model: string | undefined }>;

export type LiveCrew = Readonly<{ plan: LiveSeat; build: LiveSeat; review: LiveSeat }>;

export function copyLiveArtifacts(opts: {
  projectDir: string;
  sessionId: string;
  rowId: string;
  root?: string;
}): string {
  const target = join(opts.root ?? '.test-artifacts/live', opts.rowId);
  mkdirSync(target, { recursive: true });
  const dir = sessionDir(opts.projectDir, opts.sessionId);
  for (const file of [
    SUMMARY_FILE,
    SESSION_LOG_FILE,
    TASKS_FILE,
    EVIDENCE_FILE,
    DRIFT_REPORT_FILE,
    REVIEW_FILE,
    STATE_FILE,
    PLAN_JSON_FILE,
    RUN_PATCH_FILE,
  ]) {
    const source = join(dir, file);
    if (existsSync(source)) copyFileSync(source, join(target, file));
  }
  return target;
}

export function catalogTool(tool: string): CliToolId {
  if (!includes(CLI_TOOL_IDS, tool)) {
    throw new Error(`${tool} is not in the CLI tool catalog.`);
  }
  return tool;
}
