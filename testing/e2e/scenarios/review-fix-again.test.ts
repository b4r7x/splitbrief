import { DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS } from '../../../src/utils/display-text/diagnostic.js';
import { pasteCommand, printedCommand, jsonResumeCommand } from '../helpers/printed-command.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { REVIEW_FILE, sessionDir } from '../../../src/core/paths.js';
import { arrowSep } from '../../../src/core/separators.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { applyRecoveryAction } from '../../../src/engine/orchestrator/recovery/actions/apply.js';
import { createRecoveryBus } from '../../../src/engine/orchestrator/recovery/bus.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { transcriptText } from '../helpers/transcript-text.js';

const RUN_TIMEOUT_MS = 100_000;

const TOTAL_FILE = 'src/total.mjs';
const TOTAL_TEST_FILE = 'src/total.test.mjs';
const TOTAL_SOURCE = 'export const total = (a, b) => a + b;\n';
const TOTAL_FIXED = 'export const total = (a, b) => Number(a) + Number(b);\n';
const TOTAL_TEST_SOURCE = `import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { total } from './total.mjs';

test('total adds two numbers', () => {
  assert.equal(total(1, 2), 3);
});
`;
const FAILED = 'total("1", "2") returns "12".';
const NOTE = 'Make total read numeric strings as numbers.';
const DIAGNOSIS = 'total concatenates its string operands.';
const CANNOT = 'The fix needs a decision on numeric strings.';

const brief = makeTaskSpec({
  id: 'T001',
  title: 'Add the total helper',
  intent: 'Return the sum of two numbers.',
  criteria: ['C1'],
  suggestedFiles: [TOTAL_FILE, TOTAL_TEST_FILE],
  checks: [{ id: 'T001-K1', kind: 'test', value: TOTAL_TEST_FILE }],
});
const repair = makeTaskSpec({
  id: 'T002',
  title: 'Repair total',
  intent: 'Make total add numeric strings.',
  criteria: ['C1'],
  suggestedFiles: [TOTAL_FILE],
  checks: [{ id: 'T002-K1', kind: 'test', value: TOTAL_TEST_FILE }],
});
const noteFix = makeTaskSpec({
  ...repair,
  title: 'Read numeric strings in total',
  intent: 'Convert both operands to numbers before adding them.',
});
const plan = makePlanProposal({
  summary: 'Add a total helper with its test.',
  decisions: [],
  criteria: [{ id: 'C1', text: 'total returns the sum.', checkIds: ['T001-K1'] }],
  tasks: [brief],
});
const finding = {
  id: 'F1',
  kind: 'defect',
  severity: 'blocking',
  taskId: brief.id,
  criterionId: 'C1',
  file: TOTAL_FILE,
  line: null,
  text: FAILED,
  acceptance: null,
  checkIds: null,
};
/** The note's line in the review prompt's Pending Inputs section. */
const PENDING_NOTE = `(user · defect) — ${NOTE}`;

type Call = { kind: string; title?: string; prompt?: string };

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;

afterEach(() => {
  restorePath?.();
  vi.unstubAllEnvs();
  resetWorkflow();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
});

function readCalls(path: string): Call[] {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

const LONG_CRITERION_SUFFIX = 'verification details across review rounds '.repeat(5).trim();
const LONG_CRITERIA = Array.from({ length: 18 }, (_, index) => ({
  id: `C${index + 1}`,
  text: `Criterion ${index + 1} requires total to return an exact numeric sum with ${LONG_CRITERION_SUFFIX}`,
  checkIds: ['T001-K1'],
}));
const longBrief = makeTaskSpec({
  ...brief,
  criteria: LONG_CRITERIA.map((criterion) => criterion.id),
});
const longPlan = makePlanProposal({
  ...plan,
  criteria: LONG_CRITERIA,
  tasks: [longBrief],
});
const longFinding = {
  ...finding,
  text: `${FAILED} ${'Numeric string operands must convert cleanly before addition. '.repeat(3).trim()}`,
};

/**
 * The first three final reviews fail on F1. The second finds the fix cycle moved nothing and asks
 * the planner, whose guidance goes with the next fix brief; the third, stuck again, asks the
 * planner again, which reads its earlier answer and says it cannot. A review that holds the note
 * answers it with a fix brief; every later review passes.
 */
function plannerScript(
  callsPath: string,
  rounds?: number,
  options: { longDetails?: boolean } = {},
): string {
  const activePlan = options.longDetails ? longPlan : plan;
  const activeFinding = options.longDetails ? longFinding : finding;
  return `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const reviews = () =>
  existsSync(${JSON.stringify(callsPath)})
    ? readFileSync(${JSON.stringify(callsPath)}, 'utf8')
        .split('\\n')
        .filter((line) => line !== '' && JSON.parse(line).kind === 'final-review').length
    : 0;
const ids = (label) => {
  const value = prompt.match(new RegExp('^' + label + ' (.+)$', 'm'))?.[1].trim();
  if (value === undefined) throw new Error('Missing ids: ' + label);
  return value === 'none' ? [] : value.split(',').map((id) => id.trim());
};
let call;
let answer;
if (prompt.includes('# Final Implementation Review')) {
  call = { kind: 'final-review', prompt };
  answer = {
    tasks: ids('Task ids:').map((id) => ({ id, plan: 'met', note: '' })),
    criteria: ids('Criterion ids:').map((id) => ({ id, status: 'pass', evidence: '' })),
    findings: [],
    fixTasks: [],
    rejected: [],
    ask: null,
  };
  const note = prompt.match(/^- \\*\\*(U\\d+)\\*\\* (.+)$/m);
  if (note?.[2] === ${JSON.stringify(PENDING_NOTE)}) {
    answer.fixTasks = [{ ...${JSON.stringify(noteFix)}, findingIds: [note[1]] }];
  } else if (reviews() < ${rounds ?? 3}) {
    const finding = ${JSON.stringify(activeFinding)};
    if (${rounds !== undefined}) finding.id = "F" + (reviews() + 1);
    answer.criteria = answer.criteria.map((criterion) =>
      criterion.id === finding.criterionId ? { ...criterion, status: 'fail', evidence: finding.text } : criterion,
    );
    answer.findings = [finding];
    answer.fixTasks = [{ ...${JSON.stringify(repair)}, findingIds: [finding.id] }];
  }
} else if (/^# Consult on a failing task$/m.test(prompt)) {
  call = { kind: 'consult', prompt };
  answer = prompt.includes('Your earlier answers on reviews without progress')
    ? { answer: { diagnosis: ${JSON.stringify(DIAGNOSIS)}, action: 'cannot', reason: ${JSON.stringify(CANNOT)}, next: null } }
    : {
        answer: {
          diagnosis: ${JSON.stringify(DIAGNOSIS)},
          action: 'guidance',
          instructions: 'Convert the operands before adding them.',
          context: null,
        },
      };
} else if (prompt.includes('# Plan the change')) {
  call = { kind: 'plan' };
  answer = ${JSON.stringify({ result: activePlan })};
} else {
  throw new Error('Unexpected prompt: ' + prompt);
}
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(call) + '\\n');
process.stdout.write(JSON.stringify(answer));
`;
}

/** Each repair writes a new line, so no fix brief ends without a change. */
function implementerScript(callsPath: string, rounds?: number): string {
  return `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const title = prompt.match(/^## Task: (.+)$/m)?.[1];
const builds = readFileSync(${JSON.stringify(callsPath)}, 'utf8').split('\\n').filter((line) => line !== '' && JSON.parse(line).kind === 'implement').length;
const files = {
  ${JSON.stringify(brief.title)}: { ${JSON.stringify(TOTAL_FILE)}: ${JSON.stringify(TOTAL_SOURCE)}, ${JSON.stringify(TOTAL_TEST_FILE)}: ${JSON.stringify(rounds === undefined ? TOTAL_TEST_SOURCE : TOTAL_TEST_SOURCE + '// during build\n')} },
  ${JSON.stringify(repair.title)}: { ${JSON.stringify(TOTAL_FILE)}: ${JSON.stringify(TOTAL_SOURCE)} + '// repair ' + builds + '\\n', ${JSON.stringify(TOTAL_TEST_FILE)}: ${JSON.stringify(TOTAL_TEST_SOURCE)} },
  ${JSON.stringify(noteFix.title)}: { ${JSON.stringify(TOTAL_FILE)}: ${JSON.stringify(TOTAL_FIXED)} },
}[title];
if (!files) throw new Error('Unexpected brief: ' + prompt);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ kind: 'implement', title, prompt }) + '\\n');
mkdirSync('src', { recursive: true });
for (const [file, source] of Object.entries(files)) writeFileSync(file, source);
console.log('Implemented ' + title);
`;
}

function setupReview(rounds?: number, options: { builtCli?: true; longDetails?: boolean } = {}) {
  fixture = createStopContinueFixture(() => '', {
    ...(options.builtCli && { builtCli: options.builtCli }),
  });
  const target = fixture;
  if (rounds !== undefined) {
    mkdirSync(join(target.projectDir, 'src'), { recursive: true });
    writeFileSync(join(target.projectDir, TOTAL_FILE), TOTAL_SOURCE + '// baseline\n');
    writeFileSync(join(target.projectDir, TOTAL_TEST_FILE), TOTAL_TEST_SOURCE);
  }
  restorePath = activateSafeCliShimPath(target.tmpDir);
  const callsPath = join(target.tmpDir, 'calls.jsonl');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('E2E network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePath}`);
  writeFileSync(plannerPath, plannerScript(callsPath, rounds, options));
  writeFileSync(implementerPath, implementerScript(callsPath, rounds));
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent fixture runners');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    workflow: { ...config.workflow, approve: 'none' },
    validation: { ...config.validation, endChecks: false, testCommand: 'node --test' },
  });

  return { target, callsPath };
}

describe('e2e: Review again after a failed final review', () => {
  it('sends the note to the reviewer, builds the fix brief it answers with, and records Review again', async () => {
    const { target, callsPath } = setupReview();
    const halted = await cli(target, ['start', 'total'], { timeoutMs: RUN_TIMEOUT_MS });
    expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
    const sessionId = readActive(target.projectDir);
    if (sessionId === null) throw new Error(`The halted run saved no session: ${halted.stderr}`);
    expect(halted.stderr).toContain(
      `Continue with: splitbrief continue ${sessionId} --project ${target.projectDir}\nIn the terminal, choose Review again in the recovery panel.`,
    );
    expect(halted.stderr).toContain('Final review made no progress on F1 after fix cycle 2');
    expect(halted.stderr).toContain(`Planner said: ${CANNOT}`);
    expect(halted.stdout.split('\n')).toEqual(
      expect.arrayContaining([
        `review: stuck after T002 · planner: guidance for T003 · ${DIAGNOSIS}`,
        `review: stuck after T003 · planner: says it cannot be done · ${DIAGNOSIS}`,
      ]),
    );
    const ref = { projectDir: target.projectDir, sessionId };
    const failed = readState(target, sessionId);
    expect(failed.pendingRecovery).toMatchObject({
      reason: 'review-failed',
      recommendedAction: 'revise',
      details: [`Planner said: ${CANNOT}`],
    });
    expect(failed.pendingRecovery?.availableActions).toContain('revise');

    const revised = await applyRecoveryAction({
      ...ref,
      state: failed,
      action: 'revise',
      comment: plainUserMessage(NOTE),
      bus: createRecoveryBus(ref),
      config: loadConfig(target.projectDir).config,
    });
    expect(revised.ok).toBe(true);
    const queued = readState(target, sessionId);
    expect(queued.phase).toBe('final-review');
    expect(queued.pendingRecovery).toBeUndefined();
    expect(queued.pendingTriage?.inputs).toMatchObject([
      { kind: 'defect', source: 'user', text: NOTE },
    ]);
    const inputId = queued.pendingTriage?.inputs[0]?.id;

    const continued = await cli(target, ['continue', sessionId], { timeoutMs: RUN_TIMEOUT_MS });
    expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(0);

    const calls = readCalls(callsPath);
    expect(calls.map((call) => call.title ?? call.kind)).toEqual([
      'plan',
      brief.title,
      'final-review',
      repair.title,
      'final-review',
      'consult',
      repair.title,
      'final-review',
      'consult',
      'final-review',
      noteFix.title,
      'final-review',
    ]);
    expect(calls[5]?.prompt).toContain('no-progress');
    expect(calls[6]?.prompt).toContain(
      'Planner guidance: Convert the operands before adding them.',
    );
    expect(calls[8]?.prompt).toContain(
      `T002: ${DIAGNOSIS}; Convert the operands before adding them.`,
    );
    expect(calls.slice(0, 9).some((call) => call.prompt?.includes(NOTE))).toBe(false);
    expect(calls[9]?.prompt).toContain(`- **${inputId}** ${PENDING_NOTE}`);
    expect(calls[10]?.prompt).toContain(`**${inputId}**: ${NOTE}`);

    const ready = readState(target, sessionId);
    expect(ready.reviewStatus).toBe('passed');
    expect(ready.pendingTriage).toBeUndefined();
    const built = ready.tasks.find((task) => task.title === noteFix.title);
    expect(built).toMatchObject({
      status: 'done',
      fix: { findings: [{ id: inputId, text: NOTE }] },
    });
    expect(deriveRunStatus({ reviewNone: false, state: ready, liveness: 'not-alive' }).kind).toBe(
      'ready-to-apply',
    );

    const replay = await readRunEvents(ref);
    expect(replay.diagnostics.skipped).toBe(0);
    const { events } = replay;
    expect(
      events.flatMap((event) =>
        event.type === 'recovery_action_selected' ? [[event.reason, event.action]] : [],
      ),
    ).toEqual([['review-failed', 'revise']]);
    expect(events.filter((event) => event.type === 'review_fix_started').at(-1)).toMatchObject({
      taskIds: [built?.id],
    });

    const transcript = transcriptText(events);
    expect(transcript).toContain(`Recovery  Review again${arrowSep()}continued`);
    expect(transcript.match(/Recovery {2}/g)).toHaveLength(1);
    expect(
      transcript.split('\n').find((line) => line.includes('Recovery  Review again')),
    ).toContain('continued');
    expect(transcript).toContain(NOTE);
    expect(transcript).not.toContain('Send a correction');
  });
});

it.each(['--plain', '--json'] as const)(
  'pastes every fix-round choice in %s mode',
  async (mode) => {
    const { target } = setupReview(6);
    const first = await cli(target, ['start', 'total'], {
      json: mode === '--json',
      timeoutMs: RUN_TIMEOUT_MS,
    });
    const sessionId = readActive(target.projectDir);
    expect(first.exitCode, first.stderr).toBe(1);
    if (!sessionId) throw new Error('Missing saved run');
    expect(first.stderr).toContain('F4');
    expect(first.stderr).toContain('C1');
    expect.soft(first.stderr).toContain('Patch: 1 file, +1 −1');
    const onceLabel = 'One more fix round';
    expect(printedCommand(first.stderr, onceLabel)).toBe(
      printedCommand(first.stderr, 'Continue with'),
    );
    const workspace = readState(target, sessionId).workspace;
    if (workspace?.kind !== 'worktree') throw new Error('Expected the review worktree');
    const restored = join(workspace.path, 'init.txt');
    const original = readFileSync(restored);
    writeFileSync(restored, 'committed by the seat');
    execFileSync('git', ['commit', '--only', '-m', 'seat edit', '--', 'init.txt'], {
      cwd: workspace.path,
    });
    writeFileSync(restored, original);
    const once = pasteCommand(target, printedCommand(first.stderr, onceLabel));
    expect(once.exitCode, once.stderr).toBe(1);
    expect(once.stderr).toContain('Patch: 1 file, +1 −1');
    expect(readState(target, sessionId).fixCycles?.briefed, once.stderr).toBe(4);
    const again = pasteCommand(
      target,
      mode === '--json'
        ? jsonResumeCommand(once.stdout)
        : printedCommand(once.stderr, 'Continue with'),
    );
    expect(again.exitCode, again.stderr).toBe(1);
    expect(readState(target, sessionId).fixCycles?.briefed).toBe(5);
    const rest = pasteCommand(
      target,
      printedCommand(again.stderr, 'Keep fixing until review passes'),
    );
    expect(rest.exitCode, rest.stderr).toBe(0);
    expect(readState(target, sessionId).fixCycles?.briefed).toBe(6);
  },
);

it.each([
  ['--plain', 'Accept as is'],
  ['--plain', 'End run'],
  ['--json', 'Accept as is'],
  ['--json', 'End run'],
] as const)('pastes %s %s at the fourth-round decision', async (mode, choice) => {
  const { target } = setupReview(4);
  const first = await cli(target, ['start', 'total'], {
    json: mode === '--json',
    timeoutMs: RUN_TIMEOUT_MS,
  });
  const sessionId = readActive(target.projectDir);
  expect(first.exitCode, first.stderr).toBe(1);
  if (!sessionId) throw new Error('Missing saved run');
  const command = printedCommand(first.stderr, choice);
  const result = pasteCommand(target, command);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(command.endsWith(' ' + mode)).toBe(true);
  const state = readState(target, sessionId);
  if (choice === 'End run') expect(state.closed).toBeDefined();
  else expect(state.reviewStatus).toBe('accepted');
  const questionRow = `3 fix rounds used. Start another? See ${REVIEW_FILE}.`;
  if (mode === '--json') expect(first.stdout).toContain(`"message":"${questionRow}"`);
  const replay = await readRunEvents({ projectDir: target.projectDir, sessionId });
  const transcript = transcriptText(replay.events);
  expect(transcript).toContain(questionRow);
  expect(transcript).not.toContain('Start another?;');
});

it.each([
  ['--plain', 'One more fix round'],
  ['--plain', 'Keep fixing until review passes'],
  ['--plain', 'Accept as is'],
  ['--plain', 'End run'],
  ['--json', 'One more fix round'],
  ['--json', 'Keep fixing until review passes'],
  ['--json', 'Accept as is'],
  ['--json', 'End run'],
] as const)(
  'prints every fourth-round command past 4,000 detail characters and pastes %s %s from a sibling',
  async (mode, choice) => {
    const { target } = setupReview(5, { builtCli: true, longDetails: true });
    const sibling = join(target.tmpDir, 'sibling');
    mkdirSync(sibling);
    const first = await cli(target, ['start', 'total'], {
      json: mode === '--json',
      timeoutMs: RUN_TIMEOUT_MS,
    });
    const sessionId = readActive(target.projectDir);
    expect(first.exitCode, first.stderr).toBe(1);
    if (!sessionId) throw new Error('Missing saved run');

    const plainStderr = stripAnsiStyles(first.stderr);
    const errorIndex = plainStderr.lastIndexOf('Error: ');
    expect(errorIndex, plainStderr).toBeGreaterThanOrEqual(0);
    const diagnostic = plainStderr.slice(errorIndex + 'Error: '.length).trimEnd();
    expect(diagnostic.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(diagnostic).toContain('Patch: 1 file, +1 −1');
    expect(diagnostic).toContain('F4:');
    expect(diagnostic).toContain('…\nContinue with: ');

    const continueCmd = printedCommand(first.stderr, 'Continue with');
    expect(printedCommand(first.stderr, 'One more fix round')).toBe(continueCmd);
    for (const label of [
      'Continue with',
      'One more fix round',
      'Keep fixing until review passes',
      'Accept as is',
      'End run',
    ]) {
      expect(printedCommand(first.stderr, label).endsWith(` ${mode}`)).toBe(true);
    }
    if (mode === '--json') {
      expect(jsonResumeCommand(first.stdout)).toBe(continueCmd);
    }

    const command = printedCommand(first.stderr, choice);
    const result = pasteCommand(target, command, sibling);
    const state = readState(target, sessionId);
    if (choice === 'One more fix round') {
      expect(result.exitCode, result.stderr).toBe(1);
      expect(state.fixCycles?.briefed).toBe(4);
      expect(printedCommand(result.stderr, 'Continue with').endsWith(` ${mode}`)).toBe(true);
      expect(printedCommand(result.stderr, 'End run').endsWith(` ${mode}`)).toBe(true);
    } else if (choice === 'Keep fixing until review passes') {
      expect(result.exitCode, result.stderr).toBe(0);
      expect(state.fixCycles?.briefed).toBe(5);
      expect(state.reviewStatus).toBe('passed');
    } else if (choice === 'Accept as is') {
      expect(result.exitCode, result.stderr).toBe(0);
      expect(state.reviewStatus).toBe('accepted');
    } else {
      expect(result.exitCode, result.stderr).toBe(0);
      expect(state.closed).toBeDefined();
    }
  },
);

it('opens the saved fix round question in the workflow screen', async () => {
  const { target } = setupReview(4);
  const first = await cli(target, ['start', 'total'], { timeoutMs: RUN_TIMEOUT_MS });
  expect(first.exitCode, first.stderr).toBe(1);
  const id = readActive(target.projectDir);
  if (!id) throw new Error('Missing saved run');
  const workspace = readState(target, id).workspace;
  if (workspace?.kind !== 'worktree') throw new Error('Expected the review worktree');
  for (const protectedEdit of [false, true]) {
    if (protectedEdit) {
      writeFileSync(join(workspace.path, 'yarn.lock'), 'unresolved operator edit');
      writeFileSync(join(sessionDir(target.projectDir, id), 'build-write-approval.json'), 'true');
    }
    for (const viewport of [
      { cols: 60, rows: 18 },
      { cols: 80, rows: 24 },
    ]) {
      const opened = await openHaltedRun(target, { heading: 'Needs you', viewport });
      try {
        const frame = stripAnsiStyles(opened.screen.lastFrame())
          .replace(/[│▌|]/g, ' ')
          .replace(/\s+/g, ' ');
        for (const label of [
          'Patch: 1 file, +1 −1',
          'F4:',
          'C1 (fail):',
          'One more fix round',
          'Keep fixing until review passes',
          'Accept as is',
          'End run',
          'It removes the workspace.',
          'Any eligible edits go in run.patch.',
          'It backs up unresolved protected edits separately.',
          '↑↓ select · ⏎ confirm',
        ])
          expect(frame).toContain(label);
      } finally {
        opened.screen.unmount();
        await settleOpenedRuns();
      }
    }
  }
});
