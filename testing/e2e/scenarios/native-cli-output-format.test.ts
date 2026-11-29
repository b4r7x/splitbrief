import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prependPath, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { openClosedRun } from '../helpers/closed-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const ANSWER = 'The greeting now keeps its final newline.';
const FORMAT = ['--implementer-output-format', 'jsonl'];
const START = ['start', 'Add a greeting', '--allow-unverified-auth'];
const WRITES = `
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`;

function setup(isolation: 'none' | 'worktree', command = false) {
  const target = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
${WRITES}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(ANSWER)} } }));
`,
    { isolation, builtCli: true },
  );
  const home = createTrustHome('native-cli-output-format');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restorePath = prependPath(bin);
  onTestFinished(() => {
    restorePath();
    home.restore();
    cleanupTempDir(target.tmpDir);
  });

  mkdirSync(join(home.home, '.copilot'));
  writeFileSync(join(home.home, '.copilot', 'config.json'), '{}\n');
  const calls = join(target.tmpDir, 'native-calls');
  const hold = join(target.tmpDir, 'hold-first-call');
  writeFakeNodeCli(
    bin,
    'copilot',
    `const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(`copilot ${CLI_TOOL_CATALOG.copilot.compatibility.testedVersion}`)});
  process.exit(0);
}
if (process.argv.includes('--help')) process.exit(0);
if (!process.argv.includes('--allow-all')) process.exit(2);
readFileSync(0);
appendFileSync(${JSON.stringify(calls)}, process.cwd() + '\\n');
if (existsSync(${JSON.stringify(hold)})) {
  setInterval(() => {}, 1000);
} else {
  ${WRITES}
  console.log(JSON.stringify({ type: 'assistant.message', data: { text: ${JSON.stringify(ANSWER)} } }));
}
`,
  );

  const config = loadConfig(target.projectDir).config;
  writeConfig(target.projectDir, {
    ...config,
    reviewer: 'none',
    implementer: command
      ? config.implementer
      : { kind: 'cli', tool: 'copilot', contextLength: 200_000 },
  });
  return { target, calls, hold, home: home.home, bin };
}

function savedSession(target: ReturnType<typeof setup>['target']) {
  const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
  if (sessionId === undefined) throw new Error('Expected a saved run');
  return sessionId;
}

async function expectAnswer(target: ReturnType<typeof setup>['target']) {
  const sessionId = savedSession(target);
  const { events } = await readRunEvents({ projectDir: target.projectDir, sessionId });
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'planner_text', role: 'implementer', text: ANSWER }),
  );
}

it('refuses a format flag when REVIEW is disabled', async () => {
  const { target, calls } = setup('none');
  const refused = await cli(target, [...START, '--reviewer-output-format', 'jsonl'], {
    timeoutMs: 45_000,
  });
  expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
  expect(refused.stderr).toMatch(/--reviewer-output-format.+REVIEW is set to None.+Remove/i);
  expect(existsSync(calls)).toBe(false);
  expect(existsSync(sessionsRoot(target.projectDir))).toBe(false);
});

it('reports both native CLI format refusals in the selected output mode before spawn', async () => {
  const { target, calls, bin } = setup('worktree');
  writeFakeNodeCli(
    bin,
    'codex',
    `if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(`codex-cli ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}`)});
} else if (!process.argv.includes('--help')) {
  require('node:fs').appendFileSync(${JSON.stringify(calls)}, 'codex\\n');
}`,
  );
  const message = /--implementer-output-format.+only applies to shell and agent runners.+Remove/i;
  for (const tool of ['codex', 'copilot']) {
    const args = [...START, '--implementer', tool, ...FORMAT];
    const refused = await cli(target, args, { json: true, timeoutMs: 45_000 });
    expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
    expect
      .soft(
        refused.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
        tool,
      )
      .toEqual([{ type: 'error', message: expect.stringMatching(message) }]);
    const plain = await cli(target, args, { timeoutMs: 45_000 });
    expect(plain.exitCode, plain.stdout + plain.stderr).toBe(1);
    expect(plain.stderr).toMatch(message);
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(sessionsRoot(target.projectDir))).toBe(false);
  }
  const corrected = await cli(target, START, { json: true, timeoutMs: 45_000 });
  expect(corrected.exitCode, corrected.stdout + corrected.stderr).toBe(0);
  expect(corrected.stdout).toContain(ANSWER);
  await expectAnswer(target);
});

it('shows the native BUILD answer when a plain checkout run is opened in the saved-run viewer', async () => {
  const { target, home, bin } = setup('none');
  const corrected = await cli(target, START, { timeoutMs: 45_000 });
  expect(corrected.exitCode, corrected.stdout + corrected.stderr).toBe(0);
  expect(corrected.stdout).toContain('task T001: done');
  await openClosedRun(
    {
      argv: ['dist/cli.js', '--project', target.projectDir],
      env: { ...safeChildEnvironment(home, [bin]), XDG_STATE_HOME: target.stateHome },
      viewport: { cols: 120, rows: 36 },
      settledText: 'Run closed',
    },
    async ({ waitForText }) => waitForText(ANSWER),
  );
});

it('refuses the incompatible setting on resume and shows the native BUILD answer after correction', async () => {
  const { target, calls, hold } = setup('worktree');
  writeFileSync(hold, '');
  let group: number | undefined;
  const started = cli(target, START, {
    timeoutMs: 45_000,
    onSpawn: (pid) => {
      group = pid;
    },
  });
  await vi.waitFor(() => expect(existsSync(calls)).toBe(true), { timeout: 30_000 });
  if (group === undefined) throw new Error('Expected a running CLI child');
  process.kill(-group, 'SIGINT');
  const parked = await started;
  expect(parked.exitCode, parked.stderr).toBe(130);
  expect(parked.stderr).toContain('stopped. Continue with:');
  const sessionId = savedSession(target);

  const firstCall = readFileSync(calls, 'utf8');
  unlinkSync(hold);
  const resume = ['resume', sessionId, '--allow-unverified-auth'];
  const refused = await cli(target, [...resume, ...FORMAT], { json: true, timeoutMs: 45_000 });
  expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
  expect(refused.stderr).toMatch(/--implementer-output-format.+Remove/i);
  expect(readFileSync(calls, 'utf8')).toBe(firstCall);

  const corrected = await cli(target, resume, { json: true, timeoutMs: 45_000 });
  expect(corrected.exitCode, corrected.stdout + corrected.stderr).toBe(0);
  expect(corrected.stdout).toContain(ANSWER);
  await expectAnswer(target);
});

it('keeps the same flag for an agent command and parses its JSONL answer', async () => {
  const { target, calls } = setup('none', true);
  const result = await cli(target, [...START, ...FORMAT], { json: true, timeoutMs: 45_000 });
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(existsSync(calls)).toBe(false);
  await expectAnswer(target);
});
