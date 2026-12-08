import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { CODEX_HELP } from '#testing/helpers/arg-vector-help.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  PLAN_ANSWER,
  type StopContinueFixture,
  cli,
  createStopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

function lockfileSetup(root: string): string {
  return `set -e
ROOT="${root}"
WORK="$COMMANDCODE_SCRATCHPAD/lockgen"
rm -rf "$WORK"; mkdir -p "$WORK"
cp "$ROOT/package.json" "$WORK/package.json"
cd "$WORK"`;
}

/** BUILD is a fake Codex CLI whose `exec` call runs `exec`, the source of its body. */
function useCodexBuild(target: StopContinueFixture, exec: string): void {
  mkdirSync(join(target.projectDir, 'node_modules'));
  const home = useTrustHome('package-manager-halt');
  onTestFinished(home.restore);
  seedSignInFile(home.home, 'codex');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  writeFakeNodeCli(
    bin,
    'codex',
    `
const args = process.argv.slice(2);
if (args.includes('--help')) console.log(${JSON.stringify(CODEX_HELP)});
else if (args[0] === '--version') console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
else if (args[0] === 'login') console.log('Logged in using ChatGPT');
else if (args.includes('exec')) {${exec}}
`,
  );
  onTestFinished(activateSafeCliShimPath(bin));
  writeConfig(target.projectDir, {
    ...loadConfig(target.projectDir).config,
    implementer: { kind: 'cli', tool: 'codex', model: 'gpt-5-codex', contextLength: 200_000 },
  });
}

function parseRecords(stdout: string) {
  return stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
}

const PACKAGE_RULE =
  'ran npm install with command_execution. Retry the brief without that command. BUILD cannot install, remove or update packages.';

it.each([
  ['a single install', 'npm install --package-lock-only'],
  ['an install during a checkout change', 'npm install', true],
  [
    'an install after a long lockfile setup',
    `${lockfileSetup('$PWD/.local/state/splitbrief/trees/ab605191500e/2026-12-06-add-a-github-actions-workflow-in-github-workflows-')}
npm install --package-lock-only --ignore-scripts --no-audit --no-fund
ls -la "$WORK"
head -c 600 "$WORK/package-lock.json"`,
  ],
  [
    'an install at the end of a 191-character call',
    `${lockfileSetup('$PWD/examples/github-actions-workflow')}
npm install`,
  ],
])(
  'names the blocked command and retry on the card, stderr and JSON for %s',
  async (_, command, checkoutChanged = false) => {
    const target = createStopContinueFixture(() => '', { builtCli: true });
    onTestFinished(() => cleanupTempDir(target.tmpDir));
    const event = {
      type: 'item.started',
      item: { id: 'install', type: 'command_execution', command },
    };
    useCodexBuild(
      target,
      `
  require('node:fs').readFileSync(0);
  ${checkoutChanged ? `require('node:fs').mkdirSync(${JSON.stringify(join(target.projectDir, 'node_modules', 'fixture-package'))});` : ''}
  console.log(${JSON.stringify(JSON.stringify(event))});
`,
    );

    const halted = await cli(target, ['start', 'smoke'], { json: true, timeoutMs: 60_000 });
    expect(halted.exitCode, halted.stderr).toBe(1);
    const records = parseRecords(halted.stdout);
    const evidence = checkoutChanged
      ? `${PACKAGE_RULE} Your checkout changed during the call (node_modules).`
      : PACKAGE_RULE;
    const message = `T001 left the isolation directory · OpenAI Codex CLI ${evidence}`;
    expect.soft(records).toContainEqual({
      type: 'event',
      data: expect.objectContaining({ type: 'implementer_generate_failed', error: evidence }),
    });
    expect.soft(records.find((record) => record.type === 'recovery_required')).toMatchObject({
      reason: 'implementer-left-isolation',
      recommendedAction: 'retry-same-worker',
      message,
    });
    expect.soft(halted.stderr).toContain(message);

    const { screen } = await openHaltedRun(target, { heading: 'Seat down' });
    onTestFinished(async () => {
      screen.unmount();
      await settleOpenedRuns();
    });
    const frame = acrossNoticeEdges(stripAnsiStyles(screen.lastFrame()));
    const card = frame.split('Seat down · T001 left the isolation directory')[1];
    expect(card).toContain(`OpenAI Codex CLI ${evidence}`);
  },
);

it('tells PLAN that BUILD cannot install, and halts on a brief that orders an install', async () => {
  const install = 'npm install --save-dev --package-lock-only @types/node@^22';
  const plan = {
    result: {
      ...PLAN_ANSWER.result,
      tasks: PLAN_ANSWER.result.tasks.map((task) => ({
        ...task,
        steps: [`At the repo root, run \`${install}\`.`, ...task.steps],
      })),
    },
  };
  const planPromptPath = (tmpDir: string) => join(tmpDir, 'plan-prompt.txt');
  const target = createStopContinueFixture(() => '', {
    builtCli: true,
    consult: (tmpDir) => `(prompt) => {
  if (!prompt.includes('You are the planner.')) return undefined;
  fs.writeFileSync(${JSON.stringify(planPromptPath(tmpDir))}, prompt);
  return ${JSON.stringify(JSON.stringify(plan))};
}`,
  });
  onTestFinished(() => cleanupTempDir(target.tmpDir));
  useCodexBuild(
    target,
    `
  const brief = require('node:fs').readFileSync(0, 'utf8');
  const command = brief.match(/npm install[^\`]*/)?.[0] ?? 'no install in the brief';
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'install', type: 'command_execution', command } }));
`,
  );

  const halted = await cli(target, ['start', 'smoke'], { json: true, timeoutMs: 60_000 });
  expect(halted.exitCode, halted.stderr).toBe(1);
  expect
    .soft(readFileSync(planPromptPath(target.tmpDir), 'utf8'))
    .toContain(
      '- BUILD cannot run a package-manager install, ci, add, remove or update (npm, pnpm, yarn, bun), and SPLITBRIEF stops the brief at that command. Never order one in a task, not even with `--package-lock-only` to write a lockfile.',
    );
  const message = `T001 left the isolation directory · OpenAI Codex CLI ${PACKAGE_RULE}`;
  expect
    .soft(parseRecords(halted.stdout).find((record) => record.type === 'recovery_required'))
    .toMatchObject({
      reason: 'implementer-left-isolation',
      recommendedAction: 'retry-same-worker',
      message,
    });
  expect.soft(halted.stderr).toContain(message);

  const { screen } = await openHaltedRun(target, { heading: 'Seat down' });
  onTestFinished(async () => {
    screen.unmount();
    await settleOpenedRuns();
  });
  const frame = acrossNoticeEdges(stripAnsiStyles(screen.lastFrame()));
  expect(frame.split('Seat down · T001 left the isolation directory')[1]).toContain(
    `OpenAI Codex CLI ${PACKAGE_RULE}`,
  );
});
