import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import type { ImplementerOptions } from '../../../src/engine/implementers/types.js';
import { REVIEW_FILE, sessionDir } from '../../../src/core/paths.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePricedModelCache } from '#testing/helpers/factories/model-cache.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';

import { TEST_WORKFLOW_SINKS } from '#testing/helpers/orchestrator-context.js';
import { seedValidationProject } from '#testing/helpers/validation-project.js';
import {
  passingReviewVerdict,
  planFromTasks,
  typedCallPlanAndReview,
} from '#testing/helpers/typed-planner.js';
import { ensureConfigGitignore } from '../../../src/core/config/load/document.js';

const dirs: string[] = [];

beforeEach(() => {
  resetAllStores();
});

afterEach(() => {
  while (dirs.length > 0) cleanupTempDir(dirs.pop() as string);
});

const REVIEW_TEXT = '# Final review\n\nThe planner reviewed the run diff.\n\n### Verdict\npass\n';

const PLANNER_PROVIDER = 'planner-endpoint';
const PLANNER_MODEL = 'claude-sonnet-5';
const IMPLEMENTED_MARKER = 'from-implementer';

// A custom endpoint has no runtime rate rows; it prices through the catalog on
// its model id, so the seat needs a model the priced catalog knows.
const modelCache = makePricedModelCache();

describe('run with no reviewer configured', () => {
  it('keeps the planner in the review seat, and its artifact, events and cost lines', async () => {
    const projectDir = createTempDir('orch-int-unconfigured-reviewer');
    dirs.push(projectDir);
    createTestGitRepo(projectDir);
    await ensureConfigGitignore(projectDir);
    seedValidationProject(projectDir, IMPLEMENTED_MARKER);
    const sessionId = 'sess-unconfigured-reviewer';
    const targetFile = 'src/loop.ts';
    const events: EngineEvent[] = [];

    let reviewCalls = 0;
    const planner = makePlanner({
      typedCall: typedCallPlanAndReview(
        () =>
          planFromTasks([
            makeTask({
              id: 'T001',
              action: 'create',
              suggestedFiles: [targetFile],
              title: 'Create validated module',
              description: 'Create a module that satisfies the project validation script.',
              implementationSteps: ['Create src/loop.ts with the marker export.'],
              tests: ['node validate.mjs passes'],
              scope: { inBounds: [targetFile], outOfBounds: ['unrelated files'] },
              evidence: ['validation passes before workflow_complete'],
              typeDefs: 'export const loop: string',
            }),
          ]),
        (prompt, _call, callbacks) => {
          reviewCalls += 1;
          callbacks.onOutput(REVIEW_TEXT);
          return passingReviewVerdict(prompt);
        },
      ),
    });

    const implementer = makeImplementer({
      capabilities: { writesFiles: 'direct' },
      implement: vi.fn().mockImplementation(async (opts: ImplementerOptions) => {
        mkdirSync(join(opts.projectDir, 'src'), { recursive: true });
        writeFileSync(
          join(opts.projectDir, targetFile),
          `export const loop = "${IMPLEMENTED_MARKER}";\n`,
        );
        return { success: true, output: 'created' };
      }),
    });

    const config = makeConfig({
      planner: {
        kind: 'api',
        provider: PLANNER_PROVIDER,
        model: PLANNER_MODEL,
        apiBase: 'https://api.planner.test/v1',
      },
      implementer: {
        kind: 'agent',
        command: 'node',
        model: 'cheap-direct-agent',
        contextLength: 4096,
      },
      validation: { endChecks: false, testCommand: 'node validate.mjs' },
      workflow: { approve: 'none' },
    });
    const prepared = makePreparedExecution({
      projectDir,
      sessionId,
      feature: 'review with no reviewer configured',
      config,
      // Two gates, no `{ role: 'reviewer' }` one: a run that built a reviewer
      // runner of its own would be refused admission here.
      gates: (preparationId) => [
        {
          kind: 'api',
          slot: { role: 'planner' },
          preparationId,
          provider: PLANNER_PROVIDER,
          endpointOrigin: 'https://api.planner.test',
        },
        {
          kind: 'agent',
          slot: { role: 'implementer', profile: 'default' },
          preparationId,
          command: { kind: 'validated-config', executable: executableReceipt() },
        },
      ],
    });

    const summary = await runWorkflow({
      prepared,
      callbacks: makeCallbacks().callbacks,
      sinks: TEST_WORKFLOW_SINKS,
      _planner: planner,
      _implementer: implementer,
      modelCache,
      _eventSink: (event) => {
        events.push(event);
        addEvent(event);
      },
    });

    expect(reviewCalls).toBe(1);
    expect(readFileSync(join(sessionDir(projectDir, sessionId), REVIEW_FILE), 'utf-8')).toContain(
      '### Verdict\n\npass',
    );

    // Seat resolution happens at init, so a new event there would show here too.
    const sequence = events.map((event) => {
      if (event.type !== 'queue_reader') return event.type;
      const { ts: _ts, ...decision } = event;
      return decision;
    });
    expect(sequence).toEqual([
      { type: 'queue_reader', phase: 'planning', seat: 'plan' },
      'workflow_started',
      'planner_status',
      'user_message',
      // The run captures the workspace the planner will read before its first call.
      'snapshot_created',
      'snapshot_created',
      'workflow_config',
      // The planning call starts and settles before the plan is compiled.
      'planner_status',
      'planner_status',
      'plan_compiled',
      {
        type: 'queue_reader',
        phase: 'implementing',
        seat: 'build',
        taskId: 'T001',
        timing: 'starts',
      },
      'tasks_planned',
      'task_started',
      {
        type: 'queue_reader',
        phase: 'implementing',
        seat: 'build',
        taskId: 'T001',
        timing: 'ends',
      },
      'task_attempt_started',
      // The BUILD call, the formatter and the check each publish the brief's kept count.
      'task_writes_recorded',
      {
        type: 'queue_reader',
        phase: 'validating-task',
        seat: 'build',
        taskId: 'T001',
        timing: 'checks',
      },
      'task_validating',
      'task_writes_recorded',
      // The brief's own check runs at its gate.
      'task_validating',
      'task_writes_recorded',
      'checks_run',
      { type: 'queue_reader', phase: 'implementing', seat: 'build', timing: 'ends' },
      'task_completed',
      'task_settled',
      'snapshot_created',
      { type: 'queue_reader', phase: 'final-review', seat: 'review' },
      'full_suite',
      'full_suite',
      'checks_run',
      'review_started',
      'review_step',
      'all_tasks_done',
      // End-of-run checks are off: one row says so, no reviewer check runs, and the first review
      // step is the verdict.
      'review_checks',
      'drift_report',

      'review_completed',
      { type: 'queue_reader', phase: 'complete' },
      'workflow_complete',
    ]);
    const reviews = events.filter(
      (event) => event.type === 'review_started' || event.type === 'review_completed',
    );
    expect(reviews).toHaveLength(2);
    for (const review of reviews) {
      expect(review).toMatchObject({
        scope: 'final',
        tool: PLANNER_PROVIDER,
        model: PLANNER_MODEL,
      });
      expect(review).not.toHaveProperty('afterTaskId');
    }
    expect(reviews[1]).toMatchObject({ verdict: 'pass', findings: { blocking: 0, minor: 0 } });
    expect(events.filter((event) => event.type === 'review_step')).toEqual([
      expect.objectContaining({ step: 'verdict' }),
    ]);
    const plannerStatuses = events.filter((event) => event.type === 'planner_status');
    expect(plannerStatuses.map((event) => [event.status, event.call, event.turn])).toEqual([
      ['running', undefined, undefined],
      ['running', 'plan', 'open'],
      ['done', 'plan', undefined],
    ]);
    const checks = events.filter((event) => event.type === 'full_suite');
    expect(checks.filter((event) => event.moment !== 'plan')).toEqual([]);
    expect(
      checks.map((event) => [event.moment, event.id, event.status, event.command, event.passed]),
    ).toEqual([
      ['plan', 'T001-K1', 'running', 'node validate.mjs', undefined],
      ['plan', 'T001-K1', 'done', 'node validate.mjs', true],
    ]);

    // A typed-answer call streams no seat text: the verdict is recorded in review.json and review.md.
    expect(events.filter((event) => event.type === 'planner_text')).toHaveLength(0);

    // Seat resolution happens at init, so a reviewer seat would surface here.
    const workflowConfig = events.find(
      (event): event is Extract<EngineEvent, { type: 'workflow_config' }> =>
        event.type === 'workflow_config',
    );
    expect(workflowConfig?.reviewerTool).toBeUndefined();
    expect(workflowConfig?.reviewerModel).toBeUndefined();

    expect(summary.reviewerTool).toBeUndefined();
    expect(summary.reviewerModel).toBeUndefined();
  }, 90_000);
});
