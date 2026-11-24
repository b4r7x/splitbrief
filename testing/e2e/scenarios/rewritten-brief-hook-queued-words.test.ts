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
const WAIT = { timeout: 90_000, interval: 20 };
const WORDS = 'keep the alpha export short';
const TEST_SOURCE =
  "import { strict as assert } from 'node:assert';\nimport { alpha } from './alpha.mjs';\nassert.equal(alpha, 'alpha');\n";

const alpha = makeTaskSpec({
  id: 'T001',
  title: 'Add the alpha value',
  intent: 'Return the alpha value.',
  criteria: ['C1'],
  suggestedFiles: ['src/alpha.mjs', 'src/alpha.test.mjs'],
  checks: [{ id: 'T001-K1', kind: 'test', value: 'src/alpha.test.mjs' }],
});
const rewritten = {
  ...alpha,
  title: 'Export the alpha string',
  intent: 'Export the string alpha.',
};
const plan = makePlanProposal({
  summary: 'Add one tested value.',
  decisions: [],
  criteria: [{ id: 'C1', text: 'Alpha is the string alpha.', checkIds: ['T001-K1'] }],
  tasks: [alpha],
});
const rewrite = {
  answer: {
    diagnosis: 'The brief does not say which value alpha holds.',
    action: 'rewrite-task',
    task: rewritten,
  },
};

const PLANNER = `const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
let answer;
if (prompt.includes('# Consult on a failing task') || prompt.includes('# Consult continued')) {
  answer = ${JSON.stringify(rewrite)};
} else if (prompt.includes('# Plan the change')) {
  answer = ${JSON.stringify({ result: plan })};
} else {
  throw new Error('Unexpected prompt: ' + prompt);
}
process.stdout.write(JSON.stringify(answer));
`;

/** Fails the check until its brief is the rewritten one; keeps each prompt as `prompt-<n>.txt`. */
function implementer(root: string): string {
  return `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const calls = ${JSON.stringify(join(root, 'calls.txt'))};
const n = (existsSync(calls) ? readFileSync(calls, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;
appendFileSync(calls, 'implement\\n');
writeFileSync(${JSON.stringify(root)} + '/prompt-' + n + '.txt', prompt);
const title = prompt.match(/^## Task: (.+)$/m)?.[1];
mkdirSync('src', { recursive: true });
const value = title === ${JSON.stringify(rewritten.title)} ? 'alpha' : 'not alpha';
writeFileSync('src/alpha.mjs', 'export const alpha = ' + JSON.stringify(value) + ';\\n');
writeFileSync('src/alpha.test.mjs', ${JSON.stringify(TEST_SOURCE)});
console.log('Implemented T001');
`;
}

// A consult rewrites T001, and the run starts the rewritten brief again: its pre_task hook holds it
// before its first call, the call whose prompt carries the queued words.
it('a message queued while a pre_task hook holds a rewritten brief says in the row and the composer that its call starts', {
  timeout: 300_000,
}, async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const { tmpDir, projectDir, stateHome } = target;
  const home = createTrustHome('rewritten-brief-hook-queued-words');
  const hook = join(tmpDir, 'hold-rewritten-T001.mjs');
  const hookCalls = join(tmpDir, 'hook-calls.txt');
  const offline = join(tmpDir, 'offline.mjs');
  try {
    writeFileSync(join(projectDir, 'tools', 'planner.mjs'), PLANNER);
    writeFileSync(join(projectDir, 'tools', 'implementer.mjs'), implementer(tmpDir));
    writeFileSync(hookCalls, '');
    writeFileSync(
      hook,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
appendFileSync(${JSON.stringify(hookCalls)}, process.argv[2] + '\\n');
const runs = readFileSync(${JSON.stringify(hookCalls)}, 'utf8').split('\\n').filter(Boolean).length;
if (runs === 2) {
  writeFileSync(${JSON.stringify(join(tmpDir, 'before-rewritten'))}, '');
  while (!existsSync(${JSON.stringify(join(tmpDir, 'start-rewritten'))})) await delay(25);
}
`,
    );
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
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
            timeout_ms: 240_000,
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
          'Add one tested value',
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
          await expect.poll(() => existsSync(join(tmpDir, 'before-rewritten')), WAIT).toBe(true);
          await shows('Message BUILD on T001');

          child.write(WORDS);
          await shows(`› ${WORDS}`);
          child.write('\r');
          await shows('Queued for BUILD on T001');
          await shows('Message BUILD on T001');
          const held = screen();
          expect(held).toContain('Queued for BUILD on T001 · read when its call starts');
          expect(held).toContain('Message BUILD on T001 · read when its call starts');

          const callsBefore = readFileSync(join(tmpDir, 'calls.txt'), 'utf8')
            .split('\n')
            .filter(Boolean).length;
          const firstRewrittenPrompt = join(tmpDir, `prompt-${callsBefore + 1}.txt`);
          writeFileSync(join(tmpDir, 'start-rewritten'), '');
          await expect.poll(() => existsSync(firstRewrittenPrompt), WAIT).toBe(true);
          const prompt = readFileSync(firstRewrittenPrompt, 'utf8');
          expect(prompt).toContain(rewritten.title);
          expect(prompt).toContain(WORDS);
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
