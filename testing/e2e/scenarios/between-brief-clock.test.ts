import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { guidanceConsult } from '#testing/helpers/typed-planner.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { readSteeringLog, STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const VIEWPORT = { cols: 120, rows: 40 };
const START = 1_784_000_000_000;
const FIRST_FILE = 'src/greet.test.mjs';
const NEXT_FILE = 'src/farewell.test.mjs';

const plan = makePlanProposal({
  summary: 'Add a greeting and a farewell.',
  decisions: [],
  criteria: [
    { id: 'C1', text: 'The greeting returns hello.', checkIds: ['T001-K1'] },
    { id: 'C2', text: 'The farewell returns goodbye.', checkIds: ['T002-K1'] },
  ],
  tasks: [
    makeTaskSpec({
      title: 'Add a greeting',
      suggestedFiles: [FIRST_FILE],
      checks: [{ id: 'T001-K1', kind: 'test', value: FIRST_FILE }],
    }),
    makeTaskSpec({
      id: 'T002',
      title: 'Add a farewell',
      intent: 'Return a farewell for a name',
      criteria: ['C2'],
      suggestedFiles: [NEXT_FILE],
      checks: [{ id: 'T002-K1', kind: 'test', value: NEXT_FILE }],
      dependsOn: ['T001'],
    }),
  ],
});

function planner(release: string): string {
  return `import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
if (prompt.includes('# Consult on a failing task')) {
  while (!existsSync(${JSON.stringify(release)})) await delay(25);
  process.stdout.write(${JSON.stringify(JSON.stringify(guidanceConsult('Make the farewell check pass.')))});
} else {
  process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
}
`;
}

function implementer(projectDir: string): string {
  const root = dirname(projectDir);
  return `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
for await (const chunk of process.stdin) void chunk;
const next = existsSync(${JSON.stringify(FIRST_FILE)});
const retry = next && existsSync(${JSON.stringify(join(root, 'finish-consult'))});
mkdirSync('src', { recursive: true });
writeFileSync(
  next ? ${JSON.stringify(NEXT_FILE)} : ${JSON.stringify(FIRST_FILE)},
  next
    ? 'export const farewell = () => "goodbye";' + (retry ? '' : 'throw new Error("Farewell check failed");')
    : 'export const greet = () => "hello";'
);
if (retry) writeFileSync(${JSON.stringify(join(root, 'retry-started'))}, '');
const release = retry ? ${JSON.stringify(join(root, 'finish-retry'))}
  : next ? ${JSON.stringify(join(root, 'finish-next'))}
  : ${JSON.stringify(join(root, 'finish-first'))};
while (!existsSync(release)) await delay(25);
`;
}

it('drops the completed brief clock and times the next brief and its consult separately', async () => {
  const target = createStopContinueFixture(implementer, { isolation: 'none' });
  const { tmpDir, projectDir, stateHome } = target;
  const home = useTrustHome('between-brief-clock');
  const between = join(tmpDir, 'before-T002');
  const release = join(tmpDir, 'start-T002');
  const firstTick = join(tmpDir, 'first-tick');
  const nextTick = join(tmpDir, 'next-tick');
  const consultTick = join(tmpDir, 'consult-tick');
  const finishConsult = join(tmpDir, 'finish-consult');
  const hook = join(tmpDir, 'hold-before-T002.mjs');
  const preload = join(tmpDir, 'clock.mjs');
  try {
    writeFileSync(join(projectDir, 'tools', 'planner.mjs'), planner(finishConsult));
    writeFileSync(
      hook,
      `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === 'T002') {
  writeFileSync(${JSON.stringify(between)}, '');
  while (!existsSync(${JSON.stringify(release)})) await delay(25);
}
`,
    );
    writeFileSync(
      preload,
      `import { existsSync } from 'node:fs';
Date.now = () => ${START} + (
  existsSync(${JSON.stringify(consultTick)}) ? 4_750_000 :
  existsSync(${JSON.stringify(nextTick)}) ? 4_745_000 :
  existsSync(${JSON.stringify(between)}) ? 4_738_000 :
  existsSync(${JSON.stringify(firstTick)}) ? 12_000 : 0
);
globalThis.fetch = async () => { throw new Error('Network disabled'); };
`,
    );
    const config = loadConfig(projectDir).config;
    const configured: Config = {
      ...config,
      reviewer: 'none',
      validation: { ...config.validation, testCommand: 'node --test' },
      hooks: {
        pre_task: [
          {
            command: 'node',
            args: [hook, `\${event.taskId}`],
            timeout_ms: 60_000,
            on_failure: 'block',
          },
        ],
      },
    };
    writeConfig(projectDir, configured);
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home),
      XDG_STATE_HOME: stateHome,
    };
    await trustDeclaredRunners({ projectDir, config: configured, pathEnv: env.PATH ?? '' });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          preload,
          'dist/cli.js',
          'start',
          'Add a greeting and a farewell',
          '--allow-repo-runners',
          '--allow-hooks',
          '--project',
          projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
        },
      },
      async (child) => {
        const terminal = new XtermHeadless.Terminal({
          ...VIEWPORT,
          allowProposedApi: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const exit = Promise.withResolvers<PtyExitEvent>();
        const exitListener = child.onExit(exit.resolve);
        const dataListener = child.onData((data) => terminal.write(data));
        const replyListener = forwardTerminalReplies(terminal, child);
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const byline = () => screen().split('\n').at(-1)?.trim() ?? '';
        const started = () => {
          const sessionId = readActive(projectDir);
          if (sessionId === null) return [];
          return readSteeringLog(projectDir, sessionId).flatMap((entry) =>
            entry.kind === 'event' && entry.type === 'task_started' ? [entry.taskId] : [],
          );
        };
        try {
          await expect.poll(started, STEERING_WAIT).toEqual(['T001']);
          writeFileSync(firstTick, '');
          await expect.poll(byline, STEERING_WAIT).toMatch(/Implementing…\s+0:12/u);
          writeFileSync(join(tmpDir, 'finish-first'), '');

          await expect.poll(() => existsSync(between), STEERING_WAIT).toBe(true);
          await expect.poll(screen, STEERING_WAIT).toContain('Message BUILD on T002');
          expect(started()).toEqual(['T001']);
          await expect.poll(byline, { timeout: 5_000 }).toMatch(/Implementing…$/u);

          writeFileSync(release, '');
          await expect.poll(started, STEERING_WAIT).toEqual(['T001', 'T002']);
          await expect.poll(byline, STEERING_WAIT).toMatch(/Implementing…\s+0:00/u);
          writeFileSync(nextTick, '');
          await expect.poll(byline, STEERING_WAIT).toMatch(/Implementing…\s+0:07/u);
          writeFileSync(join(tmpDir, 'finish-next'), '');

          await expect.poll(byline, { timeout: 10_000 }).toMatch(/Answering the consult…\s+0:00/u);
          writeFileSync(consultTick, '');
          await expect.poll(byline, STEERING_WAIT).toMatch(/Answering the consult…\s+0:05/u);
          writeFileSync(finishConsult, '');
          await expect
            .poll(() => existsSync(join(tmpDir, 'retry-started')), STEERING_WAIT)
            .toBe(true);
          await expect.poll(byline, STEERING_WAIT).toMatch(/\s+0:12$/u);
          writeFileSync(join(tmpDir, 'finish-retry'), '');
        } catch (cause) {
          throw new Error(screen(), { cause });
        } finally {
          await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(projectDir);
          replyListener.dispose();
          dataListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      },
    );
  } finally {
    home.restore();
    cleanupTempDir(tmpDir);
  }
});
