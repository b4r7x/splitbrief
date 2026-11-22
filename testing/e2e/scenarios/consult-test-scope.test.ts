import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, writeConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { queuedUserMessage } from '../../../src/core/queue/state.js';
import { taskId } from '../../../src/core/schemas/task.js';
import { briefCorrections } from '../../../src/core/state/lineage.js';
import { saveState } from '../../../src/core/state/persistence.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { recordHeadQueueBatch } from '#testing/helpers/user-message.js';
import { formatAttachedText } from '../../../src/core/attachments/resolve.js';
import { readMessages } from '../../../src/core/sessions/log/reader.js';
import { rowText } from '../../../src/features/workflow/conversation-rows/row-format/rows.js';
import { eventRows } from '#testing/helpers/event-rows.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import { cli, createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

const SOURCE = 'src/greet.mjs';
const TEST = 'src/greet.test.mjs';
const ORIGINAL = "export const greet = () => 'hi';\n";
const REPAIR = "export const greet = () => 'hello';\n";
const ASSERTION =
  "import { strictEqual } from 'node:assert';\nimport { greet } from './greet.mjs';\nstrictEqual(greet(), 'hello');\n";
const RESTRICTION = 'Change only the test.';
const PERMISSION = 'Yes, edit only src/greet.mjs and keep the original test.';
const REFUSAL = 'Keep the restriction. Do not edit src/greet.mjs.';
const QUESTION = `You said "${RESTRICTION}" May BUILD edit only src/greet.mjs?`;
const FOLLOW_UP = 'May BUILD make that edit now?';
const SCOPE_NOTE = 'Keep the current greeting assertion exactly as written.';
const CANNOT = 'The original test needs a source repair.';
const FEATURE = 'Make the original greeting test pass.';
const root = resolve(import.meta.dirname, '../../..');
const cleanups: (() => void)[] = [];

const brief = makeTaskSpec({
  id: 'T001',
  title: 'Repair the greeting test',
  intent: RESTRICTION,
  criteria: ['C1'],
  suggestedFiles: [TEST],
  contextFiles: [SOURCE],
  checks: [{ id: 'T001-K1', kind: 'test', value: TEST }],
});
const replacement = {
  ...brief,
  intent: 'Repair the greeting source and keep the original test.',
  suggestedFiles: [TEST, SOURCE],
  contextFiles: [],
};
const passing = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
const REVIEW_BLOCKER = 'The greeting code needs a scope decision before review can pass.';
const REVIEW_NOTE = 'src/review-note.mjs';
const reviewFix = makeTaskSpec({
  id: 'T002',
  title: 'Record the greeting decision',
  suggestedFiles: [REVIEW_NOTE],
  criteria: [],
  checks: [],
});
const stalled = {
  ...passing,
  fixTasks: [{ ...reviewFix, findingIds: ['F1'] }],
  findings: [
    {
      id: 'F1',
      kind: 'defect',
      severity: 'blocking',
      taskId: 'T001',
      file: SOURCE,
      line: null,
      criterionId: null,
      text: REVIEW_BLOCKER,
      acceptance: null,
      checkIds: null,
    },
  ],
};
const answers = {
  rewrite: { diagnosis: CANNOT, action: 'rewrite-task', task: replacement },
  question: {
    diagnosis: CANNOT,
    action: 'ask-user',
    question: QUESTION,
    whyOnlyUserCanAnswer: 'The user limited the scope.',
    choices: [PERMISSION, REFUSAL],
    default: PERMISSION,
  },
  cannot: { diagnosis: CANNOT, action: 'cannot', reason: CANNOT, next: 'end-run' },
};

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllEnvs();
});

function setup({ stuckReview = false, followUp = false } = {}) {
  const fixture = createStopContinueFixture(() => '', { isolation: 'none' });
  cleanups.push(() => cleanupTempDir(fixture.tmpDir));
  cleanups.push(activateSafeCliShimPath(fixture.tmpDir));
  const trust = createTrustHome('consult-test-scope-home');
  cleanups.push(trust.restore);
  const callsPath = join(fixture.tmpDir, 'calls.txt');
  const buildPath = join(fixture.tmpDir, 'build.mjs');
  const planPath = join(fixture.tmpDir, 'plan.mjs');
  const offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePath}`);
  vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);

  const plan = makePlanProposal({
    summary: FEATURE,
    decisions: [],
    criteria: [{ id: 'C1', text: 'The test passes.', checkIds: ['T001-K1'] }],
    tasks: [brief],
  });
  const common = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const log = (kind) => appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ kind, prompt }) + '\\n');
`;
  writeFileSync(
    planPath,
    `${common}
const answers = ${JSON.stringify(answers)};
let reply;
if (/^# Consult /m.test(prompt)) {
  log('consult');
  const section = (heading) => prompt.split('## ' + heading + '\\n')[1]?.split('\\n\\n## ')[0] ?? '';
  const request = section('Original User Request');
  const corrections = section('Operator Instructions');
  const restricted = request.includes(${JSON.stringify(RESTRICTION)});
  const refused = corrections.includes(${JSON.stringify(REFUSAL)});
  let answer = answers.cannot;
  if (!restricted && prompt.includes('the test and the specific source it exercises')) answer = answers.rewrite;
  else if (!refused && prompt.includes('Make permission for that edit the default.')) {
    answer = ${followUp} && corrections.includes(${JSON.stringify(SCOPE_NOTE)})
      ? { ...answers.question, question: ${JSON.stringify(FOLLOW_UP)} }
      : answers.question;
  }
  reply = { answer };
} else if (prompt.includes('Final Implementation Review')) {
  log('review');
  const answered = prompt.includes('**A1** (user · answer)') && prompt.includes(${JSON.stringify(PERMISSION)});
  reply = ${JSON.stringify(stuckReview)} && !answered ? ${JSON.stringify(stalled)} : ${JSON.stringify(passing)};
  if (answered) reply.rejected = [{ findingId: 'A1', reason: 'The source already gives the expected greeting.' }];
  const ids = /^Task ids: (.+)$/m.exec(prompt)[1].split(',').map((id) => id.trim());
  reply.tasks = ids.map((id) => ({ id, plan: 'met', note: '' }));
} else {
  log('plan');
  reply = ${JSON.stringify({ result: plan })};
}
process.stdout.write(JSON.stringify(reply));
`,
  );
  writeFileSync(
    buildPath,
    `${common}
log('build');
const canRepair =
  prompt.includes(${JSON.stringify(replacement.intent)}) ||
  prompt.includes(${JSON.stringify(PERMISSION)});
if (prompt.includes(${JSON.stringify(reviewFix.title)})) {
  writeFileSync(${JSON.stringify(REVIEW_NOTE)}, '// Keep the greeting as written.\\n');
  process.stdout.write('Recorded the greeting decision');
} else if (canRepair) {
  writeFileSync(${JSON.stringify(SOURCE)}, ${JSON.stringify(REPAIR)});
  process.stdout.write('Repaired greeting source');
} else if (readFileSync(${JSON.stringify(SOURCE)}, 'utf8') === ${JSON.stringify(REPAIR)}) {
  writeFileSync(${JSON.stringify(TEST)}, ${JSON.stringify(ASSERTION + '\n')});
  process.stdout.write('Kept the original assertion');
} else {
  process.stdout.write(JSON.stringify({ status: 'blocked', question: ${JSON.stringify(CANNOT)}, filesNeeded: [] }));
}
`,
  );
  mkdirSync(join(fixture.projectDir, 'src'));
  writeFileSync(join(fixture.projectDir, SOURCE), ORIGINAL);
  writeFileSync(join(fixture.projectDir, TEST), ASSERTION);
  const config = loadConfig(fixture.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent seats');
  }
  const next = {
    ...config,
    planner: { ...config.planner, command: process.execPath, args: [planPath] },
    implementer: { ...config.implementer, command: process.execPath, args: [buildPath] },
    validation: { ...config.validation, testCommand: 'node --test' },
    workflow: { ...config.workflow, review: 'end' as const },
  };
  writeConfig(fixture.projectDir, next);
  const env: Record<string, string> = {
    ...safeChildEnvironment(trust.home),
    XDG_STATE_HOME: fixture.stateHome,
  };
  return { ...fixture, config: next, callsPath, offlinePath, env };
}

type Fixture = ReturnType<typeof setup>;

function session(target: Fixture) {
  const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
  if (sessionId === undefined) throw new Error('The CLI saved no session');
  return { sessionId, projectDir: target.projectDir };
}

function calls(target: Fixture): { kind: string; prompt: string }[] {
  return existsSync(target.callsPath)
    ? readFileSync(target.callsPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
}

async function events(target: Fixture) {
  return (await readRunEvents(session(target))).events;
}

function checkRepair(target: Fixture) {
  expect(readFileSync(join(target.projectDir, SOURCE), 'utf8')).toBe(REPAIR);
  expect(readFileSync(join(target.projectDir, TEST), 'utf8')).toBe(ASSERTION);
  const test = spawnSync(process.execPath, ['--test', TEST], {
    cwd: target.projectDir,
    encoding: 'utf8',
  });
  expect(test.status, test.stdout + test.stderr).toBe(0);
  expect(calls(target).map((call) => call.kind)).toEqual([
    'plan',
    'build',
    'consult',
    'build',
    'review',
  ]);
}

async function answerInTerminal(
  target: Fixture,
  answer: 'Enter' | 'refusal' | 'stop' | 'follow-up choice' | 'follow-up composer',
  continueFrom?: string,
) {
  await trustDeclaredRunners({
    projectDir: target.projectDir,
    config: target.config,
    pathEnv: target.env.PATH ?? '',
  });
  const clockPath = join(target.tmpDir, 'question-clock.mjs');
  const advanceClock = join(target.tmpDir, 'advance-clock');
  writeFileSync(
    clockPath,
    `import { existsSync, readFileSync } from 'node:fs';
const now = Date.now;
const path = ${JSON.stringify(advanceClock)};
Date.now = () => now() + (existsSync(path) ? Number(readFileSync(path, 'utf8')) * ${PROMPT_TYPEAHEAD_GRACE_MS} : 0);
`,
  );
  const cols = 120;
  const rows = 40;
  const reply = 'See @answer.md';
  return runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        target.offlinePath,
        '--import',
        clockPath,
        'dist/cli.js',
        ...(continueFrom === undefined
          ? ['start', `${FEATURE} ${RESTRICTION}`]
          : ['continue', continueFrom]),
        '--allow-repo-runners',
        '--project',
        target.projectDir,
      ],
      spawnOptions: { name: 'xterm-256color', cols, rows, cwd: root, env: target.env },
    },
    async (child) => {
      const terminal = new XtermHeadless.Terminal({
        cols,
        rows,
        allowProposedApi: true,
        logLevel: 'off',
      });
      const outcome = Promise.withResolvers<PtyExitEvent>();
      let exited = false;
      const exit = child.onExit((event) => {
        exited = true;
        outcome.resolve(event);
      });
      const data = child.onData((bytes) => terminal.write(bytes));
      const screen = () =>
        Array.from(
          { length: rows },
          (_, i) => terminal.buffer.active.getLine(i)?.translateToString(true) ?? '',
        ).join('\n');
      try {
        await expect.poll(screen, STEERING_WAIT).toContain('Question 1 of 1');
        if (answer === 'stop') {
          process.kill(-child.pid, 'SIGINT');
          expect((await outcome.promise).exitCode, screen()).toBe(130);
          return undefined;
        }
        if (continueFrom !== undefined) {
          await expect.poll(screen, STEERING_WAIT).toContain(PERMISSION);
        }
        writeFileSync(advanceClock, '1');
        if (answer === 'refusal' || answer.startsWith('follow-up')) {
          child.write('\t');
          await expect.poll(screen, STEERING_WAIT).toContain('↑/tab menu');
          child.write(reply);
          await expect.poll(screen, STEERING_WAIT).toContain(`› ${reply}`);
          child.write('\r');
        } else {
          child.write('\r');
        }
        if (answer === 'follow-up choice' || answer === 'follow-up composer') {
          const pending = await vi.waitFor(() => {
            const panel = screen().match(/Question 1 of 1[\s\S]*?⏎ send answers/u)?.[0] ?? '';
            expect(panel).toContain(FOLLOW_UP);
            expect(panel).toContain(`▌ ${PERMISSION}`);
            return panel;
          }, STEERING_WAIT);
          writeFileSync(advanceClock, '2');
          if (answer === 'follow-up composer') {
            child.write('\x1b');
            await expect.poll(screen, STEERING_WAIT).not.toContain('Question 1 of 1');
            child.write(PERMISSION);
            await expect.poll(screen, STEERING_WAIT).toContain(`› ${PERMISSION}`);
          }
          child.write('\r');
          await expect
            .poll(() => readState(target, session(target).sessionId).phase, STEERING_WAIT)
            .toBe('complete');
          return pending;
        }
        await expect
          .poll(() => {
            const state = readState(target, session(target).sessionId);
            return answer === 'refusal' ? state.pendingRecovery?.reason : state.phase;
          }, STEERING_WAIT)
          .toBe(answer === 'refusal' ? 'retry-exhausted' : 'complete');
      } finally {
        if (!exited) await terminatePtyProcessGroup(child, outcome.promise);
        data.dispose();
        exit.dispose();
        terminal.dispose();
      }
      return undefined;
    },
  );
}

describe('e2e: consult test scope', () => {
  it('a test-only brief repairs its source and reaches review', async () => {
    const target = setup();
    const red = spawnSync(process.execPath, ['--test', TEST], { cwd: target.projectDir });
    expect(red.status).toBe(1);
    const run = await cli(target, ['start', FEATURE]);
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    checkRepair(target);
    expect(
      (await events(target)).filter((event) => event.type === 'planner_questions_asked'),
    ).toEqual([]);
  });

  it.each(['Enter', '--plain', '--json'] as const)(
    '%s continues after one scope question',
    async (answer) => {
      const target = setup();
      if (answer === 'Enter') {
        await answerInTerminal(target, answer);
      } else {
        const scope = join(target.tmpDir, 'scope.md');
        writeFileSync(scope, RESTRICTION);
        const attachments = [`@${scope}`];
        if (answer === '--json') {
          const assertion = join(target.tmpDir, 'assertion.md');
          writeFileSync(assertion, 'Keep the original assertion.');
          attachments.push(`@${assertion}`);
        }
        const run = await cli(target, ['start', FEATURE, ...attachments], {
          json: answer === '--json',
          timeoutMs: 60_000,
        });
        expect(run.exitCode, run.stdout + run.stderr).toBe(0);
      }
      checkRepair(target);
      expect(
        calls(target)
          .filter((call) => call.kind === 'build')
          .at(-1)?.prompt,
      ).toContain(PERMISSION);
      expect(
        (await events(target)).filter((event) => event.type === 'planner_questions_asked'),
      ).toHaveLength(1);
      expect(
        briefCorrections(readState(target, session(target).sessionId), taskId('T001')),
      ).toEqual([`Question: ${QUESTION}\nAnswer: ${PERMISSION}`]);
    },
  );

  it('keeps a source repair declined in an attached answer out of scope without repeating the question', async () => {
    const target = setup();
    writeFileSync(join(target.projectDir, 'answer.md'), REFUSAL);

    await answerInTerminal(target, 'refusal');

    expect(readFileSync(join(target.projectDir, SOURCE), 'utf8')).toBe(ORIGINAL);
    expect(calls(target).map((call) => call.kind)).toEqual([
      'plan',
      'build',
      'consult',
      'build',
      'consult',
    ]);
    expect(
      (await events(target)).filter((event) => event.type === 'planner_questions_asked'),
    ).toHaveLength(1);
    expect(briefCorrections(readState(target, session(target).sessionId), taskId('T001'))).toEqual([
      `Question: ${QUESTION}\nAnswer: See @answer.md\n\n${formatAttachedText('answer.md', REFUSAL)}`,
    ]);
    const replies = (await events(target)).filter(
      (event) => event.type === 'user_message' && event.phase === 'escalating',
    );
    expect(replies).toMatchObject([{ qa: [{ question: QUESTION, answer: 'See @answer.md' }] }]);
    expect(JSON.stringify(replies)).not.toContain(REFUSAL);
  });

  it.each(['follow-up choice', 'follow-up composer'] as const)(
    'shows file references without their contents for a %s',
    async (answer) => {
      const target = setup({ followUp: true });
      writeFileSync(join(target.projectDir, 'answer.md'), SCOPE_NOTE);

      const pending = await answerInTerminal(target, answer);
      expect(pending).toContain('See @answer.md');
      expect(pending).not.toContain(SCOPE_NOTE);
      expect(readFileSync(join(target.projectDir, SOURCE), 'utf8')).toBe(REPAIR);
      expect(
        calls(target)
          .filter((call) => call.kind === 'consult')
          .at(-1)?.prompt,
      ).toContain(formatAttachedText('answer.md', SCOPE_NOTE));
      const replay = await events(target);
      const questions = replay.filter((event) => event.type === 'planner_questions_asked');
      expect(questions).toHaveLength(2);
      expect(questions[1]?.questions[0]?.text).toContain('See @answer.md');
      expect(questions[1]?.questions[0]?.text).not.toContain(SCOPE_NOTE);
      const replies = replay
        .filter((event) => event.type === 'user_message')
        .filter((event) => event.phase === 'escalating');
      const followUp = replies[1];
      const qa = [{ question: FOLLOW_UP, answer: PERMISSION }];
      expect(replies).toHaveLength(2);
      expect(followUp).toMatchObject({ qa });
      expect(followUp?.text).not.toContain(SCOPE_NOTE);
      const log = [];
      for await (const entry of readMessages(session(target))) {
        if (entry.role === 'user' && entry.phase === 'escalating') log.push(entry);
      }
      expect(log[1]).toMatchObject({ text: followUp?.text, qa });
      if (followUp === undefined) throw new Error('The run recorded no follow-up reply');
      const rows = eventRows({
        event: followUp,
        globalIndex: 0,
        expanded: false,
        ctx: {
          width: 120,
          viewportRows: 40,
          streaming: { taskId: null, lines: [], active: false },
        },
      })
        .map(rowText)
        .join('\n');
      expect(rows).toContain(FOLLOW_UP);
      expect(rows).toContain(PERMISSION);
      expect(rows).not.toContain(SCOPE_NOTE);
    },
  );

  it('continues a HEAD queue batch and shows both instructions in the next consult', async () => {
    const target = setup({ followUp: true });
    writeFileSync(join(target.projectDir, 'answer.md'), SCOPE_NOTE);
    await answerInTerminal(target, 'stop');

    const ref = session(target);
    const state = readState(target, ref.sessionId);
    const displayText = 'Read @checks.md.';
    const attachment = formatAttachedText('checks.md', 'Run the original greeting check.');
    const instruction = 'Keep the queue order.';
    saveState(
      ref,
      recordHeadQueueBatch(
        state,
        taskId('T001'),
        [
          queuedUserMessage(
            { ...plainUserMessage(displayText), text: `${displayText}\n\n${attachment}` },
            'implementing',
          ),
          queuedUserMessage(plainUserMessage(instruction), 'implementing'),
        ],
        new Date(state.startedAt),
      ),
    );

    const pending = await answerInTerminal(target, 'follow-up choice', ref.sessionId);
    if (typeof pending !== 'string') throw new Error('The terminal returned no follow-up question');
    expect(pending).toContain(displayText);
    expect(pending).toContain(instruction);
    expect(pending).not.toContain('Run the original greeting check.');
    expect(pending.indexOf(displayText)).toBeLessThan(pending.indexOf(instruction));
    const consult = calls(target)
      .filter((call) => call.kind === 'consult')
      .at(-1)?.prompt;
    expect(consult).toContain(`${displayText}\n\n${attachment}`);
    expect(consult).toContain(instruction);
    expect(readFileSync(join(target.projectDir, SOURCE), 'utf8')).toBe(REPAIR);
  });

  it('continues a stuck-review question saved in the older format and records the selected answer once', async () => {
    const target = setup({ stuckReview: true });
    writeFileSync(join(target.projectDir, SOURCE), REPAIR);
    await answerInTerminal(target, 'stop');

    const ref = session(target);
    const stopped = readState(target, ref.sessionId);
    const pending = stopped.pendingTriage;
    expect(pending?.question?.question).toBe(QUESTION);
    if (!pending?.question) throw new Error('The review saved no question');
    const { question, whyOnlyUserCanAnswer } = pending.question;
    saveState(ref, {
      ...stopped,
      pendingTriage: { ...pending, question: { question, whyOnlyUserCanAnswer } },
    });

    await answerInTerminal(target, 'Enter', ref.sessionId);

    const completed = readState(target, ref.sessionId);
    expect(briefCorrections(completed, taskId('T002'))).toEqual([
      `Question: ${QUESTION}\nAnswer: ${PERMISSION}`,
    ]);
    expect(completed.reviewStatus).toBe('passed');
    expect(calls(target).map((call) => call.kind)).toEqual([
      'plan',
      'build',
      'review',
      'build',
      'review',
      'consult',
      'review',
    ]);
  });
});
