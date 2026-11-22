import { afterEach, describe, expect, it } from 'vitest';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { setupProject } from '#testing/helpers/planning-phase.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { makeCommandRunner, makeConfig } from '#testing/helpers/validation-fixtures.js';
import { readSpecFile } from '../../../core/sessions/spec-files.js';
import { TASKS_FILE } from '../../../core/paths.js';
import type { ReviewVerdict, TriageResult } from '../../../core/schemas/review/verdict.js';
import type { ReviewScope } from '../../../core/review/scope.js';
import { taskId } from '../../../core/schemas/task.js';
import { loadState } from '../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import type { Plan } from '../../../core/schemas/plan.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { ReviewRecord } from '../../../core/schemas/workflow/review-record.js';
import { fixTaskTargetErrors, triageContractErrors } from './contract-errors.js';
import { applyTriage } from './triage.js';
import { verifyClaimChecks } from './verify-claims.js';
import { claimVerification } from './verify-claims.js';
import { enabledReviewChecks } from '../validation/checks/runner.js';
import type { CheckRunResult } from '../validation/checks/types.js';
import { processError } from '../../../lib/process/errors.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const FAILING_FINDING = {
  id: 'F1',
  kind: 'defect' as const,
  severity: 'blocking' as const,
  taskId: 'T001',
  file: 'src/shared/widget.ts',
  line: 3,
  text: 'src/shared/widget.ts drops the error',
  acceptance: 'The error is rethrown',
  checkIds: null,
  criterionId: null,
};

const FAIL_VERDICT: ReviewVerdict = {
  tasks: [{ id: taskId('T001'), plan: 'met', note: '' }],
  criteria: [{ id: 'C1', status: 'pass', evidence: '' }],
  findings: [FAILING_FINDING],
};

const FINAL_SCOPE: ReviewScope = { kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] };
const TASK_SCOPE: ReviewScope = {
  kind: 'task',
  taskIds: ['T001', 'T002', 'T003', 'T004'],
  criterionIds: ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'],
};

function reviewRecord(): ReviewRecord {
  return {
    cycle: 0,
    verdict: FAIL_VERDICT,
    outcome: 'fail',
    verification: [
      {
        id: 'finding:F1',
        status: 'fail',
        output: 'check K1 did not pass (fail): the widget swallowed it',
      },
    ],
    at: '2026-10-04T10:00:00.000Z',
  };
}

const TRIAGE_PLAN: Plan = {
  summary: 'Greet people by name',
  decisions: [{ text: 'Keep the greeting in one shared module', taskId: null }],
  criteria: [{ id: 'C1', text: 'A name gets a greeting', checkIds: ['K1'] }],
  checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
  validation: null,
};

/** The triage plan with a project gate: V1 `node --version`, V2 `npm test`. */
const GATE_PLAN: Plan = { ...TRIAGE_PLAN, gate: ['node --version', 'npm test'] };

function triageState(): WorkflowState {
  return {
    ...transition(createInitialState('Greet people'), { type: 'START' }),
    phase: 'final-review',
    tasks: [makeTask({ id: 'T001', status: 'done', batch: 1 })],
    currentTaskIndex: 1,
    fixCycles: { used: 0, notes: [] },
    plan: TRIAGE_PLAN,
    review: reviewRecord(),
  };
}

function fixTaskSpec(): TriageResult['fixTasks'][number] {
  return {
    ...makeTaskSpec({ id: 'T002', suggestedFiles: ['src/shared/widget.ts'] }),
    findingIds: ['F1'],
  };
}

function fixResult(): TriageResult {
  return { fixTasks: [fixTaskSpec()], rejected: [], ask: null };
}

describe('triageContractErrors', () => {
  it('refuses fix work for a finding outside the task review scope', () => {
    const outside = { ...FAILING_FINDING, taskId: null, criterionId: null };
    const scoped = { ...FAILING_FINDING, id: 'F2', taskId: 'T004', criterionId: 'C6' };
    const scopedPlan = {
      ...plan,
      criteria: [
        { id: 'C6', text: 'Time-zone tests cover offsets', checkIds: ['K1'] },
        { id: 'C10', text: 'The pending feature works', checkIds: ['K1'] },
      ],
    };
    const result: TriageResult = {
      ...fixResult(),
      fixTasks: [{ ...fixTaskSpec(), id: taskId('T900'), criteria: [] }],
    };
    expect(
      triageContractErrors(result, scopedPlan, [outside], [], [], undefined, TASK_SCOPE),
    ).toEqual([
      'Finding F1 is outside the task review scope and cannot be assigned to a fix task.',
    ]);
    const ask = {
      ...result,
      ask: { question: 'Which wording?', whyOnlyUserCanAnswer: 'It changes the product' },
    };
    expect(triageContractErrors(ask, scopedPlan, [outside], [], [], undefined, TASK_SCOPE)).toEqual(
      ['Finding F1 is outside the task review scope and cannot be assigned to a fix task.'],
    );
    const scopedFix = {
      ...result,
      fixTasks: [{ ...fixTaskSpec(), id: taskId('T900'), findingIds: ['F2'], criteria: ['C6'] }],
    };
    expect(
      triageContractErrors(scopedFix, scopedPlan, [outside, scoped], [], [], undefined, TASK_SCOPE),
    ).toEqual([]);
    expect(
      triageContractErrors(
        { fixTasks: [], rejected: [], ask: null },
        scopedPlan,
        [outside],
        [],
        [],
        undefined,
        TASK_SCOPE,
      ),
    ).toEqual([]);
  });

  it('refuses a fix task criterion outside the task review scope', () => {
    const scoped = { ...FAILING_FINDING, id: 'F2', taskId: 'T004', criterionId: 'C6' };
    const scopedPlan = {
      ...plan,
      criteria: [
        { id: 'C6', text: 'Time-zone tests cover offsets', checkIds: ['K1'] },
        { id: 'C10', text: 'The pending feature works', checkIds: ['K1'] },
      ],
    };
    const result = {
      ...fixResult(),
      fixTasks: [{ ...fixTaskSpec(), id: taskId('T900'), findingIds: ['F2'], criteria: ['C10'] }],
    };
    expect(
      triageContractErrors(result, scopedPlan, [scoped], [], [], undefined, TASK_SCOPE),
    ).toEqual(['Fix task T900 names criterion C10 outside the task review scope.']);
    expect(
      triageContractErrors(result, scopedPlan, [scoped], [], [], undefined, FINAL_SCOPE),
    ).toEqual([]);
  });

  it('keeps pending inputs and empty-criteria fixes admissible', () => {
    const empty: TriageResult = { fixTasks: [], rejected: [], ask: null };
    for (const source of ['user', 'apply', 'check'] as const) {
      const input = {
        id: 'P1',
        kind: 'defect' as const,
        source,
        text: 'Fix the error',
        file: null,
      };
      expect(triageContractErrors(empty, plan, [], [input], [], undefined, TASK_SCOPE)).toEqual([
        'Pending input P1 is not fixed or rejected.',
      ]);
      const fixed = {
        ...empty,
        fixTasks: [{ ...fixTaskSpec(), criteria: [], findingIds: ['P1'] }],
      };
      const rejected = { ...empty, rejected: [{ findingId: 'P1', reason: 'Already correct' }] };
      expect(triageContractErrors(fixed, plan, [], [input], [], undefined, TASK_SCOPE)).toEqual([]);
      expect(triageContractErrors(rejected, plan, [], [input], [], undefined, TASK_SCOPE)).toEqual(
        source === 'apply' ? ['Rejected P1 is an Apply conflict; it needs a fix task.'] : [],
      );
      expect(
        triageContractErrors(
          { ...fixed, rejected: rejected.rejected },
          plan,
          [],
          [input],
          [],
          undefined,
          TASK_SCOPE,
        ),
      ).toEqual([
        'Pending input P1 is answered more than once.',
        ...(source === 'apply' ? ['Rejected P1 is an Apply conflict; it needs a fix task.'] : []),
      ]);
    }
    const result = {
      ...fixResult(),
      fixTasks: [{ ...fixTaskSpec(), criteria: [] }],
    };
    expect(triageContractErrors(result, plan, findings, [], [], undefined, TASK_SCOPE)).toEqual([]);
    const unnamed = [{ ...FAILING_FINDING, taskId: null, criterionId: null }];
    expect(triageContractErrors(result, plan, unnamed, [], [], undefined, FINAL_SCOPE)).toEqual([]);
    expect(triageContractErrors(empty, plan, unnamed, [], [], undefined, FINAL_SCOPE)).toEqual([
      'Blocking finding F1 is not fixed or rejected.',
    ]);
  });

  it('lets two fix tasks share one pending input, but not a fix task and a reject, or one task twice', () => {
    const input = {
      id: 'P1',
      kind: 'defect' as const,
      source: 'check' as const,
      text: 'Required check K1 did not pass',
      file: null,
    };
    const empty: TriageResult = { fixTasks: [], rejected: [], ask: null };
    const shared = {
      ...empty,
      fixTasks: [
        { ...fixTaskSpec(), id: taskId('T900'), criteria: [], findingIds: ['P1'] },
        { ...fixTaskSpec(), id: taskId('T901'), criteria: [], findingIds: ['P1'] },
      ],
    };
    const twice = {
      ...empty,
      fixTasks: [{ ...fixTaskSpec(), id: taskId('T900'), criteria: [], findingIds: ['P1', 'P1'] }],
    };
    const errors = (answer: TriageResult) =>
      triageContractErrors(answer, plan, [], [input], [], undefined, TASK_SCOPE);

    expect(errors(shared)).toEqual([]);
    expect(
      errors({ ...shared, rejected: [{ findingId: 'P1', reason: 'Fails outside this run' }] }),
    ).toEqual(['Pending input P1 is answered more than once.']);
    expect(errors(twice)).toEqual(['Pending input P1 is answered more than once.']);
    const restated = [{ ...FAILING_FINDING, id: 'P1', text: 'K1 is red in src/shared/widget.ts' }];
    expect(
      triageContractErrors(shared, plan, restated, [input], [], undefined, FINAL_SCOPE),
    ).toEqual([]);
  });

  it('accepts provisional ids reused across cycles and dependencies on completed tasks', () => {
    const previous = [
      makeTask({ id: 'T001', status: 'done', batch: 1 }),
      makeTask({ id: 'T002', status: 'done', batch: 2 }),
    ];
    const result = {
      ...fixResult(),
      fixTasks: [{ ...fixTaskSpec(), dependsOn: [taskId('T001')] }],
    };
    expect(
      triageContractErrors(result, plan, findings, [], previous, undefined, FINAL_SCOPE),
    ).toEqual([]);
  });

  const findings = [FAILING_FINDING];
  const plan = triageState().plan!;

  it.each([
    { ...FAILING_FINDING, kind: 'unverified' as const },
    { ...FAILING_FINDING, severity: 'minor' as const },
  ])('refuses implementation work for verification-only or minor findings', (finding) => {
    expect(
      triageContractErrors(fixResult(), plan, [finding], [], [], undefined, FINAL_SCOPE),
    ).toContain('Finding F1 cannot be assigned to a fix task.');
  });

  it('rejects duplicate proposed ids and unknown dependencies before insertion', () => {
    const duplicate = {
      ...fixResult(),
      fixTasks: [fixTaskSpec(), { ...fixTaskSpec(), findingIds: ['U1'] }],
    };
    expect(
      triageContractErrors(
        duplicate,
        plan,
        findings,
        [{ id: 'U1', kind: 'defect', source: 'user', text: 'other', file: null }],
        [],
        undefined,
        FINAL_SCOPE,
      ),
    ).toContain('Task id T002 is used twice.');
    const unknown = {
      ...fixResult(),
      fixTasks: [{ ...fixTaskSpec(), dependsOn: [taskId('T999')] }],
    };
    expect(triageContractErrors(unknown, plan, findings, [], [], undefined, FINAL_SCOPE)).toContain(
      'Task T002 depends on unknown task T999.',
    );
  });

  it('refuses a fix task naming a criterion the plan does not carry', () => {
    const result: TriageResult = {
      fixTasks: [{ ...fixTaskSpec(), criteria: ['C9'] }],
      rejected: [],
      ask: null,
    };

    expect(triageContractErrors(result, plan, findings, [], [], undefined, FINAL_SCOPE)).toEqual([
      'Fix task T002 names an unknown criterion: C9',
    ]);
  });

  it('puts a criterion the seat wrote as a sentence after a colon, with no full stop of its own', () => {
    const criterion = 'The TS2345 failure at review-commands.ts:81 is absent.';
    const result: TriageResult = {
      fixTasks: [{ ...fixTaskSpec(), criteria: [criterion] }],
      rejected: [],
      ask: null,
    };

    expect(triageContractErrors(result, plan, findings, [], [], undefined, FINAL_SCOPE)).toEqual([
      'Fix task T002 names an unknown criterion: The TS2345 failure at review-commands.ts:81 is absent.',
    ]);
  });

  it('refuses a fix for a verdict finding that names an unknown reviewer check', () => {
    const reviewChecks = enabledReviewChecks(makeConfig({}), GATE_PLAN);
    expect(
      triageContractErrors(
        fixResult(),
        plan,
        [{ ...FAILING_FINDING, checkIds: ['V1', 'V3'] }],
        [],
        triageState().tasks,
        reviewChecks,
        FINAL_SCOPE,
      ),
    ).toEqual(['Finding F1 names an unknown check: V3']);
  });

  it('refuses an answer that covers a finding twice and an id that names nothing', () => {
    const result: TriageResult = {
      fixTasks: [fixTaskSpec()],
      rejected: [{ findingId: 'F1', reason: 'no work' }],
      ask: null,
    };

    expect(triageContractErrors(result, plan, findings, [], [], undefined, FINAL_SCOPE)).toEqual([
      'Blocking finding F1 is answered more than once.',
      'Rejected F1 is not a pending input.',
    ]);
  });

  it('refuses a reject that gives no reason', () => {
    const input = {
      id: 'V1.1',
      kind: 'defect' as const,
      source: 'check' as const,
      text: 'Reviewer check V1 did not pass',
      file: null,
    };
    const result: TriageResult = {
      fixTasks: [],
      rejected: [{ findingId: 'V1.1', reason: '  ' }],
      ask: null,
    };

    expect(triageContractErrors(result, plan, [], [input], [], undefined, FINAL_SCOPE)).toEqual([
      'Rejected V1.1 gives no reason.',
    ]);
  });

  it('waives the coverage rule for an ask but keeps the known-id rules', () => {
    const ask: TriageResult = {
      fixTasks: [{ ...fixTaskSpec(), criteria: ['C9'] }],
      rejected: [],
      ask: { question: 'Which wording?', whyOnlyUserCanAnswer: 'It changes the product' },
    };

    expect(triageContractErrors(ask, plan, findings, [], [], undefined, FINAL_SCOPE)).toEqual([
      'Fix task T002 names an unknown criterion: C9',
    ]);
  });
});

describe('fixTaskTargetErrors', () => {
  const result = (spec: Partial<TriageResult['fixTasks'][number]>): TriageResult => ({
    fixTasks: [
      {
        ...makeTaskSpec({ id: 'T002', suggestedFiles: ['src/a.ts'] }),
        findingIds: ['F1'],
        ...spec,
      },
    ],
    rejected: [],
    ask: null,
  });
  const userFiles = new Set(['package.json', 'scripts/legacy.mjs']);

  it('refuses a fix task that targets a file changed before the run and left alone by it', () => {
    expect(
      fixTaskTargetErrors(
        result({
          suggestedFiles: ['src/a.ts', 'package.json'],
          protectedOperations: [{ path: 'scripts/legacy.mjs', operation: 'write' }],
        }).fixTasks,
        userFiles,
      ),
    ).toEqual([
      'Fix task T002 targets package.json: it was already changed when this run started, and this run did not change it.',
      'Fix task T002 targets scripts/legacy.mjs: it was already changed when this run started, and this run did not change it.',
    ]);
  });

  it('admits a fix task on the files of the run', () => {
    expect(fixTaskTargetErrors(result({}).fixTasks, userFiles)).toEqual([]);
  });
});

describe('review fix work', () => {
  it('leads a red verification with the failing test and assertion before a noise tail', async () => {
    const ref = setupProject(dirs);
    const noise = 'runner event\n'.repeat(500);
    const runCommand = makeCommandRunner(
      processError.exitCode({
        command: 'npm test',
        code: 1,
        stderr: '',
        output: ` FAIL  src/a.test.ts > adds\nAssertionError: expected 1 to be 2\n${noise}`,
      }),
    );
    const verification = claimVerification(
      await verifyClaimChecks(
        {
          ...ref,
          workspaceDir: ref.projectDir,
          config: makeConfig({}),
          bus: makeBusRecorder().bus,
          runCommand,
        },
        { ...triageState(), plan: GATE_PLAN },
        ['V2'],
        [],
        undefined,
      ),
      ['V2'],
    );

    expect(verification.status).toBe('fail');
    expect(verification.output).toMatch(/^check V2 did not pass \(fail\): 1 failure\n/);
    expect(verification.output).toContain(
      'Failures:\n- src/a.test.ts::adds\n  AssertionError: expected 1 to be 2\nOutput tail:\n',
    );
    expect(verification.output.split('Output tail:')[1]).not.toContain('AssertionError');
  });

  describe('a red reviewer check against the failures this review saw red at the run base', () => {
    const ADDS = ' FAIL  src/a.test.ts > adds\nAssertionError: expected 1 to be 2\n';
    const SUBTRACTS = ' FAIL  src/b.test.ts > subtracts\nAssertionError: expected 3 to be 1\n';
    const RED_AT_BASE = [{ id: 'V2', command: 'npm test', keys: ['src/a.test.ts::adds'] }];
    const verifyV2 = async (
      result: Parameters<typeof makeCommandRunner>[0],
      preExistingChecks: NonNullable<ReviewRecord['preExistingChecks']>,
    ) => {
      const ref = setupProject(dirs);
      const { bus, events } = makeBusRecorder();
      const runs = await verifyClaimChecks(
        {
          ...ref,
          workspaceDir: ref.projectDir,
          config: makeConfig({}),
          bus,
          runCommand: makeCommandRunner(result),
        },
        { ...triageState(), plan: GATE_PLAN },
        ['V2'],
        preExistingChecks,
        undefined,
      );
      const verification = claimVerification(runs, ['V2']);
      const row = events.findLast((event) => event.type === 'full_suite');
      return { ...verification, row, recorded: readEvidenceLedger(ref)?.verifyChecks };
    };
    const red = (output: string) =>
      processError.exitCode({ command: 'npm test', code: 1, stderr: '', output });

    it('passes the claim when every failure was red at the run base too', async () => {
      const entry = await verifyV2(red(ADDS), RED_AT_BASE);
      expect(entry.status).toBe('pass');
      expect(entry.output).toContain(
        'Pre-existing failures (also red at the run base):\n- src/a.test.ts::adds',
      );
    });

    it('fails the claim on a failure the run base did not show', async () => {
      const entry = await verifyV2(red(`${ADDS}${SUBTRACTS}`), RED_AT_BASE);
      expect(entry.status).toBe('fail');
      expect(entry.output).toContain('New failures:\n- src/b.test.ts::subtracts');
    });

    it('fails the claim on a red that names no failure', async () => {
      const entry = await verifyV2(red('npm ERR! something broke\n'), RED_AT_BASE);
      expect(entry.status).toBe('fail');
    });

    it('fails the claim when this review has no run base split for the check', async () => {
      const entry = await verifyV2(red(ADDS), []);
      expect(entry.status).toBe('fail');
    });

    it('settles the row of a red check with its counts and records the pre-existing keys', async () => {
      const entry = await verifyV2(red(`${ADDS}${SUBTRACTS}`), RED_AT_BASE);
      expect(entry.row).toMatchObject({
        moment: 'verify',
        status: 'done',
        passed: false,
        newFailures: 1,
        preExisting: 1,
      });
      expect(entry.row).not.toHaveProperty('newKeys');
      expect(entry.row).not.toHaveProperty('preExistingKeys');
      expect(entry.recorded?.map((check) => check.preExisting)).toEqual([['src/a.test.ts::adds']]);
    });

    it('counts all failures as pre-existing on the row of a check red only at the run base', async () => {
      const entry = await verifyV2(red(ADDS), RED_AT_BASE);
      expect(entry.row).toMatchObject({ passed: false, newFailures: 0, preExisting: 1 });
    });

    it.each([
      ['a red with no key at the run base', red(ADDS), []],
      [
        'a red that names no failure',
        red('npm ERR! something broke\n'),
        [{ id: 'V2', command: 'npm test', keys: ['exited with code 1'] }],
      ],
    ])('settles %s with no counts', async (_name, result, atBase) => {
      const entry = await verifyV2(result, atBase);
      expect(entry.status).toBe('fail');
      expect(entry.row).toMatchObject({ moment: 'verify', status: 'done', passed: false });
      expect(entry.row).not.toHaveProperty('newFailures');
      expect(entry.row).not.toHaveProperty('preExisting');
    });
  });

  it('verifies the named registered checks without a seat call', async () => {
    const ref = setupProject(dirs);
    const state = triageState();
    const runCommand = makeCommandRunner({ stdout: 'ok', stderr: '', code: 0 });
    const runs = await verifyClaimChecks(
      {
        ...ref,
        workspaceDir: ref.projectDir,
        config: makeConfig({}),
        bus: makeBusRecorder().bus,
        runCommand,
      },
      state,
      ['K1'],
      [],
      undefined,
    );
    expect(runCommand.calls.map((call) => call.cmd)).toEqual(['tsc']);
    expect(claimVerification(runs, ['K1'])).toEqual({ status: 'pass', output: 'K1: pass — ok' });
  });

  it('reads each claim from the runs of its own checks', () => {
    const runs: CheckRunResult[] = [
      { checkId: 'K1', status: 'pass', output: 'greeting ok' },
      {
        checkId: 'K2',
        status: 'fail',
        output: ' FAIL  src/b.test.ts > subtracts\nAssertionError: expected 3 to be 1\n',
        failure: {
          keys: ['src/b.test.ts::subtracts'],
          messages: new Map([['src/b.test.ts::subtracts', 'expected 3 to be 1']]),
        },
      },
    ];

    expect(claimVerification(runs, ['K1'])).toEqual({
      status: 'pass',
      output: 'K1: pass — greeting ok',
    });
    const finding = claimVerification(runs, ['K2']);
    expect(finding.status).toBe('fail');
    expect(finding.output).toContain('src/b.test.ts::subtracts');
    expect(finding.output).not.toContain('K1');
  });

  it('shows each verify check on its own row while it runs and files it under the review', async () => {
    const ref = setupProject(dirs);
    const recorder = makeBusRecorder();
    await verifyClaimChecks(
      {
        ...ref,
        workspaceDir: ref.projectDir,
        config: makeConfig({}),
        bus: recorder.bus,
        runCommand: makeCommandRunner({ stdout: 'ok', stderr: '', code: 0 }),
      },
      { ...triageState(), plan: GATE_PLAN },
      ['K1', 'V1'],
      [],
      undefined,
    );

    const rows = recorder.events.flatMap((event) =>
      event.type === 'full_suite'
        ? [{ status: event.status, id: event.id, moment: event.moment, command: event.command }]
        : [],
    );
    expect(rows).toEqual([
      { status: 'running', id: 'K1', moment: 'verify', command: 'tsc --noEmit' },
      { status: 'done', id: 'K1', moment: 'verify', command: 'tsc --noEmit' },
      { status: 'running', id: 'V1', moment: 'verify', command: 'node --version' },
      { status: 'done', id: 'V1', moment: 'verify', command: 'node --version' },
    ]);
    const ledger = readEvidenceLedger(ref);
    expect(ledger?.verifyChecks?.map((entry) => entry.id)).toEqual(['K1', 'V1']);
    expect(ledger?.tasks.flatMap((task) => task.checks ?? [])).toEqual([]);
  });

  it('runs a reviewer check a claim names only while End-of-run checks are on', async () => {
    const ref = setupProject(dirs);
    const state = { ...triageState(), plan: GATE_PLAN };
    const verify = async (endChecks: boolean) => {
      const runCommand = makeCommandRunner({ stdout: 'ok', stderr: '', code: 0 });
      const verification = claimVerification(
        await verifyClaimChecks(
          {
            ...ref,
            workspaceDir: ref.projectDir,
            config: makeConfig({ endChecks }),
            bus: makeBusRecorder().bus,
            runCommand,
          },
          state,
          ['V1'],
          [],
          undefined,
        ),
        ['V1'],
      );
      return { verification, commands: runCommand.calls.map((call) => call.cmd) };
    };

    expect(await verify(true)).toEqual({
      verification: { status: 'pass', output: 'V1: pass — ok' },
      commands: ['node'],
    });
    const off = await verify(false);
    expect(off.commands).toEqual([]);
    expect(off.verification.status).not.toBe('pass');
    expect(off.verification.output).toContain('no check V1');
  });

  it('appends fix tasks with verbatim findings, keeps completed tasks done and rewrites tasks.md', () => {
    const ref = setupProject(dirs);
    const state = triageState();
    saveState(ref, state);
    const applied = applyTriage(
      {
        ...ref,
        workspaceDir: ref.projectDir,
        metadata: {
          planner: 'Claude Code CLI · auto',
          implementer: 'OpenAI Codex CLI · auto',
          reviewer: 'Claude Code CLI · auto',
        },
      },
      state,
      state.review,
      [],
      fixResult(),
    );
    expect(applied.state.tasks[0]).toEqual(state.tasks[0]);
    expect(applied.tasks[0]?.fix).toEqual({
      cycle: 1,
      findings: [
        {
          id: 'F1',
          text: FAILING_FINDING.text,
          acceptance: FAILING_FINDING.acceptance,
          file: FAILING_FINDING.file,
        },
      ],
    });
    expect(loadState(ref)?.tasks[1]?.fix?.cycle).toBe(1);
    const tasksMarkdown = readSpecFile(ref, TASKS_FILE) ?? '';
    expect(tasksMarkdown).toContain('planner: Claude Code CLI · auto');
    for (const task of applied.state.tasks) expect(tasksMarkdown).toContain(task.id);
  });

  it.each([
    { checkIds: ['V1'], commands: { V1: 'node --version' } },
    { checkIds: ['V1', 'V2'], commands: { V1: 'node --version', V2: 'npm test' } },
  ])(
    'carries every reviewer command a finding names onto its fix: $checkIds',
    ({ checkIds, commands }) => {
      const ref = setupProject(dirs);
      const base = triageState();
      const review = reviewRecord();
      const state: WorkflowState = {
        ...base,
        plan: GATE_PLAN,
        review: {
          ...review,
          verdict: { ...review.verdict, findings: [{ ...FAILING_FINDING, checkIds }] },
        },
      };
      saveState(ref, state);
      const applied = applyTriage(
        {
          ...ref,
          workspaceDir: ref.projectDir,
          metadata: {
            planner: 'Claude Code CLI · auto',
            implementer: 'OpenAI Codex CLI · auto',
            reviewer: 'Claude Code CLI · auto',
          },
        },
        state,
        state.review,
        [],
        fixResult(),
      );
      expect(applied.tasks[0]?.fix?.findings).toEqual([
        {
          id: 'F1',
          text: FAILING_FINDING.text,
          acceptance: FAILING_FINDING.acceptance,
          file: FAILING_FINDING.file,
          checkIds,
          commands,
        },
      ]);
    },
  );

  it('carries the red check an input answers onto the fix task and its brief', () => {
    const ref = setupProject(dirs);
    const state = triageState();
    saveState(ref, state);
    const inputs = [
      {
        id: 'V1.1',
        kind: 'defect' as const,
        source: 'check' as const,
        file: 'src/shared/widget.test.ts',
        text: 'Reviewer check V1 (npm test) failed with new failures. Last changed by T001.',
        checkIds: ['V1'],
        command: 'npm test',
        output: 'FAIL src/shared/widget.test.ts > rethrows',
        failureKeys: ['src/shared/widget.test.ts::rethrows'],
        redKeys: ['src/shared/widget.test.ts::rethrows', 'src/other.test.ts::fails'],
      },
      {
        id: 'P2',
        kind: 'defect' as const,
        source: 'check' as const,
        file: null,
        text: 'Required check K1 did not pass (fail): broken',
        checkIds: ['K1'],
        output: 'broken',
      },
    ];
    const applied = applyTriage(
      {
        ...ref,
        workspaceDir: ref.projectDir,
        metadata: {
          planner: 'Claude Code CLI · auto',
          implementer: 'OpenAI Codex CLI · auto',
          reviewer: 'Claude Code CLI · auto',
        },
      },
      state,
      state.review,
      inputs,
      { ...fixResult(), fixTasks: [{ ...fixTaskSpec(), findingIds: ['V1.1', 'P2'] }] },
    );
    expect(applied.tasks[0]?.fix?.findings).toEqual([
      {
        id: 'V1.1',
        text: inputs[0]?.text,
        acceptance: null,
        file: 'src/shared/widget.test.ts',
        checkIds: ['V1'],
        commands: { V1: 'npm test' },
        output: 'FAIL src/shared/widget.test.ts > rethrows',
        failureKeys: { V1: ['src/shared/widget.test.ts::rethrows'] },
        redKeys: { V1: ['src/shared/widget.test.ts::rethrows', 'src/other.test.ts::fails'] },
      },
      { id: 'P2', text: inputs[1]?.text, acceptance: null, checkIds: ['K1'], output: 'broken' },
    ]);
    expect(applied.tasks[0]?.description).toContain(
      `**V1.1**: ${inputs[0]?.text}\nCommand V1: npm test`,
    );
    expect(applied.tasks[0]?.description).toContain(
      'Failing output:\n```\nFAIL src/shared/widget.test.ts > rethrows\n```',
    );
    expect(applied.tasks[0]?.description).toContain('Failing output:\n```\nbroken\n```');
    expect(loadState(ref)?.tasks[1]?.fix?.findings).toEqual(applied.tasks[0]?.fix?.findings);
  });
  // Live run 2026-10-09: the reviewer's own findings cited V1 and carried none of its failures.
  it('gives a verdict finding the failure keys of the pending inputs of its check and file', () => {
    const ref = setupProject(dirs);
    const base = triageState();
    const review = reviewRecord();
    const state: WorkflowState = {
      ...base,
      plan: GATE_PLAN,
      review: {
        ...review,
        verdict: { ...review.verdict, findings: [{ ...FAILING_FINDING, checkIds: ['V1', 'K1'] }] },
      },
    };
    saveState(ref, state);
    const input = (id: string, file: string, keys: string[]) => ({
      id,
      kind: 'defect' as const,
      source: 'check' as const,
      file,
      text: `Reviewer check V1 (node --version) failed: ${keys.join('; ')}.`,
      checkIds: ['V1'],
      command: 'node --version',
      output: keys.join('\n'),
      failureKeys: keys,
      redKeys: keys,
    });
    const applied = applyTriage(
      {
        ...ref,
        workspaceDir: ref.projectDir,
        metadata: {
          planner: 'Claude Code CLI · auto',
          implementer: 'OpenAI Codex CLI · auto',
          reviewer: 'Claude Code CLI · auto',
        },
      },
      state,
      state.review,
      [
        input('V1.1', FAILING_FINDING.file, ['src/shared/widget.ts(3,1)']),
        input('V1.2', 'src/other.ts', ['src/other.ts(9,9)']),
      ],
      fixResult(),
    );
    expect(applied.tasks[0]?.fix?.findings[0]?.failureKeys).toEqual({
      V1: ['src/shared/widget.ts(3,1)'],
    });
    expect(applied.tasks[0]?.fix?.findings[0]?.redKeys).toEqual({
      V1: ['src/shared/widget.ts(3,1)', 'src/other.ts(9,9)'],
    });
  });
});
