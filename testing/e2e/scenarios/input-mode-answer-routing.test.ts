import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { PlanAnswer } from '../../../src/core/schemas/plan.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 30_000 };
const ANSWER = 'Use the existing adapter';
const ENTER = '\r';
const FEATURE = 'Reuse an adapter';
const QUESTION = {
  kind: 'questions',
  questions: [
    { id: 'adapter', text: 'Which adapter should I use?', choices: null, default: 'Keep both.' },
  ],
} satisfies Extract<PlanAnswer['result'], { kind: 'questions' }>;
const PLAN = makePlanProposal({
  tasks: [
    makeTaskSpec({
      id: 'T001',
      suggestedFiles: ['src/adapter.mjs'],
      criteria: ['C1'],
      checks: [{ id: 'T001-K1', kind: 'cmd', value: 'node --version' }],
    }),
  ],
  criteria: [{ id: 'C1', text: 'Reuse the adapter.', checkIds: ['T001-K1'] }],
});

function setup(mode: 'question' | 'review') {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const calls = join(target.tmpDir, 'planner-calls');
  const ready = join(target.tmpDir, 'planner-ready');
  const arm = join(target.tmpDir, 'arm-enter');
  const armed = join(target.tmpDir, 'enter-armed');
  const enterHeld = join(target.tmpDir, 'enter-held');
  const planner = join(target.tmpDir, 'planner.mjs');
  const preload = join(target.tmpDir, 'input-order.mjs');
  writeFileSync(calls, '');
  writeFileSync(
    planner,
    `import { appendFileSync, existsSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
if (existsSync(${JSON.stringify(enterHeld)})) {
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify(prompt) + '\\n');
  console.log(JSON.stringify({ result: ${JSON.stringify(PLAN)} }));
} else {
  const held = ${JSON.stringify(enterHeld)};
  await new Promise((resolve) => {
    watchFile(held, { interval: 20 }, finish);
    function finish() {
      if (!existsSync(held)) return;
      unwatchFile(held, finish);
      resolve();
    }
    writeFileSync(${JSON.stringify(ready)}, '');
    finish();
  });
  console.log(JSON.stringify({ result: ${JSON.stringify(mode === 'question' ? QUESTION : PLAN)} }));
}
`,
  );
  // Hold the actual PTY read until the prompt opens. When replayed the bytes still
  // go to the ordinary raw stdin listeners, including FilteredStdin and its render hold.
  writeFileSync(
    preload,
    `import { existsSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
globalThis.fetch = async () => { throw new Error('offline'); };
const armFile = ${JSON.stringify(arm)};
watchFile(armFile, { interval: 20, persistent: false }, arm);
async function arm() {
  if (!existsSync(armFile)) return;
  unwatchFile(armFile, arm);
  const { controlsStore } = await import(${JSON.stringify(join(ROOT, 'dist/stores/ui/controls.js'))});
  const stdin = process.stdin;
  const emit = stdin.emit;
  const submit = Buffer.from(${JSON.stringify(ENTER)});
  let held;
  stdin.emit = function (event, ...args) {
    if (event !== 'data' || !Buffer.isBuffer(args[0]) || !args[0].equals(submit)) {
      return emit.call(this, event, ...args);
    }
    held = args;
    writeFileSync(${JSON.stringify(enterHeld)}, '');
    return true;
  };
  const off = controlsStore.subscribe(() => {
    if (controlsStore.get().inputMode !== ${JSON.stringify(mode)} || held === undefined) return;
    off();
    stdin.emit = emit;
    emit.call(stdin, 'data', ...held);
  });
  writeFileSync(${JSON.stringify(armed)}, '');
}
`,
  );
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected a shell planner and an agent implementer');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [planner] },
    implementer: { ...config.implementer, args: ['--version'] },
    workflow: { ...config.workflow, approve: 'plan' },
  });
  return { target, ready, arm, armed, enterHeld, calls, preload };
}

async function withTerminal(
  child: PtyProcess,
  drive: (screen: () => string, exited: Promise<PtyExitEvent>) => Promise<void>,
) {
  const terminal = new XtermHeadless.Terminal({ ...VIEWPORT, allowProposedApi: true });
  const replies = forwardTerminalReplies(terminal, child);
  const exit = Promise.withResolvers<PtyExitEvent>();
  let outcome: PtyExitEvent | undefined;
  let output = '';
  const onExit = child.onExit((event) => {
    outcome = event;
    exit.resolve(event);
  });
  const onData = child.onData((data) => {
    output = (output + data).slice(-8000);
    terminal.write(data);
  });
  const screen = () => {
    if (outcome !== undefined) {
      throw new Error(
        `CLI exited before the answer was checked: ${JSON.stringify(outcome)}\n${output}`,
      );
    }
    return Array.from(
      { length: VIEWPORT.rows },
      (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
    ).join('\n');
  };
  try {
    await drive(screen, exit.promise);
  } catch (cause) {
    throw new Error(`Planner answer replay failed\n${output}`, { cause });
  } finally {
    try {
      if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
    } finally {
      onExit.dispose();
      onData.dispose();
      replies.dispose();
      terminal.dispose();
    }
  }
}

it.each([
  { entry: 'start', mode: 'question', draft: ANSWER },
  { entry: 'continue', mode: 'question', draft: ANSWER },
  { entry: 'start', mode: 'review', draft: 'no' },
] as const)(
  'delivers the $mode draft to the waiting planner exactly once ($entry)',
  { timeout: 120_000 },
  async ({ entry, mode, draft }) => {
    const { target, ready, arm, armed, enterHeld, calls, preload } = setup(mode);
    const { projectDir } = target;
    const home = useTrustHome('input-mode-answer-routing');
    try {
      const env: Readonly<Record<string, string>> = {
        ...safeChildEnvironment(home.home),
        XDG_STATE_HOME: target.stateHome,
      };
      await trustDeclaredRunners({
        projectDir,
        config: loadConfig(projectDir).config,
        pathEnv: env.PATH ?? '',
      });
      const run = (args: string[], drive: (child: PtyProcess) => Promise<void>) =>
        runWithPtyChild(
          {
            requirement: 'required',
            argv: [
              '--import',
              preload,
              'dist/cli.js',
              ...args,
              '--allow-repo-runners',
              '--project',
              projectDir,
            ],
            spawnOptions: { name: 'xterm-256color', ...VIEWPORT, cwd: ROOT, env },
          },
          drive,
        );
      if (entry === 'continue') {
        await run([], (child) =>
          withTerminal(child, async (screen, exited) => {
            await startFromHome(child, screen);
            await expect
              .poll(() => {
                screen();
                return existsSync(ready);
              }, WAIT)
              .toBe(true);
            child.kill('SIGINT');
            await exited;
          }),
        );
        unlinkSync(ready);
      }

      await run(entry === 'start' ? [] : ['continue'], (child) =>
        withTerminal(child, async (screen) => {
          if (entry === 'start') await startFromHome(child, screen);
          await expect
            .poll(() => {
              screen();
              return existsSync(ready);
            }, WAIT)
            .toBe(true);
          child.write(draft);
          await expect.poll(screen, WAIT).toContain(`› ${draft}`);
          const sessionId = readActive(projectDir);
          if (sessionId === null) throw new Error('Expected an active run');
          const ref = { projectDir, sessionId };
          writeFileSync(arm, '');
          await expect.poll(() => existsSync(armed), WAIT).toBe(true);
          child.write(ENTER);
          await expect.poll(() => existsSync(enterHeld), WAIT).toBe(true);
          if (mode === 'review') {
            const planOutcome = async () => {
              screen();
              const { events } = await readRunEvents(ref);
              return events.find(
                (event) => event.type === 'plan_regenerated' || event.type === 'plan_rejected',
              );
            };
            await expect.poll(planOutcome, WAIT).toBeDefined();
            expect(await planOutcome()).toMatchObject({ type: 'plan_regenerated', comment: draft });
            await expect.poll(screen, WAIT).toContain('Approve plan and start the build');
          } else {
            await expect
              .poll(
                () => readFileSync(calls, 'utf8') !== '' || screen().includes('Queued for PLAN'),
                WAIT,
              )
              .toBe(true);
            expect(screen()).not.toContain('Queued for PLAN');
          }
          const { events } = await readRunEvents(ref);
          expect(
            events.filter((event) => event.type === 'user_message' && event.text === draft),
          ).toHaveLength(1);
          expect(
            events.filter((event) => event.type === 'message_queued' && event.preview === draft),
          ).toEqual([]);
          expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
          expect(readFileSync(calls, 'utf8')).toContain(draft);
        }),
      );
    } finally {
      await reapOrphanRunners(projectDir);
      home.restore();
      cleanupTempDir(target.tmpDir);
    }
  },
);

async function startFromHome(child: PtyProcess, screen: () => string): Promise<void> {
  await expect.poll(screen, WAIT).toContain('Describe your feature');
  child.write(FEATURE);
  await expect.poll(screen, WAIT).toContain(FEATURE);
  child.write(ENTER);
}
