import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 45_000, interval: 20 };
const FIRST_FILE = 'src/greet.test.mjs';
const NEXT_FILE = 'src/farewell.test.mjs';
const WORDS = 'keep the farewell short';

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

const PLANNER = `const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const ids = (label) => {
  const value = new RegExp('^' + label + ' (.+)$', 'm').exec(prompt)?.[1]?.trim() ?? 'none';
  return value === '' || value === 'none' ? [] : value.split(',').map((id) => id.trim()).filter(Boolean);
};
if (prompt.includes('Implementation Review')) {
  process.stdout.write(JSON.stringify({
    tasks: ids('Task ids:').map((id) => ({ id, plan: 'met', note: '' })),
    criteria: ids('Criterion ids:').map((id) => ({ id, status: 'pass', evidence: '' })),
    findings: [], fixTasks: [], rejected: [], ask: null,
  }));
} else {
  process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
}
`;

/** Keeps the prompt of each call as `prompt-<n>.txt` under `root`. */
function implementer(root: string): string {
  return `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const calls = ${JSON.stringify(join(root, 'calls.txt'))};
const n = (existsSync(calls) ? readFileSync(calls, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;
appendFileSync(calls, 'implement\\n');
writeFileSync(${JSON.stringify(root)} + '/prompt-' + n + '.txt', Buffer.concat(chunks).toString('utf8'));
const next = existsSync(${JSON.stringify(FIRST_FILE)});
mkdirSync('src', { recursive: true });
writeFileSync(
  next ? ${JSON.stringify(NEXT_FILE)} : ${JSON.stringify(FIRST_FILE)},
  next ? 'export const farewell = () => "goodbye";' : 'export const greet = () => "hello";',
);
`;
}

// With a task review after each brief, T001's review passed before the pre_task hook holds T002:
// no review is due, so BUILD reads the message when T002's first call starts.
it('a message queued after a passing task review, while a pre_task hook holds the next brief, goes to BUILD in every surface', {
  timeout: 200_000,
}, async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const { tmpDir, projectDir, stateHome } = target;
  const home = createTrustHome('task-review-hook-queued-words');
  const hook = join(tmpDir, 'hold-before-T002.mjs');
  const offline = join(tmpDir, 'offline.mjs');
  try {
    writeFileSync(join(projectDir, 'tools', 'planner.mjs'), PLANNER);
    writeFileSync(join(projectDir, 'tools', 'implementer.mjs'), implementer(tmpDir));
    writeFileSync(
      hook,
      `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === 'T002') {
  writeFileSync(${JSON.stringify(join(tmpDir, 'before-T002'))}, '');
  while (!existsSync(${JSON.stringify(join(tmpDir, 'start-T002'))})) await delay(25);
}
`,
    );
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
    const config = loadConfig(projectDir).config;
    const configured: Config = {
      ...config,
      workflow: { ...config.workflow, review: 'task' },
      validation: { ...config.validation, testCommand: 'node --test' },
      hooks: {
        pre_task: [
          {
            command: 'node',
            args: [hook, `\${event.taskId}`],
            timeout_ms: 120_000,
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
          offline,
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
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const exit = Promise.withResolvers<PtyExitEvent>();
        const exitListener = child.onExit(exit.resolve);
        const frames = wholeFrames((data) => terminal.write(data));
        const dataListener = child.onData(frames.feed);
        const replyListener = forwardTerminalReplies(terminal, child);
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const shows = (text: string) => vi.waitFor(() => expect(screen()).toContain(text), WAIT);
        try {
          await expect.poll(() => existsSync(join(tmpDir, 'before-T002')), WAIT).toBe(true);
          await shows('Review T001 passed');
          await shows('Message BUILD on T002 · read when its call starts');

          child.write(WORDS);
          await shows(`› ${WORDS}`);
          child.write('\r');
          await vi.waitFor(
            () => expect(screen()).toMatch(/Queued for BUILD on T002(?! · read)/u),
            WAIT,
          );
          await shows('1 queued for BUILD on T002');
          const held = screen();
          expect(held).toContain('Queued for BUILD on T002 · read when its call starts');
          expect(held).toContain('Message BUILD on T002 · read when its call starts');
          expect(held).not.toContain('REVIEW ·');
          expect(held).not.toContain('for REVIEW');

          writeFileSync(join(tmpDir, 'start-T002'), '');
          await expect.poll(() => existsSync(join(tmpDir, 'prompt-2.txt')), WAIT).toBe(true);
          expect(readFileSync(join(tmpDir, 'prompt-2.txt'), 'utf8')).toContain(WORDS);
          await shows('Run closed');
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
