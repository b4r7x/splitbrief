import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 120, rows: 40 };
const REPAIR = 'Repairing the plan…';
const PASSES = 'The revised plan passes its checks.';
const PLAN_CARD = 'Approve plan and start the build';
const HALT = 'Plan still fails its checks after one repair';
const FAILURE = 'The plan failed its checks again after one repair.';
const QUESTION = 'Which greeting should the plan keep?';
const ANSWER = 'Keep the existing greeting';
const WAIT = { timeout: 15_000, interval: 20 };
const STARTUP_WAIT = { ...WAIT, timeout: 45_000 };
const QUESTIONS = {
  result: {
    kind: 'questions',
    questions: [{ id: 'greeting', text: QUESTION, choices: [ANSWER], default: ANSWER }],
  },
};
const REJECTED = {
  result: {
    ...PLAN_ANSWER.result,
    criteria: [
      ...PLAN_ANSWER.result.criteria,
      { id: 'C2', text: 'Reject an empty name', checkIds: ['T001-K1'] },
    ],
  },
};

it.each([
  ['sees Repairing the plan before answering a question and reaching the plan card', true],
  ['sees Repairing the plan before the second check failure', false],
] as const)('%s', async (_name, succeeds) => {
  const fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation: 'none' },
  );
  const { tmpDir, projectDir } = fixture;
  try {
    const started = join(tmpDir, 'repair-started');
    const release = join(tmpDir, 'release-repair');
    writeFileSync(
      join(projectDir, 'tools/planner.mjs'),
      `import { existsSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const repairing = prompt.includes('Criterion C2 is served by no task.');
const answered = prompt.includes(${JSON.stringify(ANSWER)});
if (repairing) {
  const release = ${JSON.stringify(release)};
  await new Promise((resolve) => {
    const released = () => {
      if (!existsSync(release)) return;
      unwatchFile(release, released);
      resolve();
    };
    watchFile(release, { interval: 20 }, released);
    process.stdout.write('Preparing the revised plan.\\n');
    writeFileSync(${JSON.stringify(started)}, '');
    released();
  });
}
console.log(answered ? ${JSON.stringify(JSON.stringify(PLAN_ANSWER))} : repairing ? ${JSON.stringify(JSON.stringify(succeeds ? QUESTIONS : REJECTED))} : ${JSON.stringify(JSON.stringify(REJECTED))});
`,
    );
    const home = join(tmpDir, 'home');
    mkdirSync(home);
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home),
      XDG_STATE_HOME: fixture.stateHome,
    };
    const initial = loadConfig(projectDir).config;
    const config = {
      ...initial,
      planner: { ...initial.planner, command: process.execPath },
      implementer: { ...initial.implementer, command: process.execPath },
      reviewer: 'none' as const,
      workflow: { ...initial.workflow, approve: 'plan' as const },
    };
    writeConfig(projectDir, config);
    await trustDeclaredRunners({
      projectDir,
      config,
      pathEnv: env.PATH ?? '',
      stateDir: join(home, SPLITBRIEF_DIR, 'trust'),
    });
    const offline = join(tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
    );

    const argv = [
      '--import',
      offline,
      'dist/cli.js',
      'start',
      'smoke',
      '--allow-repo-runners',
      '--project',
      projectDir,
    ];
    await runWithPtyChild(
      {
        requirement: 'required',
        argv,
        spawnOptions: { name: 'xterm-256color', ...VIEWPORT, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const terminal = new XtermHeadless.Terminal({
          ...VIEWPORT,
          allowProposedApi: true,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) =>
              terminal.buffer.active
                .getLine(terminal.buffer.active.viewportY + row)
                ?.translateToString(true) ?? '',
          ).join('\n');
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        const dataListener = child.onData((data) => terminal.write(data));
        try {
          const cliExited = exited.promise.then(({ exitCode }) => {
            throw new Error(`The CLI exited with ${exitCode}.\n${screen()}`);
          });
          await Promise.race([
            vi.waitFor(() => expect(readActive(projectDir), screen()).not.toBeNull(), STARTUP_WAIT),
            cliExited,
          ]);
          await Promise.race([
            vi.waitFor(() => expect(existsSync(started), screen()).toBe(true), WAIT),
            cliExited,
          ]);
          await vi.waitFor(() => expect(screen()).toContain(REPAIR), WAIT);
          expect(screen()).not.toContain(PLAN_CARD);
          expect(screen()).not.toContain(PASSES);
          writeFileSync(release, '');
          if (succeeds) {
            await vi.waitFor(() => expect(screen()).toContain(QUESTION), WAIT);
            expect(screen()).not.toContain(REPAIR);
            const paintedAt = Date.now();
            await vi.waitFor(
              () => expect(Date.now() - paintedAt).toBeGreaterThan(PROMPT_TYPEAHEAD_GRACE_MS),
              WAIT,
            );
            child.write(PTY_SUBMIT_INPUT);
          }
          await vi.waitFor(() => expect(screen()).toContain(succeeds ? PLAN_CARD : HALT), WAIT);
          expect(screen()).not.toContain(REPAIR);
          if (!succeeds) expect(screen()).not.toContain(PASSES);

          const sessionId = readActive(projectDir);
          if (sessionId === null) throw new Error('The CLI did not open a run.');
          const { events } = await readRunEvents({ projectDir, sessionId });
          const repair = events.findIndex(
            (event) =>
              event.type === 'planner_status' &&
              event.status === 'running' &&
              event.turn === 'repair',
          );
          const outcome = events.findIndex(
            (event) => event.type === (succeeds ? 'plan_card_opened' : 'recovery_prompted'),
          );
          const pass = events.findIndex(
            (event) => event.type === 'info' && event.message === PASSES,
          );
          expect(repair).toBeGreaterThanOrEqual(0);
          expect(outcome).toBeGreaterThan(repair);
          if (succeeds) {
            const answer = events.findIndex(
              (event) =>
                event.type === 'planner_status' &&
                event.status === 'running' &&
                event.turn === 'answers',
            );
            const callDone = events.findIndex(
              (event) =>
                event.type === 'planner_status' &&
                event.status === 'done' &&
                event.turn === undefined,
            );
            expect(answer).toBeGreaterThan(repair);
            expect(callDone).toBeGreaterThan(answer);
            expect(pass).toBeGreaterThan(repair);
            expect(pass).toBeLessThan(outcome);
          } else {
            expect(pass).toBe(-1);
          }
        } finally {
          try {
            if (existsSync(started)) writeFileSync(release, '');
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
            terminal.dispose();
          }
        }
      },
    );
    const plain = spawnSync(process.execPath, [...argv, '--plain'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(plain.error).toBeUndefined();
    expect(plain.status, plain.stderr).toBe(succeeds ? 0 : 1);
    expect(plain.stderr).toContain(succeeds ? PASSES : FAILURE);
    if (!succeeds) expect(plain.stderr).not.toContain(PASSES);
    expect(plain.stdout).not.toContain(REPAIR);
  } finally {
    cleanupTempDir(tmpDir);
  }
});
