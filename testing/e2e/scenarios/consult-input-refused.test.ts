import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { guidanceConsult, passingVerdict } from '#testing/helpers/typed-planner.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  installPlannerClaude,
  type PlanSeatCall,
  type PlanSeatRefusal,
  REFUSED_CHARS,
} from '../helpers/claude-plan-seat.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { transcriptText } from '../helpers/transcript-text.js';

const GENERATED_FILE = 'src/generated.json';

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;
let trustHome: ReturnType<typeof useTrustHome> | undefined;

beforeEach(() => {
  trustHome = useTrustHome('e2e-consult-refused-home');
});

afterEach(() => {
  vi.unstubAllEnvs();
  restorePath?.();
  trustHome?.restore();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
  trustHome = undefined;
});

const GREET = 'src/greet.mjs';
const GREET_TEST = 'src/greet.test.mjs';
const greeting = makeTaskSpec({
  id: 'T001',
  title: 'Add the greeting',
  intent: 'Return a greeting.',
  criteria: ['C1'],
  suggestedFiles: [GREET, GREET_TEST, GENERATED_FILE],
  checks: [{ id: 'T001-K1', kind: 'test', value: GREET_TEST }],
});
const plan = {
  result: makePlanProposal({
    summary: 'Add one tested greeting and its generated data.',
    decisions: [],
    criteria: [{ id: 'C1', text: 'greet returns hello.', checkIds: ['T001-K1'] }],
    tasks: [greeting],
  }),
};
const FILES = {
  [GREET_TEST]:
    "import { strict as assert } from 'node:assert';\nimport { greet } from './greet.mjs';\nassert.equal(greet(), 'hello');\n",
  [GREET]: "export const greet = () => 'hello';\n",
};

/**
 * The first attempt and its retry each write a new 3 MB generated file and the test but not
 * the greeting, so the brief's test fails twice and PLAN is consulted. Every later attempt writes
 * the greeting too.
 */
function implementerScript(attempts: string): string {
  return `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
const attempt = existsSync(${JSON.stringify(attempts)}) ? readFileSync(${JSON.stringify(attempts)}, 'utf8').length : 0;
appendFileSync(${JSON.stringify(attempts)}, 'x');
mkdirSync('src', { recursive: true });
const rows = Array.from({ length: 40000 }, (_, i) => '  "row-' + attempt + '-' + i + '-' + 'x'.repeat(60) + '"');
writeFileSync(${JSON.stringify(GENERATED_FILE)}, '[\\n' + rows.join(',\\n') + '\\n]\\n');
writeFileSync(${JSON.stringify(GREET_TEST)}, ${JSON.stringify(FILES[GREET_TEST])});
if (attempt > 1) writeFileSync(${JSON.stringify(GREET)}, ${JSON.stringify(FILES[GREET])});
`;
}

const answers = {
  plan,
  review: passingVerdict({ kind: 'final', taskIds: [greeting.id], criterionIds: ['C1'] }),
  consult: guidanceConsult('Write the greeting as the brief says.'),
};

/** The thread the plan call opens. Codex no longer has it when the consult resumes it. */
const EXPIRED_THREAD = 'expired-plan-thread';

/**
 * Codex as the PLAN seat: the plan call opens `EXPIRED_THREAD`, and every other call that resumes
 * nothing opens `fresh-thread`. A call that resumes `EXPIRED_THREAD` fails the way codex-cli
 * failed live on a lost thread: the error line on stderr, and exit 1. Each call is logged to
 * `calls` in the shape of `PlanSeatCall`.
 */
function installPlannerCodex(binDir: string, calls: string): void {
  writeFakeNodeCli(
    binDir,
    'codex',
    `const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected codex invocation: ' + args.join(' '));
const prompt = readFileSync(0, 'utf8');
const resumed = args.includes('resume') ? args[args.length - 2] : null;
const kind = /^# (Final|Task) Implementation Review$/m.test(prompt)
  ? 'review'
  : /^# Consult (on a failing task|continued)$/m.test(prompt)
    ? 'consult'
    : /^(Summarize this conversation|You have a previous structured summary)/.test(prompt)
      ? 'summary'
      : 'plan';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ kind, args, resumed, length: prompt.length, prompt }) + '\\n');
if (resumed === ${JSON.stringify(EXPIRED_THREAD)}) {
  console.error('Error: thread/resume: thread/resume failed: no rollout found for thread id ' + resumed + ' (code -32600)');
  process.exit(1);
}
const answers = ${JSON.stringify(answers)};
const emit = (entry) => console.log(JSON.stringify(entry));
emit({ type: 'thread.started', thread_id: resumed ?? (kind === 'plan' ? ${JSON.stringify(EXPIRED_THREAD)} : 'fresh-thread') });
emit({ type: 'item.completed', item: { type: 'agent_message', text: kind === 'summary' ? 'Summary complete' : JSON.stringify(answers[kind]) } });
emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });`,
  );
}

/** The PLAN seat of a run: its tool, its sign-in file and the fake tool that answers it. */
type PlanSeat = {
  tool: 'claude-code' | 'codex';
  model: string;
  signIn: readonly [folder: string, file: string];
  install: (binDir: string, calls: string) => void;
};

const claudeSeat = (refusal: PlanSeatRefusal): PlanSeat => ({
  tool: 'claude-code',
  model: 'sonnet',
  signIn: ['.claude', '.credentials.json'],
  install: (binDir, calls) => installPlannerClaude(binDir, calls, { ...answers, refusal }),
});

const codexSeat: PlanSeat = {
  tool: 'codex',
  model: 'gpt-5-codex',
  signIn: ['.codex', 'auth.json'],
  install: installPlannerCodex,
};

async function runWithPlanner(seat: PlanSeat) {
  fixture = createStopContinueFixture(
    (projectDir) => implementerScript(join(projectDir, '..', 'attempts')),
    { isolation: 'worktree' },
  );
  const target = fixture;
  const home = trustHome?.home;
  if (home === undefined) throw new Error('the trust home is not set up');
  const [signInFolder, signInFile] = seat.signIn;
  mkdirSync(join(home, signInFolder), { recursive: true });
  writeFileSync(join(home, signInFolder, signInFile), '{"fixture":true}\n');
  const binDir = join(target.tmpDir, 'bin');
  mkdirSync(binDir);
  const callsPath = join(target.tmpDir, 'planner-calls.jsonl');
  seat.install(binDir, callsPath);
  restorePath = activateSafeCliShimPath(binDir);

  const config = loadConfig(target.projectDir).config;
  writeConfig(target.projectDir, {
    ...config,
    planner: { kind: 'cli', tool: seat.tool, model: seat.model },
    validation: { ...config.validation, testCommand: 'node --test' },
    // The brief's own checks run after each attempt only on the per-task review cadence.
    workflow: { ...config.workflow, review: 'task' },
  });
  const tools = await detectAvailableCliTools({
    projectDir: target.projectDir,
    tools: [seat.tool],
  });
  expect(
    detectionPresentation(tools[0])?.diagnostic.state,
    JSON.stringify(detectionPresentation(tools[0])?.diagnostic),
  ).toBe('ready');
  await rememberDetectedTools(target.projectDir, tools);
  const offline = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new Error('Network disabled in consult refusal E2E'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);

  const run = await cli(target, ['start', 'smoke'], { timeoutMs: 150_000 });
  const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
  if (sessionId === undefined) throw new Error(`the run left no session: ${run.stderr}`);
  const calls = existsSync(callsPath)
    ? readFileSync(callsPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const { prompt, ...call } = JSON.parse(line) as PlanSeatCall;
          return { ...call, namesGenerated: prompt.includes(GENERATED_FILE) };
        })
    : [];
  return {
    run,
    state: readState(target, sessionId),
    calls,
    ref: { projectDir: target.projectDir, sessionId },
  };
}

describe('e2e: the planner tool refuses a consult as too long', { timeout: 240_000 }, () => {
  it('sends a consult after a 3 MB change under the limit, names the generated file, and the run becomes ready to apply', async () => {
    const { run, state, calls } = await runWithPlanner(claudeSeat('oversized'));

    const consults = calls.filter((call) => call.kind === 'consult');
    expect(consults.length, JSON.stringify(calls)).toBeGreaterThan(0);
    for (const consult of consults) {
      expect(consult, JSON.stringify(consults)).toMatchObject({ namesGenerated: true });
      expect(consult.length).toBeLessThan(REFUSED_CHARS);
    }
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' })).toEqual({
      kind: 'ready-to-apply',
      override: false,
    });
  });

  it('asks again on a fresh session when the tool refuses the resumed planning thread, and the run continues', async () => {
    const { run, state, calls, ref } = await runWithPlanner(claudeSeat('planner-session'));

    const refusedAt = calls.findIndex(
      (call) => call.kind === 'consult' && call.resumed === 'planner-session',
    );
    expect(refusedAt, JSON.stringify(calls)).toBeGreaterThan(-1);
    expect(calls[refusedAt + 1]).toMatchObject({ kind: 'consult', resumed: null });
    expect(calls.slice(refusedAt + 1).map((call) => call.resumed)).not.toContain('planner-session');
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' })).toEqual({
      kind: 'ready-to-apply',
      override: false,
    });
    expect(run.stderr).not.toContain('refused the session as too long');
    const { events } = await readRunEvents(ref);
    expect(
      events
        .filter((event) => 'code' in event && event.code === 'planner_session_refused')
        .map((event) => event.type),
    ).toEqual(['debug']);
    const transcript = transcriptText(events);
    expect(transcript).not.toContain('refused the session as too long');
    // The refused first call leaves no red Err row and no err count: the run asked again.
    expect(transcript).not.toContain('Prompt is too long');
    expect(transcript).not.toMatch(/PLAN activity.*\d+ err/);
  });

  it('halts without Try again when the tool refuses every consult', async () => {
    const { run, state, calls } = await runWithPlanner(claudeSeat('every-consult'));

    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(1);
    const issue = state.pendingRecovery;
    expect(issue?.reason, JSON.stringify({ issue, calls })).toBe('planner-call-failed');
    expect(issue?.availableActions).not.toContain('retry-same-worker');
    expect(issue?.details).toContainEqual(expect.stringContaining('A retry sends the same prompt'));
  });
});

describe('e2e: the planner thread expired before a consult', { timeout: 240_000 }, () => {
  it('asks again on a fresh thread, and the PLAN activity shows no warning and no error of the first call', async () => {
    const { run, state, calls, ref } = await runWithPlanner(codexSeat);

    const expiredAt = calls.findIndex(
      (call) => call.kind === 'consult' && call.resumed === EXPIRED_THREAD,
    );
    expect(expiredAt, JSON.stringify(calls)).toBeGreaterThan(-1);
    expect(calls[expiredAt + 1]).toMatchObject({ kind: 'consult', resumed: null });
    expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(deriveRunStatus({ reviewNone: false, state, liveness: 'not-alive' })).toEqual({
      kind: 'ready-to-apply',
      override: false,
    });
    const { events } = await readRunEvents(ref);
    expect(
      events
        .filter((event) => 'code' in event && event.code === 'planner_session_expired')
        .map((event) => event.type),
    ).toEqual(['debug']);
    const transcript = transcriptText(events);
    // The run asked again: the lost thread leaves no Warn row, no Err row and no count of them.
    expect(transcript).not.toContain('no rollout found');
    expect(transcript).not.toMatch(/PLAN activity.*\d+ (warn|err)/);
  });
});
