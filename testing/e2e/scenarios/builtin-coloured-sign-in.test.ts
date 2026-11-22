import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const COLOURED_SIGN_IN = 'Please run /lo\u001b[31mgin\u001b[0m';
const SIGN_IN = 'Please run /login';

const REVIEW_ANSWER = passingVerdict({
  kind: 'final',
  taskIds: PLAN_ANSWER.result.tasks.map((task) => task.id),
  criterionIds: PLAN_ANSWER.result.criteria.map((criterion) => criterion.id),
});

const seats = [
  { seat: 'PLAN', configKey: 'planner', isolation: 'worktree', json: false },
  { seat: 'BUILD', configKey: 'implementer', isolation: 'none', json: true },
  { seat: 'REVIEW', configKey: 'reviewer', isolation: 'none', json: false },
] as const;
const refusals = [
  { style: 'plain', stderr: SIGN_IN },
  { style: 'coloured', stderr: COLOURED_SIGN_IN },
] as const;

async function startRefusal(
  row: (typeof seats)[number],
  refusal: string,
  registerCleanup: (cleanup: () => void) => void,
) {
  const writes = `
fs.mkdirSync('src', { recursive: true });
fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`;
  const fixture = createStopContinueFixture(
    () =>
      `import fs from 'node:fs';\nfor await (const chunk of process.stdin) void chunk;\n${writes}`,
    { isolation: row.isolation },
  );
  const home = createTrustHome('builtin-coloured-sign-in');
  const tmp = realpathSync(fixture.tmpDir);
  const bin = join(tmp, 'bin');
  const recovered = join(tmp, 'signed-in-again');
  const calls = join(tmp, 'codex-calls');
  const offline = join(tmp, 'offline.mjs');
  mkdirSync(join(home.home, '.codex'), { recursive: true });
  writeFileSync(join(home.home, '.codex', 'auth.json'), '{"fixture":true}\n');
  mkdirSync(bin);
  const restorePath = activateSafeCliShimPath(bin);
  registerCleanup(() => {
    vi.unstubAllEnvs();
    restorePath();
    home.restore();
    cleanupTempDir(fixture.tmpDir);
  });
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);

  const answer =
    row.seat === 'PLAN'
      ? JSON.stringify(PLAN_ANSWER)
      : row.seat === 'REVIEW'
        ? JSON.stringify(REVIEW_ANSWER)
        : 'Greeting complete.';
  writeFakeNodeCli(
    bin,
    'codex',
    `const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected Codex invocation: ' + args.join(' '));
fs.readFileSync(0);
fs.appendFileSync(${JSON.stringify(calls)}, process.cwd() + '\\n');
if (!fs.existsSync(${JSON.stringify(recovered)})) {
  fs.writeSync(2, ${JSON.stringify(refusal)});
  process.exit(1);
}
${row.seat === 'BUILD' ? writes : ''}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(answer)} } }));
console.log(JSON.stringify({ type: 'turn.completed' }));`,
  );
  const config = loadConfig(fixture.projectDir).config;
  writeConfig(fixture.projectDir, {
    ...config,
    reviewer: 'none',
    [row.configKey]: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', contextLength: 200_000 },
  });
  const tools = await detectAvailableCliTools({ projectDir: fixture.projectDir, tools: ['codex'] });
  expect(tools.map((tool) => detectionPresentation(tool).diagnostic.state)).toEqual(['ready']);

  const runCli = (args: readonly string[]) =>
    spawnCli({
      args: [
        'dist/cli.js',
        ...args,
        row.json ? '--json' : '--plain',
        '--allow-repo-runners',
        '--project',
        fixture.projectDir,
      ],
      stateHome: fixture.stateHome,
      timeoutMs: 60_000,
      reapProjectDir: fixture.projectDir,
    });
  const halted = await runCli(['start', 'Add a greeting helper']);
  const output = `${halted.stdout}\n${halted.stderr}`;
  const sessionId = readActive(fixture.projectDir);
  if (sessionId === null) throw new Error(output);
  const ref = { projectDir: fixture.projectDir, sessionId };
  return { fixture, recovered, calls, runCli, halted, ref };
}

function expectDiagnostic(stderr: string) {
  expect(stderr.split('\n').filter((line) => line.includes(SIGN_IN))).toEqual([
    `OpenAI Codex CLI reported: ${SIGN_IN}`,
  ]);
}

function expectJsonRecovery(stdout: string) {
  const records = stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  expect(records.filter((record) => record.type === 'recovery_required')).toEqual([
    expect.objectContaining({
      halt: 'seat-down',
      reason: 'runner-unauthenticated',
      providerMessage: SIGN_IN,
    }),
  ]);
}

describe.each(seats)('$seat sign-out', (seat) => {
  describe.each(refusals)('$style refusal', ({ stderr }) => {
    let run: Awaited<ReturnType<typeof startRefusal>>;
    let cleanup: (() => void) | undefined;

    beforeAll(async () => {
      run = await startRefusal(seat, stderr, (fn) => {
        cleanup = fn;
      });
    }, 90_000);

    afterAll(() => cleanup?.());

    it('prints the tool diagnostic once at the initial halt', async () => {
      const { halted, ref, calls, fixture } = run;
      const output = `${halted.stdout}\n${halted.stderr}`;
      expect(halted.exitCode, output).toBe(1);
      expect(loadState(ref)?.pendingRecovery, output).toMatchObject({
        reason: 'runner-unauthenticated',
        status: 'awaiting-user',
        seat: seat.seat.toLowerCase(),
        facts: { providerMessage: SIGN_IN },
      });
      expect(halted.stderr).toContain(
        'Seat down (runner-unauthenticated): Signed out of OpenAI Codex CLI',
      );
      if (seat.json) expectJsonRecovery(halted.stdout);
      const { events } = await readRunEvents(ref);
      const eventTypes = events.map((event) => event.type);
      expect(eventTypes).not.toContain('seat_retry');
      expect(eventTypes).not.toContain('task_escalating');
      const callDirs = readFileSync(calls, 'utf8').trim().split('\n');
      expect(callDirs).toHaveLength(1);
      const [runDir] = callDirs;
      expect(runDir === realpathSync(fixture.projectDir)).toBe(seat.isolation === 'none');
      expectDiagnostic(halted.stderr);
    });

    it('prints the saved diagnostic once and continues after sign-in', async () => {
      const { fixture, recovered, calls, runCli, halted, ref } = run;
      const observed = await runCli(['continue', ref.sessionId]);
      expect(observed.exitCode, `${observed.stdout}\n${observed.stderr}`).toBe(1);
      expect(observed.stderr).toContain(
        'Seat down (runner-unauthenticated): Signed out of OpenAI Codex CLI',
      );
      if (seat.json) expectJsonRecovery(observed.stdout);
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
      expectDiagnostic(observed.stderr);

      const { screen } = await openHaltedRun(fixture, { heading: 'Signed out', cliOutput: halted });
      try {
        expect(stripAnsiStyles(screen.lastFrame())).toContain(SIGN_IN);
      } finally {
        screen.unmount();
        await settleOpenedRuns();
      }

      writeFileSync(recovered, '');
      const continued = await runCli(['continue', ref.sessionId, '--action', 'retry']);
      expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(0);
      expect(loadState(ref)).toMatchObject({ phase: 'complete' });
      expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(2);
    });
  });
});
