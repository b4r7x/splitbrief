import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { Config } from '../../../src/core/schemas/config.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { resolveBareCommandOnPath } from '../../../src/lib/process/command-path.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { hermeticPath } from '#testing/helpers/compatible-cli-shim.js';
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

const PLANNER = `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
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

/**
 * Runs the real git, except that it holds the one call that opens a task-start snapshot
 * (`rev-parse --show-toplevel HEAD`) once `armed` exists, until `release` exists.
 */
function gitShim(git: string, armed: string, held: string, release: string): string {
  return `#!/bin/sh
case "$*" in
  "rev-parse --show-toplevel HEAD")
    if [ -e "${armed}" ]; then
      rm -f "${armed}"
      : > "${held}"
      while [ ! -e "${release}" ]; do sleep 0.02; done
    fi
    ;;
esac
exec "${git}" "$@"
`;
}

// The pre_task hook of T002 arms the git shim, which then holds T002's task-start snapshot: the
// brief has not started, and its first call reads the queued words.
it('a message queued while the task-start snapshot holds the next brief says in the row and the composer that its call starts', {
  timeout: 200_000,
}, async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const { tmpDir, projectDir, stateHome } = target;
  const home = createTrustHome('task-start-snapshot-queued-words');
  const hook = join(tmpDir, 'arm-T002-snapshot.mjs');
  const offline = join(tmpDir, 'offline.mjs');
  const bin = join(tmpDir, 'bin');
  const armed = join(tmpDir, 'snapshot-armed');
  const held = join(tmpDir, 'snapshot-held');
  const release = join(tmpDir, 'snapshot-release');
  try {
    const git = resolveBareCommandOnPath('git', tmpDir, hermeticPath([]));
    if (git === null) throw new Error('git is not on the hermetic PATH');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), gitShim(git, armed, held, release));
    chmodSync(join(bin, 'git'), 0o755);
    writeFileSync(join(projectDir, 'tools', 'planner.mjs'), PLANNER);
    writeFileSync(join(projectDir, 'tools', 'implementer.mjs'), implementer(tmpDir));
    writeFileSync(
      hook,
      `import { writeFileSync } from 'node:fs';
if (process.argv[2] === 'T002') writeFileSync(${JSON.stringify(armed)}, '');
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
            timeout_ms: 120_000,
            on_failure: 'block',
          },
        ],
      },
    };
    writeConfig(projectDir, configured);
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home, [bin]),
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
          await expect.poll(() => existsSync(held), WAIT).toBe(true);
          await shows('Message BUILD on T002');

          child.write(WORDS);
          await shows(`› ${WORDS}`);
          child.write('\r');
          await shows('Queued for BUILD on T002');
          await shows('Message BUILD on T002');
          const holding = screen();
          expect(holding).toContain('Queued for BUILD on T002 · read when its call starts');
          expect(holding).toContain('Message BUILD on T002 · read when its call starts');

          writeFileSync(release, '');
          await expect.poll(() => existsSync(join(tmpDir, 'prompt-2.txt')), WAIT).toBe(true);
          expect(readFileSync(join(tmpDir, 'prompt-2.txt'), 'utf8')).toContain(WORDS);
          await shows('Run closed');
        } catch (cause) {
          throw new Error(screen(), { cause });
        } finally {
          writeFileSync(release, '');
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
