import { plainUserMessage } from '../../../core/types/user-input.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConsultAnswer } from '../../../core/schemas/consult.js';
import type { Plan, TaskSpec } from '../../../core/schemas/plan.js';
import type { Task } from '../../../core/schemas/task.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { ChangedFilesSnapshot } from '../../../core/schemas/workflow/changed-files.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { briefCorrections } from '../../../core/state/lineage.js';
import { loadState, saveState } from '../../../core/state/persistence.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { sessionDir, SESSION_LOG_FILE } from '../../../core/paths.js';
import { createJsonlSink } from '../../events/sinks/jsonl.js';
import type { EngineEvent } from '../../events/types.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import {
  disposeWctxIsolations,
  makeBusRecorder,
  makeCallbacks,
  makeImplementer,
  makePlanner,
  makeWctx,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { cannotConsult, consultCallAnswering } from '#testing/helpers/typed-planner.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/validation-fixtures.js';
import { getChangedFilesSnapshot } from '../approval/file-snapshots/capture.js';
import type { RetryOptions } from '../../implementers/types.js';
import { handleRetryAndEscalation } from '../escalation/handle.js';
import { captureWorkspaceSnapshot } from '../isolation/entry-snapshot.js';
import { createValidator } from '../validation/run.js';
import { refreshAndPersistCode } from '../task/refresh-code.js';
import type { OrchestratorCallbacks } from '../types.js';
import { applyConsultAnswer } from './apply.js';
import type { ConsultApplyContext } from './types.js';
import {
  attachedMessage,
  expectCompactMessage,
  expectResumedMessage,
} from '#testing/helpers/user-message.js';

const dirs: string[] = [];
afterEach(async () => {
  await disposeWctxIsolations();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const BASE_GREET = 'export const greet = "base";\n';
const ATTEMPT_GREET = 'export const greet = "attempt";\n';
const CONTEXT = 'export const context = true;\n';
const GUARD_DEFAULT = 'Keep the original criteria and checks. Fix the implementation.';
const GUARD_ALTERNATIVE = 'Keep the original brief. Identify the exact blocker before editing.';
const EXISTING_INSTRUCTION = 'Keep the named export.';
const RETRY_FAILURE = 'The greeting still fails its check.';

function setupRepo(dirsToClean: string[]): { projectDir: string; sessionId: string } {
  const projectDir = createTempDir('consult-apply');
  dirsToClean.push(projectDir);
  createTestGitRepo(projectDir, { 'src/greet.ts': BASE_GREET, 'src/context.ts': CONTEXT });
  const sessionId = 'sess-consult-apply';
  ensureSessionDir(projectDir, sessionId);
  return { projectDir, sessionId };
}

const EMPTY_SNAPSHOT: ChangedFilesSnapshot = { head: '', files: [], dirtyFileContents: {} };

function contextFor(
  projectDir: string,
  sessionId: string,
  task: Task,
  plan?: Plan,
  callbacks?: Partial<OrchestratorCallbacks>,
): { ctx: ConsultApplyContext; states: WorkflowState[]; events: EngineEvent[] } {
  const state: WorkflowState = {
    ...transition(createInitialState('Fix the greeting'), { type: 'START' }),
    phase: 'escalating',
    tasks: [task],
    currentTaskIndex: 0,
    attempt: 1,
    ...(plan !== undefined && { plan }),
  };
  saveState({ projectDir, sessionId }, state);
  const { bus, events } = makeBusRecorder();
  const states: WorkflowState[] = [];
  return {
    ctx: {
      projectDir,
      workspaceDir: projectDir,
      sessionId,
      taskStartSnapshot: EMPTY_SNAPSHOT,
      bus,
      config: makeConfig({}),
      validator: createValidator(),
      callbacks: makeCallbacks(callbacks).callbacks,
      sinks: TEST_SINKS,
      state,
      onStateChange: (next) => states.push(next),
    },
    states,
    events,
  };
}

function guidance(instructions: string, context: string | null): ConsultAnswer {
  return { answer: { diagnosis: 'The task failed', action: 'guidance', instructions, context } };
}

function rewrite(spec: TaskSpec): ConsultAnswer {
  return { answer: { diagnosis: 'The brief was wrong', action: 'rewrite-task', task: spec } };
}

function split(specs: TaskSpec[]): ConsultAnswer {
  return { answer: { diagnosis: 'The brief was too big', action: 'split-task', tasks: specs } };
}

describe('applyConsultAnswer', () => {
  it('delivers an attached file from a structured consult reply and records compact text once', async () => {
    const projectDir = createTempDir('consult-attached-file');
    dirs.push(projectDir);
    const ref = { projectDir, sessionId: 'consult-attached-file' };
    ensureSessionDir(projectDir, ref.sessionId);
    const message = attachedMessage(projectDir);
    const qa = [{ question: 'Which store?', answer: message.displayText }];
    const task = makeTask({ id: 'T003' });
    const { ctx, events } = contextFor(projectDir, ref.sessionId, task, undefined, {
      onPlannerReply: async () => ({ message, qa }),
    });
    ctx.bus.subscribe(createJsonlSink(ref));
    const result = await applyConsultAnswer(
      ctx,
      task,
      {
        answer: {
          action: 'ask-user',
          diagnosis: 'Need context',
          question: 'Which store?',
          whyOnlyUserCanAnswer: 'Only the user has the file',
          choices: null,
          default: null,
        },
      },
      EMPTY_SNAPSHOT,
    );
    expect(result).toMatchObject({
      action: 'guidance',
      instructions: expect.stringContaining('PELICAN-42'),
    });
    expect(events.find((event) => event.type === 'user_message')).toMatchObject({ qa });
    await expectCompactMessage(ref, events, message);
    await expectResumedMessage(ref, message);
  });

  it('returns the guidance for the next attempt without touching the run', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1'],
      status: 'failed',
    });
    const { ctx, states, events } = contextFor(projectDir, sessionId, task);
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      guidance('Use the named export.', 'src/context.ts'),
      attempt,
    );

    expect(result).toEqual({
      action: 'guidance',
      instructions: 'Use the named export.',
      context: 'src/context.ts',
    });
    expect(states).toHaveLength(0);
    expect(events.filter((event) => event.type === 'task_replaced')).toHaveLength(0);
  });

  it("hands the planner's own ask-user answer back as guidance", async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({ id: 'T003', suggestedFiles: ['src/greet.ts'], criteria: ['C1'] });
    const { ctx } = contextFor(projectDir, sessionId, task);
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      {
        answer: {
          diagnosis: 'Only the user knows',
          action: 'ask-user',
          question: 'Which store?',
          whyOnlyUserCanAnswer: 'It changes the deployment',
          choices: ['redis', 'memory'],
          default: 'memory',
        },
      },
      attempt,
    );

    expect(result).toEqual({
      action: 'guidance',
      instructions: 'memory',
      context: null,
    });
  });

  it('after Decide for me, an ask-user consult with no default asks no one and the next attempt decides', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({ id: 'T003', suggestedFiles: ['src/greet.ts'], criteria: ['C1'] });
    const onPlannerReply = vi.fn(async () => plainUserMessage('redis'));
    const base = contextFor(projectDir, sessionId, task, undefined, { onPlannerReply }).ctx;
    const ctx = { ...base, state: { ...base.state, decideForMe: true as const } };
    saveState({ projectDir, sessionId }, ctx.state);
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      {
        answer: {
          diagnosis: 'Only the user knows',
          action: 'ask-user',
          question: 'Which store?',
          whyOnlyUserCanAnswer: 'It changes the deployment',
          choices: null,
          default: null,
        },
      },
      attempt,
    );

    expect(onPlannerReply).not.toHaveBeenCalled();
    expect(result).toEqual({
      action: 'guidance',
      instructions: 'Decide this yourself.',
      context: null,
    });
  });

  it("an ask-user consult with an empty reply publishes one user_message whose qa answer is the question's default", async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({ id: 'T003', suggestedFiles: ['src/greet.ts'], criteria: ['C1'] });
    const { ctx, events } = contextFor(projectDir, sessionId, task, undefined, {
      onPlannerReply: async () => plainUserMessage(''),
    });
    ctx.bus.subscribe(createJsonlSink({ projectDir, sessionId }));
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      {
        answer: {
          diagnosis: 'Only the user knows',
          action: 'ask-user',
          question: 'Which store?',
          whyOnlyUserCanAnswer: 'It changes the deployment',
          choices: ['redis', 'memory'],
          default: 'memory',
        },
      },
      attempt,
    );

    expect(result).toEqual({
      action: 'guidance',
      instructions: 'memory',
      context: null,
    });
    const userMessages = events.filter((event) => event.type === 'user_message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      type: 'user_message',
      phase: 'escalating',
      text: 'memory',
      qa: [{ question: 'Which store?', answer: 'memory' }],
    });
    const log = readFileSync(join(sessionDir(projectDir, sessionId), SESSION_LOG_FILE), 'utf-8');
    const entries = log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      kind: 'event',
      type: 'planner_questions_asked',
      phase: 'escalating',
      data: { questions: [{ type: 'choice', options: ['redis', 'memory'], default: 'memory' }] },
    });
    expect(entries[1]).toMatchObject({
      kind: 'message',
      role: 'user',
      phase: 'escalating',
      text: 'memory',
    });
    expect(entries[2]).toMatchObject({
      type: 'user_message',
      phase: 'escalating',
      data: { text: 'memory', qa: [{ question: 'Which store?', answer: 'memory' }] },
    });
  });

  it.each(['memory', 'redis'])(
    'preserves the complete %s message from the production structured reply',
    async (answer) => {
      const { projectDir, sessionId } = setupRepo(dirs);
      const task = makeTask({ id: 'T003', suggestedFiles: ['src/greet.ts'], criteria: ['C1'] });
      const { ctx, events } = contextFor(projectDir, sessionId, task, undefined, {
        onPlannerReply: async () => ({
          message: plainUserMessage(`1. Which store?\n${answer}`),
          qa: [{ question: 'Which store?', answer }],
        }),
      });
      const result = await applyConsultAnswer(
        ctx,
        task,
        {
          answer: {
            diagnosis: 'Only the user knows',
            action: 'ask-user',
            question: 'Which store?',
            whyOnlyUserCanAnswer: 'It changes the deployment',
            choices: ['redis', 'memory'],
            default: 'memory',
          },
        },
        EMPTY_SNAPSHOT,
      );
      expect(result).toEqual({
        action: 'guidance',
        instructions: `1. Which store?\n${answer}`,
        context: null,
      });
      expect(events.filter((event) => event.type === 'user_message')).toEqual([
        expect.objectContaining({
          text: `1. Which store?\n${answer}`,
          qa: [{ question: 'Which store?', answer }],
        }),
      ]);
    },
  );

  it('an ask-user consult with a typed reply publishes one user_message with that text', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({ id: 'T003', suggestedFiles: ['src/greet.ts'], criteria: ['C1'] });
    const { ctx, events } = contextFor(projectDir, sessionId, task, undefined, {
      onPlannerReply: async () => plainUserMessage('redis'),
    });
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      {
        answer: {
          diagnosis: 'Only the user knows',
          action: 'ask-user',
          question: 'Which store?',
          whyOnlyUserCanAnswer: 'It changes the deployment',
          choices: ['redis', 'memory'],
          default: 'memory',
        },
      },
      attempt,
    );

    expect(result).toEqual({
      action: 'guidance',
      instructions: 'redis',
      context: null,
    });
    const userMessages = events.filter((event) => event.type === 'user_message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      type: 'user_message',
      phase: 'escalating',
      text: 'redis',
      qa: [{ question: 'Which store?', answer: 'redis' }],
    });
  });

  it('uses the guard default when a fix-task rewrite changes criteria', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1', 'C2'],
      status: 'failed',
      fix: { cycle: 1, findings: [{ id: 'F1', text: 'Fix the greeting', acceptance: null }] },
    });
    const onPlannerReply = vi.fn().mockResolvedValue(undefined);
    const { ctx, states } = contextFor(projectDir, sessionId, task, undefined, {
      onPlannerReply,
    });
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(makeTaskSpec({ id: 'T003', criteria: ['C2'], suggestedFiles: ['src/greet.ts'] })),
      attempt,
    );

    expect(onPlannerReply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: expect.stringContaining('SPLITBRIEF asked the planner to fix T003'),
        questions: [expect.objectContaining({ text: expect.stringContaining('C1') })],
        answered: false,
      }),
    );
    expect(result).toEqual({
      action: 'guidance',
      instructions: GUARD_DEFAULT,
      context: null,
    });
    expect(states.at(-1)?.tasks).toEqual([task]);
  });

  it('a rewrite that repairs a check command under the same id is applied', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1'],
      checks: [{ id: 'K1', kind: 'test', value: 'src/greet.test.ts' }],
      status: 'failed',
    });
    const plan: Plan = {
      summary: 'Fix the greeting',
      decisions: [],
      criteria: [{ id: 'C1', text: 'A greeting is returned', checkIds: ['K1'] }],
      checks: [{ id: 'K1', kind: 'test', value: 'src/greet.test.ts' }],
      validation: null,
    };
    const { ctx, states } = contextFor(projectDir, sessionId, task, plan);
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({
          id: 'T003',
          criteria: ['C1'],
          checks: [{ id: 'K1', kind: 'cmd', value: 'npm run greet-test' }],
          suggestedFiles: ['src/greet.ts'],
        }),
      ),
      attempt,
    );

    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.checks).toEqual([{ id: 'K1', kind: 'cmd', value: 'npm run greet-test' }]);
    expect(states).toHaveLength(1);
  });

  it("rewrite-task keeps the attempt's files, replaces the task and publishes task_replaced", async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1'],
      status: 'failed',
    });
    const { ctx, states, events } = contextFor(projectDir, sessionId, task);
    const attempt = {
      ...(await getChangedFilesSnapshot(projectDir)),
      restoreFiles: ['src/greet.ts'],
    };
    writeFileSync(join(projectDir, 'src/greet.ts'), ATTEMPT_GREET);

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({
          id: 'T003',
          criteria: ['C1'],
          suggestedFiles: ['src/greet.ts'],
          contextFiles: ['src/context.ts'],
        }),
      ),
      attempt,
    );

    expect(readFileSync(join(projectDir, 'src/greet.ts'), 'utf-8')).toBe(ATTEMPT_GREET);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.revision).toBe(2);
    expect(result.task.status).toBe('pending');
    expect(result.task.criteria).toEqual(['C1']);
    expect(states).toHaveLength(1);
    expect(states[0]?.tasks[0]?.revision).toBe(2);
    expect(events.filter((event) => event.type === 'task_replaced')).toMatchObject([
      { taskId: 'T003', revision: 2 },
    ]);
    expect(events.filter((event) => event.type === 'tasks_planned')).toMatchObject([
      {
        total: 1,
        tasks: [{ id: 'T003', title: result.task.title, file: 'src/greet.ts', index: 0 }],
      },
    ]);
    expect(events.findIndex((event) => event.type === 'tasks_planned')).toBeLessThan(
      events.findIndex((event) => event.type === 'task_replaced'),
    );
  });

  it("split-task keeps the attempt's files, inserts the subtasks and publishes tasks_inserted", async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1', 'C2'],
      status: 'failed',
    });
    const { ctx, states, events } = contextFor(projectDir, sessionId, task);
    const attempt = {
      ...(await getChangedFilesSnapshot(projectDir)),
      restoreFiles: ['src/greet.ts'],
    };
    writeFileSync(join(projectDir, 'src/greet.ts'), ATTEMPT_GREET);

    const result = await applyConsultAnswer(
      ctx,
      task,
      split([
        makeTaskSpec({ id: 'T003', criteria: ['C1'], suggestedFiles: ['src/split-a.ts'] }),
        makeTaskSpec({
          id: 'T004',
          criteria: ['C2'],
          suggestedFiles: ['src/split-b.ts'],
          dependsOn: ['T003'],
        }),
      ]),
      attempt,
    );

    expect(readFileSync(join(projectDir, 'src/greet.ts'), 'utf-8')).toBe(ATTEMPT_GREET);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
    if (result.action !== 'split-task') throw new Error(`expected split, got ${result.action}`);
    expect(result.tasks.map((child) => child.id)).toEqual(['T004', 'T005']);
    expect(result.tasks.map((child) => child.parentId)).toEqual(['T003', 'T003']);
    expect(result.tasks[1]?.dependsOn).toEqual(['T004']);
    expect(result.tasks[0]?.criteria).toEqual(['C1']);
    expect(result.tasks[1]?.criteria).toEqual(['C2']);
    expect(states).toHaveLength(1);
    expect(states[0]?.tasks.map((childTask) => childTask.id)).toEqual(['T004', 'T005']);
    expect(events.filter((event) => event.type === 'tasks_inserted')).toMatchObject([
      { parentId: 'T003', taskIds: ['T004', 'T005'] },
    ]);
    expect(events.filter((event) => event.type === 'tasks_planned')).toMatchObject([
      {
        total: 2,
        tasks: [
          { id: 'T004', index: 0, file: 'src/split-a.ts' },
          { id: 'T005', index: 1, file: 'src/split-b.ts' },
        ],
      },
    ]);
    expect(events.findIndex((event) => event.type === 'tasks_planned')).toBeLessThan(
      events.findIndex((event) => event.type === 'tasks_inserted'),
    );
    expect(
      events.find((event) => event.type === 'tasks_planned')?.tasks.map((task) => task.id),
    ).toEqual(states[0]?.tasks.map((task) => task.id));
  });

  it('split-task fails when the saved run has no parent to split', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1'],
      status: 'failed',
    });
    const { ctx, states, events } = contextFor(projectDir, sessionId, task);
    const missing = makeTask({
      id: 'T007',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1'],
      status: 'failed',
    });
    const attempt = await getChangedFilesSnapshot(projectDir);

    await expect(
      applyConsultAnswer(
        ctx,
        missing,
        split([makeTaskSpec({ id: 'T007', criteria: ['C1'], suggestedFiles: ['src/a.ts'] })]),
        attempt,
      ),
    ).rejects.toMatchObject({ kind: 'consult-apply-task-missing' });
    expect(states.at(-1)?.tasks.map((saved) => saved.id)).toEqual(['T003']);
    expect(events.filter((event) => event.type === 'tasks_inserted')).toHaveLength(0);
  });
});

describe('the criteria guard question', () => {
  const plan: Plan = {
    summary: 'Fix the greeting',
    decisions: [],
    criteria: [
      { id: 'C1', text: 'A greeting is returned', checkIds: ['K1'] },
      { id: 'C2', text: 'The greeting is polite', checkIds: [] },
    ],
    checks: [{ id: 'K1', kind: 'test', value: 'src/greet.test.ts' }],
    validation: null,
  };
  const K1: TaskSpec['checks'] = [{ id: 'K1', kind: 'test', value: 'src/greet.test.ts' }];

  function guardedTask(): Task {
    return makeTask({
      id: 'T003',
      suggestedFiles: ['src/greet.ts'],
      criteria: ['C1', 'C2'],
      checks: K1,
      revision: 2,
      status: 'failed',
    });
  }

  function rewriteWith(criteria: string[], checks: TaskSpec['checks']): ConsultAnswer {
    return rewrite(
      makeTaskSpec({ id: 'T003', criteria, checks, suggestedFiles: ['src/greet.ts'] }),
    );
  }

  function splitInto(
    ...parts: { criteria: string[]; checks: TaskSpec['checks'] }[]
  ): ConsultAnswer {
    return split(
      parts.map((part, index) =>
        makeTaskSpec({
          id: index === 0 ? 'T003' : 'T004',
          criteria: part.criteria,
          checks: part.checks,
          suggestedFiles: [`src/split-${index}.ts`],
          ...(index === 0 ? {} : { dependsOn: ['T003'] }),
        }),
      ),
    );
  }

  it.each<[string, ConsultAnswer, string]>([
    [
      'a rewrite that adds C4',
      rewriteWith(['C1', 'C2', 'C4'], K1),
      'the rewritten brief changes its criteria: adds C4',
    ],
    [
      'a rewrite that drops C2',
      rewriteWith(['C1'], K1),
      'the rewritten brief changes its criteria: drops C2 (“The greeting is polite”)',
    ],
    [
      'a rewrite that drops C2 and adds C4',
      rewriteWith(['C1', 'C4'], K1),
      'the rewritten brief changes its criteria: drops C2 (“The greeting is polite”) and adds C4',
    ],
    [
      'a rewrite that drops its required check',
      rewriteWith(['C1', 'C2'], []),
      'the rewritten brief drops the checks its criteria require: K1 (src/greet.test.ts)',
    ],
    [
      'a split that drops C2',
      splitInto({ criteria: ['C1'], checks: K1 }, { criteria: ['C3'], checks: [] }),
      'the new briefs together drop C2 (“The greeting is polite”)',
    ],
    [
      'a split that drops its required check',
      splitInto({ criteria: ['C1'], checks: [] }, { criteria: ['C2'], checks: [] }),
      'the new briefs together drop the checks their criteria require: K1 (src/greet.test.ts)',
    ],
  ])('guard offers a contract-preserving default for %s', async (_change, answer, reason) => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = guardedTask();
    const onPlannerReply = vi.fn().mockResolvedValue(undefined);
    const { ctx, states } = contextFor(projectDir, sessionId, task, plan, { onPlannerReply });
    const attempt = await getChangedFilesSnapshot(projectDir);
    writeFileSync(join(projectDir, 'src/greet.ts'), ATTEMPT_GREET);
    const question = `SPLITBRIEF asked the planner to fix T003, but ${reason}. How should T003 proceed?`;

    const result = await applyConsultAnswer(ctx, task, answer, attempt);

    expect(onPlannerReply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: question,
        questions: [
          {
            id: 'ask-user',
            type: 'choice',
            text: question,
            options: [GUARD_DEFAULT, GUARD_ALTERNATIVE],
            default: GUARD_DEFAULT,
          },
        ],
        answered: false,
      }),
    );
    expect(result).toEqual({ action: 'guidance', instructions: GUARD_DEFAULT, context: null });
    expect(states.at(-1)?.tasks).toEqual([task]);
    expect(readFileSync(join(projectDir, 'src/greet.ts'), 'utf8')).toBe(ATTEMPT_GREET);
  });

  async function runGuardRetry(onPlannerReply: OrchestratorCallbacks['onPlannerReply']) {
    const { projectDir, sessionId } = setupRepo(dirs);
    const ref = { projectDir, sessionId };
    const task = guardedTask();
    const { ctx, events } = contextFor(projectDir, sessionId, task, plan, { onPlannerReply });
    const currentState = transition(
      { ...ctx.state, phase: 'validating-task' },
      { type: 'RECORD_CORRECTION', taskId: task.id, text: EXISTING_INSTRUCTION },
    );
    saveState(ref, currentState);
    const taskStartSnapshot = await captureWorkspaceSnapshot(projectDir, ref);
    const greetPath = join(projectDir, 'src/greet.ts');
    writeFileSync(greetPath, ATTEMPT_GREET);
    const prompts: string[] = [];
    const planner = makePlanner({
      typedCall: consultCallAnswering((prompt) => {
        prompts.push(prompt);
        return prompts.length === 1 ? rewriteWith(['C1', 'C2'], []) : cannotConsult(RETRY_FAILURE);
      }),
    });
    const retry = vi.fn(async ({ projectDir: workspace }: RetryOptions) => {
      expect(readFileSync(join(workspace, 'src/greet.ts'), 'utf8')).toBe(ATTEMPT_GREET);
      expect(readFileSync(join(workspace, 'src/context.ts'), 'utf8')).toBe(CONTEXT);
      return { success: false, output: '', error: RETRY_FAILURE, usage: null };
    });
    const outcome = await handleRetryAndEscalation({
      wctx: makeWctx({
        ...ref,
        bus: ctx.bus,
        callbacks: ctx.callbacks,
        planner,
        implementer: makeImplementer({ retry }),
      }),
      task,
      initialError: 'The greeting needs repair.',
      currentState,
      taskStartSnapshot,
      dependsOnFiles: [],
      onConsult: () => {},
    });
    return { outcome, events, prompts, retry, task, ref, greetPath };
  }

  it.each(['Enter', 'headless', 'Decide for me'])(
    '%s records the guard default once',
    async (mode) => {
      const reply = vi.fn<NonNullable<OrchestratorCallbacks['onPlannerReply']>>(
        async ({ questions }) => {
          const question = questions[0];
          if (typeof question?.default !== 'string') return undefined;
          if (mode === 'Enter') return plainUserMessage(question.default);
          return {
            message: plainUserMessage(`1. ${question.text}\n${question.default}`),
            qa: [{ question: question.text, answer: question.default }],
            decideForMe: true,
          };
        },
      );
      const { outcome, events, retry, task, ref, greetPath } = await runGuardRetry(
        mode === 'headless' ? undefined : reply,
      );

      expect(retry).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          task: expect.objectContaining({
            id: task.id,
            revision: task.revision,
            criteria: task.criteria,
            checks: task.checks,
          }),
          error: expect.stringContaining(GUARD_DEFAULT),
          continuation: expect.objectContaining({
            steer: expect.stringContaining(EXISTING_INSTRUCTION),
          }),
        }),
      );
      expect(reply).toHaveBeenCalledTimes(mode === 'headless' ? 0 : 1);
      expect(events.filter((event) => event.type === 'user_message')).toEqual([
        expect.objectContaining({
          text:
            mode === 'Decide for me'
              ? expect.stringContaining(`How should ${task.id} proceed?\n${GUARD_DEFAULT}`)
              : GUARD_DEFAULT,
          qa: [{ question: expect.stringContaining('drops the checks'), answer: GUARD_DEFAULT }],
        }),
      ]);
      const saved = loadState(ref);
      if (saved === null) throw new Error('the run saved no state');
      expect(saved.decideForMe).toBe(mode === 'Decide for me' ? true : undefined);
      expect(saved.tasks).toEqual(outcome.state.tasks);
      expect(saved.tasks).toMatchObject([
        { id: task.id, revision: task.revision, criteria: task.criteria, checks: task.checks },
      ]);
      expect(briefCorrections(saved, task.id)).toEqual([
        EXISTING_INSTRUCTION,
        expect.stringContaining(`Answer: ${GUARD_DEFAULT}`),
      ]);
      expect(readFileSync(greetPath, 'utf8')).toBe(ATTEMPT_GREET);
    },
  );

  it.each([
    ['the other guard choice', GUARD_ALTERNATIVE],
    ['a typed reply', 'Check where the named export is loaded.'],
  ])('%s survives a later consult', async (_mode, answer) => {
    const { events, prompts, retry, task, ref } = await runGuardRetry(async () =>
      plainUserMessage(answer),
    );
    expect(retry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        error: expect.stringContaining(answer),
      }),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(EXISTING_INSTRUCTION);
    expect(prompts[1]).toContain(`Answer: ${answer}`);
    expect(events.filter((event) => event.type === 'user_message')).toEqual([
      expect.objectContaining({
        text: answer,
        qa: [{ question: expect.stringContaining('drops the checks'), answer }],
      }),
    ]);
    const saved = loadState(ref);
    if (saved === null) throw new Error('the run saved no state');
    expect(briefCorrections(saved, task.id)).toEqual([
      EXISTING_INSTRUCTION,
      expect.stringContaining(`Answer: ${answer}`),
    ]);
  });

  it('stopping while the guard waits records no invented answer', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = guardedTask();
    const controller = new AbortController();
    const reason = new Error('Stop while waiting for the operator');
    const onPlannerReply = vi.fn(() => {
      controller.abort(reason);
      return new Promise<never>(() => {});
    });
    const { ctx, states, events } = contextFor(projectDir, sessionId, task, plan, {
      onPlannerReply,
    });

    await expect(
      applyConsultAnswer(
        { ...ctx, signal: controller.signal },
        task,
        rewriteWith(['C1'], K1),
        EMPTY_SNAPSHOT,
      ),
    ).rejects.toBe(reason);
    expect(onPlannerReply).toHaveBeenCalledTimes(1);
    expect(states).toEqual([]);
    expect(events.filter((event) => event.type === 'user_message')).toEqual([]);
    const saved = loadState({ projectDir, sessionId });
    if (saved === null) throw new Error('the run saved no state');
    expect(briefCorrections(saved, task.id)).toEqual([]);
  });

  it('a failed retry of the original brief follows normal recovery', async () => {
    const { outcome, events, prompts, task } = await runGuardRetry(async () =>
      plainUserMessage(GUARD_ALTERNATIVE),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(RETRY_FAILURE);
    expect(outcome.result).toMatchObject({ completed: false, attempts: 1 });
    expect(outcome.state.tasks).toMatchObject([
      { id: task.id, revision: task.revision, status: 'failed' },
    ]);
    expect(outcome.state.pendingRecovery).toMatchObject({ reason: 'retry-exhausted' });
    expect(events.filter((event) => event.type === 'task_completed')).toEqual([]);
  });

  it('applies a rewrite that lists the same criteria in another order', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = guardedTask();
    const onPlannerReply = vi.fn().mockResolvedValue(undefined);
    const { ctx, states } = contextFor(projectDir, sessionId, task, plan, { onPlannerReply });
    const attempt = await getChangedFilesSnapshot(projectDir);

    const result = await applyConsultAnswer(ctx, task, rewriteWith(['C2', 'C1'], K1), attempt);

    expect(onPlannerReply).not.toHaveBeenCalled();
    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.criteria).toEqual(task.criteria);
    expect(result.task.checks).toEqual(K1);
    expect(states).toHaveLength(1);
  });
});

describe('a consult on a brief that created its files', () => {
  const FRESH = 'export const fresh = 1;\n';

  function createTask(suggestedFiles: Task['suggestedFiles'] = ['src/fresh.ts']): Task {
    return makeTask({
      id: 'T003',
      action: 'create',
      suggestedFiles,
      criteria: ['C1', 'C2'],
      status: 'failed',
    });
  }

  /**
   * The lineage start is recorded at the brief's first dispatch; attempt 1 then writes `files`.
   */
  async function startedLineage(
    projectDir: string,
    sessionId: string,
    task: Task,
    files: Record<string, string>,
  ): Promise<{
    ctx: ConsultApplyContext;
    states: WorkflowState[];
    attempt: ChangedFilesSnapshot;
  }> {
    const { ctx, states } = contextFor(projectDir, sessionId, task);
    const start = await getChangedFilesSnapshot(projectDir);
    const state = transition(
      {
        ...ctx.state,
        changedFilesBaseline: { head: null, fingerprints: {}, activeTaskSnapshot: start },
      },
      { type: 'RECORD_DISPATCH', taskId: task.id },
    );
    saveState({ projectDir, sessionId }, state);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(projectDir, file)), { recursive: true });
      writeFileSync(join(projectDir, file), content);
    }
    return { ctx: { ...ctx, state }, states, attempt: await getChangedFilesSnapshot(projectDir) };
  }

  async function dispatch(projectDir: string, sessionId: string, task: Task): Promise<Task> {
    const state = loadState({ projectDir, sessionId });
    if (state === null) throw new Error('no saved state');
    return (
      await refreshAndPersistCode(task, { projectDir, sessionId }, state, projectDir, 'dispatch')
    ).task;
  }

  it('a rewrite that keeps the anchor keeps create, also at its dispatch', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask();
    const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
      'src/fresh.ts': FRESH,
    });

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({ id: 'T003', criteria: ['C1', 'C2'], suggestedFiles: ['src/fresh.ts'] }),
      ),
      attempt,
    );

    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.action).toBe('create');
    const dispatched = await dispatch(projectDir, sessionId, result.task);
    expect(dispatched.action).toBe('create');
    expect(dispatched.currentCode).toBe(FRESH);
  });

  it('a split into an implementation child and a test child keeps create for both files the parent created', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask(['src/fresh.ts', 'src/fresh.test.ts']);
    const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
      'src/fresh.ts': FRESH,
      'src/fresh.test.ts': 'import "./fresh";\n',
    });

    const result = await applyConsultAnswer(
      ctx,
      task,
      split([
        makeTaskSpec({ id: 'T003', criteria: ['C1'], suggestedFiles: ['src/fresh.ts'] }),
        makeTaskSpec({
          id: 'T004',
          criteria: ['C2'],
          suggestedFiles: ['src/fresh.test.ts'],
          dependsOn: ['T003'],
        }),
      ]),
      attempt,
    );

    if (result.action !== 'split-task') throw new Error(`expected split, got ${result.action}`);
    expect(result.tasks.map((child) => child.action)).toEqual(['create', 'create']);
    const testChild = result.tasks[1];
    if (testChild === undefined) throw new Error('the split saved no test child');
    expect((await dispatch(projectDir, sessionId, testChild)).action).toBe('create');
  });

  it('a rewrite onto a later file the brief created keeps create', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask(['src/fresh.ts', 'src/fresh.test.ts']);
    const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
      'src/fresh.ts': FRESH,
      'src/fresh.test.ts': 'import "./fresh";\n',
    });

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({ id: 'T003', criteria: ['C1', 'C2'], suggestedFiles: ['src/fresh.test.ts'] }),
      ),
      attempt,
    );

    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.action).toBe('create');
  });

  it('an empty file the brief created keeps create after a rewrite and at its dispatch', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask(['pkg/__init__.py']);
    const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
      'pkg/__init__.py': '',
    });

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({ id: 'T003', criteria: ['C1', 'C2'], suggestedFiles: ['pkg/__init__.py'] }),
      ),
      attempt,
    );

    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.action).toBe('create');
    expect((await dispatch(projectDir, sessionId, result.task)).action).toBe('create');
  });

  it('a split child keeps create for the anchor its sibling created after the split', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask();
    const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
      'src/fresh.ts': FRESH,
    });

    const result = await applyConsultAnswer(
      ctx,
      task,
      split([
        makeTaskSpec({ id: 'T003', criteria: ['C1'], suggestedFiles: ['src/fresh.ts'] }),
        makeTaskSpec({
          id: 'T004',
          criteria: ['C2'],
          suggestedFiles: ['src/later.ts'],
          dependsOn: ['T003'],
        }),
      ]),
      attempt,
    );

    if (result.action !== 'split-task') throw new Error(`expected split, got ${result.action}`);
    const [first, second] = result.tasks;
    if (first === undefined || second === undefined) throw new Error('the split saved no children');
    expect((await dispatch(projectDir, sessionId, first)).action).toBe('create');
    writeFileSync(join(projectDir, 'src/later.ts'), 'export const later = 1;\n');
    expect((await dispatch(projectDir, sessionId, second)).action).toBe('create');
  });

  it.each(['rewrite', 'split'] as const)(
    'a %s onto a file the checkout held before the task reads modify',
    async (kind) => {
      const { projectDir, sessionId } = setupRepo(dirs);
      const task = createTask();
      const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
        'src/fresh.ts': FRESH,
      });
      const answer =
        kind === 'rewrite'
          ? rewrite(
              makeTaskSpec({
                id: 'T003',
                criteria: ['C1', 'C2'],
                suggestedFiles: ['src/greet.ts'],
              }),
            )
          : split([
              makeTaskSpec({ id: 'T003', criteria: ['C1'], suggestedFiles: ['src/greet.ts'] }),
              makeTaskSpec({ id: 'T004', criteria: ['C2'], suggestedFiles: ['src/context.ts'] }),
            ]);

      const result = await applyConsultAnswer(ctx, task, answer, attempt);

      const actions =
        result.action === 'rewrite-task'
          ? [result.task.action]
          : result.action === 'split-task'
            ? result.tasks.map((child) => child.action)
            : [];
      expect(actions).toEqual(kind === 'rewrite' ? ['modify'] : ['modify', 'modify']);
    },
  );

  it.each([
    ['an uncommitted file of the user', 'src/notes.ts', ''],
    ['a git-ignored file of the user', 'local/settings.ts', 'local/\n'],
  ])(
    'a rewrite onto %s that was there when the lineage started reads modify',
    async (_label, file, ignore) => {
      const { projectDir, sessionId } = setupRepo(dirs);
      writeFileSync(join(projectDir, '.gitignore'), ignore);
      mkdirSync(dirname(join(projectDir, file)), { recursive: true });
      writeFileSync(join(projectDir, file), 'export const mine = 1;\n');
      const task = createTask();
      const { ctx, attempt } = await startedLineage(projectDir, sessionId, task, {
        'src/fresh.ts': FRESH,
      });

      const result = await applyConsultAnswer(
        ctx,
        task,
        rewrite(makeTaskSpec({ id: 'T003', criteria: ['C1', 'C2'], suggestedFiles: [file] })),
        attempt,
      );

      if (result.action !== 'rewrite-task')
        throw new Error(`expected rewrite, got ${result.action}`);
      expect(result.task.action).toBe('modify');
    },
  );

  it('a lineage with no recorded start reads the workspace', async () => {
    const { projectDir, sessionId } = setupRepo(dirs);
    const task = createTask();
    writeFileSync(join(projectDir, 'src/fresh.ts'), FRESH);
    const attempt = await getChangedFilesSnapshot(projectDir);
    const { ctx } = contextFor(projectDir, sessionId, task);

    const result = await applyConsultAnswer(
      ctx,
      task,
      rewrite(
        makeTaskSpec({ id: 'T003', criteria: ['C1', 'C2'], suggestedFiles: ['src/fresh.ts'] }),
      ),
      attempt,
    );

    if (result.action !== 'rewrite-task') throw new Error(`expected rewrite, got ${result.action}`);
    expect(result.task.action).toBe('modify');
  });
});
