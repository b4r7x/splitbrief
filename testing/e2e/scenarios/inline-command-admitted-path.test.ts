import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { inlineRunnerCommand } from '../../../src/core/config/custom-commands/schema.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { resolveCustomExecutable } from '../../../src/engine/runners/cli-executable/custom.js';
import { inlineRunnerSecurityPosture } from '../../../src/engine/runners/custom/posture.js';
import { markCustomRunnerTrusted } from '../../../src/engine/runners/custom/trust.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  endImplementerHold,
  findMarker,
  GREET_SOURCE,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const cwd = resolve(import.meta.dirname, '../../..');
const viewport = { cols: 160, rows: 40 };
let fixture: StopContinueFixture | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (fixture === undefined) return;
  await endImplementerHold(fixture);
  cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

function inlineFixture(isolation: 'none' | 'worktree', location: 'outside' | 'inside') {
  const target = createStopContinueFixture(undefined, { isolation });
  fixture = target;
  const bin =
    location === 'outside' ? join(target.tmpDir, 'approved') : join(target.projectDir, 'tools');
  mkdirSync(bin, { recursive: true });
  const executions = join(target.tmpDir, 'inline-executions');
  const implementerInvocations = join(target.tmpDir, 'implementer-invocations');
  const planner = 'splitbrief-replay-plan';
  const implementer = 'splitbrief-replay-build';
  for (const [name, script] of [
    [planner, 'planner'],
    [implementer, 'implementer'],
  ] as const) {
    writeFileSync(
      join(bin, name),
      [
        '#!/bin/sh',
        `printf '%s %s\\n' ${shellQuoteArg(name)} "$PWD" >> ${shellQuoteArg(executions)}`,
        `exec ${shellQuoteArg(process.execPath)} ${shellQuoteArg(join(target.projectDir, 'tools', script + '.mjs'))}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected a shell planner and an agent implementer.');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, command: planner, args: [] },
    implementer: { ...config.implementer, command: implementer, args: [] },
  });

  const home = join(target.tmpDir, 'home');
  mkdirSync(home);
  const hermetic = safeChildEnvironment(home);
  const env = {
    ...hermetic,
    XDG_STATE_HOME: target.stateHome,
    PATH: [location === 'outside' ? '../approved' : 'tools', hermetic.PATH].join(delimiter),
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const clockFile = join(target.tmpDir, 'clock');
  const preload = join(target.tmpDir, 'preload.mjs');
  writeFileSync(clockFile, '0');
  writeFileSync(
    preload,
    `import { readFileSync } from 'node:fs';
const now = Date.now;
Date.now = () => now() + Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8'));
globalThis.fetch = async () => { throw new Error('Offline inline command replay'); };
`,
  );
  const args = ['--import', preload, 'dist/cli.js'];
  const project = ['--project', target.projectDir];
  return {
    target,
    env,
    args,
    project,
    bin,
    planner,
    clockFile,
    executions,
    implementerInvocations,
  };
}

type InlineFixture = ReturnType<typeof inlineFixture>;

function run(
  setup: InlineFixture,
  args: readonly string[],
  extra?: Pick<Parameters<typeof spawnCli>[0], 'onSpawn'>,
) {
  return spawnCli({
    args: [...setup.args, ...args, ...setup.project],
    stateHome: setup.target.stateHome,
    reapProjectDir: setup.target.projectDir,
    timeoutMs: 40_000,
    ...extra,
  });
}

function workspaceMarker({ target }: InlineFixture): string | null {
  return existsSync(target.markerPath) ? target.markerPath : findMarker(target.isolationTreesDir);
}

function session(setup: InlineFixture): string {
  const id = readActive(setup.target.projectDir);
  if (id === null) throw new Error('Run did not leave an active session');
  return id;
}

async function stopHeadless(setup: InlineFixture, mode: '--json' | '--plain') {
  let pid: number | undefined;
  let didExit = false;
  const running = run(setup, ['start', 'smoke', mode, '--allow-repo-runners'], {
    onSpawn: (value) => {
      pid = value;
    },
  }).then((result) => {
    didExit = true;
    return result;
  });
  await vi.waitFor(
    () => {
      if (!didExit) expect(workspaceMarker(setup)).not.toBeNull();
    },
    { timeout: 45_000 },
  );
  if (!didExit) {
    if (pid === undefined) throw new Error('CLI did not report a pid');
    process.kill(-pid, 'SIGINT');
  }
  const stopped = await running;
  expect(stopped.exitCode, stopped.stderr + stopped.stdout).toBe(130);
  return session(setup);
}

async function continueAndCheck(
  setup: InlineFixture,
  id: string,
  mode: '--plain' | '--json',
  grant: readonly string[],
) {
  const result = await run(setup, ['continue', id, mode, ...grant]);
  expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  const state = readState(setup.target, id);
  expect(state.tasks[0]?.status).toBe('done');
  expect(result.stdout).toContain(mode === '--json' ? '"type":"task_completed"' : 'done: 1 tasks');
  expect(readFileSync(setup.implementerInvocations, 'utf8')).toBe('2');
  const marker = workspaceMarker(setup);
  if (marker === null) throw new Error('Continued run did not write the run marker');
  expect(readFileSync(join(dirname(marker), 'greet.ts'), 'utf8')).toBe(GREET_SOURCE);
}

it.each([
  { mode: '--plain', isolation: 'none' },
  { mode: '--json', isolation: 'worktree' },
] as const)(
  'starts and continues the granted inline command in $mode',
  async ({ mode, isolation }) => {
    const setup = inlineFixture(isolation, 'inside');
    const id = await stopHeadless(setup, mode);
    expect(readState(setup.target, id).interruptedStep?.cut).toBe('mid-step');
    await continueAndCheck(setup, id, mode, ['--allow-repo-runners']);
    if (isolation === 'worktree') expect(existsSync(setup.target.greetPath)).toBe(false);
  },
);

it.each(['outside', 'inside'] as const)(
  'starts and continues an interactive runner %s the project',
  async (location) => {
    const setup = inlineFixture('worktree', location);
    const grant = location === 'inside' ? ['--allow-repo-runners'] : [];
    const started = await runWithPtyChild(
      {
        requirement: 'required',
        argv: [...setup.args, 'start', 'smoke', ...grant, ...setup.project],
        spawnOptions: { ...viewport, name: 'xterm-256color', cwd, env: setup.env },
      },
      async (child) => {
        const terminal = new XtermHeadless.Terminal({ ...viewport, allowProposedApi: true });
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const frames = wholeFrames((data) => terminal.write(data));
        const onData = child.onData(frames.feed);
        const onExit = child.onExit((event) => {
          frames.flush();
          didExit = true;
          exited.resolve(event);
        });
        const screen = () =>
          Array.from(
            { length: viewport.rows },
            (_, row) =>
              terminal.buffer.active
                .getLine(terminal.buffer.active.viewportY + row)
                ?.translateToString(true) ?? '',
          ).join('\n');
        const wait = { timeout: 12_000 };
        try {
          for (const [index, name] of [
            'splitbrief-replay-plan',
            'splitbrief-replay-build',
          ].entries()) {
            await vi.waitFor(() => {
              expect(screen()).toContain('Trust and run a configured runner');
              expect(screen()).toContain(name);
            }, wait);
            expect(existsSync(setup.executions)).toBe(false);
            writeFileSync(setup.clockFile, String((index + 1) * PROMPT_TYPEAHEAD_GRACE_MS * 2));
            child.write('y');
          }
          await vi.waitFor(() => expect(workspaceMarker(setup), screen()).not.toBeNull(), wait);
          child.write('\x1b');
          await vi.waitFor(() => expect(screen()).toContain('Stop options'), wait);
          child.write('\x1b');
          await vi.waitFor(() => expect(screen()).toContain('Back to sessions'), wait);
          if (location === 'inside') {
            child.write('\t');
            await vi.waitFor(() => expect(screen()).toContain('Type a correction'), wait);
            child.write('\r');
            await vi.waitFor(
              () => expect(readFileSync(setup.implementerInvocations, 'utf8')).toBe('2'),
              wait,
            );
            await vi.waitFor(
              () => expect(readState(setup.target, session(setup)).tasks[0]?.status).toBe('done'),
              wait,
            );
            expect(readState(setup.target, session(setup)).interruptedStep).toBeFalsy();
            return session(setup);
          }
          child.write('\x03');
          await vi.waitFor(() => expect(screen()).toContain('Press ctrl+c again to quit'), wait);
          child.write('\x03');
          await vi.waitFor(() => expect(didExit).toBe(true), wait);
          expect(await exited.promise).toMatchObject({ exitCode: 0 });
          return session(setup);
        } finally {
          try {
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            onData.dispose();
            onExit.dispose();
            terminal.dispose();
          }
        }
      },
    );
    if (typeof started !== 'string') throw new Error(started.reason);
    if (location === 'outside') await continueAndCheck(setup, started, '--plain', []);
  },
);

it.each(['--plain', '--json'] as const)(
  'refuses repo-local bare runners on %s start without a grant',
  async (mode) => {
    const setup = inlineFixture('none', 'inside');
    const refused = await run(setup, ['start', 'smoke', mode]);
    expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
    expect(refused.stdout + refused.stderr).toContain('splitbrief start --allow-repo-runners');
    expect(existsSync(setup.executions)).toBe(false);
  },
);

async function saveInlineReceipts(setup: InlineFixture) {
  const projectDir = realpathSync(setup.target.projectDir);
  const { config } = loadConfig(projectDir);
  for (const role of ['planner', 'implementer'] as const) {
    const runner = config[role];
    if (runner.kind !== 'shell' && runner.kind !== 'agent')
      throw new Error('Expected inline runner');
    const command = inlineRunnerCommand({ runner, role });
    const resolved = await resolveCustomExecutable({
      command: command.executable,
      projectDir,
      pathEnv: setup.env.PATH,
    });
    if (resolved.kind !== 'resolved') throw new Error(`Could not resolve ${command.executable}`);
    expect(
      await markCustomRunnerTrusted({
        projectDir,
        runner: { source: 'inline', command },
        posture: inlineRunnerSecurityPosture(role, command.contract),
        executable: resolved.executable,
      }),
    ).toMatchObject({ kind: 'trusted' });
  }
}

it('asks again for a repo-local grant in a fresh process even with matching receipts', async () => {
  const setup = inlineFixture('worktree', 'inside');
  const id = await stopHeadless(setup, '--plain');
  const before = readFileSync(setup.executions, 'utf8');
  await saveInlineReceipts(setup);
  const refused = await run(setup, ['continue', id, '--plain']);
  expect(refused.exitCode, refused.stderr + refused.stdout).toBe(1);
  expect(refused.stderr).toContain('splitbrief continue --allow-repo-runners');
  expect(readFileSync(setup.executions, 'utf8')).toBe(before);
  await continueAndCheck(setup, id, '--plain', ['--allow-repo-runners']);
});

it('continues with approved external executables under Application Support', async () => {
  const setup = inlineFixture('none', 'outside');
  const { projectDir, tmpDir } = setup.target;
  const { config } = loadConfig(projectDir);
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected a shell planner and an agent implementer.');
  }
  const bin = join(tmpDir, 'Application Support');
  renameSync(setup.bin, bin);
  writeConfig(projectDir, {
    ...config,
    planner: { ...config.planner, command: join(bin, config.planner.command) },
    implementer: { ...config.implementer, command: join(bin, config.implementer.command) },
  });

  const id = await stopHeadless(setup, '--plain');
  await saveInlineReceipts(setup);

  await continueAndCheck(setup, id, '--plain', []);
});

it.each(['absolute symlink with a space', 'symlink in an aliased PATH directory'])(
  'requires a new process grant for a runner through a %s even with matching receipts',
  async (spelling) => {
    const setup = inlineFixture('none', 'inside');
    const { projectDir, tmpDir } = setup.target;
    const { config } = loadConfig(projectDir);
    if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
      throw new Error('Expected a shell planner and an agent implementer');
    }
    if (spelling === 'absolute symlink with a space') {
      const planner = join(tmpDir, 'planner alias');
      const implementer = join(tmpDir, 'implementer alias');
      symlinkSync(join(setup.bin, config.planner.command), planner);
      symlinkSync(join(setup.bin, config.implementer.command), implementer);
      writeConfig(projectDir, {
        ...config,
        planner: { ...config.planner, command: planner },
        implementer: { ...config.implementer, command: implementer },
      });
    } else {
      const localBin = join(projectDir, 'node_modules', '.bin');
      mkdirSync(localBin, { recursive: true });
      for (const command of [config.planner.command, config.implementer.command]) {
        const external = join(tmpDir, command);
        renameSync(join(setup.bin, command), external);
        symlinkSync(external, join(localBin, command));
      }
      const alias = join(tmpDir, 'tools-alias');
      symlinkSync(localBin, alias, 'dir');
      setup.env.PATH = [alias, setup.env.PATH].join(delimiter);
      vi.stubEnv('PATH', setup.env.PATH);
    }
    const id = await stopHeadless(setup, '--plain');
    const before = readFileSync(setup.executions, 'utf8');
    await saveInlineReceipts(setup);

    const refused = await run(setup, ['continue', id, '--plain']);

    expect(refused.exitCode, refused.stderr + refused.stdout).toBe(1);
    expect(refused.stderr).toContain('splitbrief continue --allow-repo-runners');
    expect(readFileSync(setup.executions, 'utf8')).toBe(before);
    await continueAndCheck(setup, id, '--plain', ['--allow-repo-runners']);
  },
);

it('does not dispatch repo-local bare runners in doctor or status', async () => {
  const setup = inlineFixture('worktree', 'inside');
  const id = await stopHeadless(setup, '--plain');
  const before = readFileSync(setup.executions, 'utf8');
  await saveInlineReceipts(setup);
  const status = await run(setup, ['status']);
  expect(status.exitCode, status.stderr).toBe(0);
  expect(status.stdout).toContain(id);
  expect(readFileSync(setup.executions, 'utf8')).toBe(before);
  const doctor = await run(setup, ['doctor', '--json']);
  expect(doctor.stdout + doctor.stderr).toContain('outside the current trust policy');
  expect(readFileSync(setup.executions, 'utf8')).toBe(before);
});

it('reports the configured bare planner name when its approved executable fails', async () => {
  const setup = inlineFixture('none', 'outside');
  writeFileSync(join(setup.bin, setup.planner), '#!/bin/sh\ncat >/dev/null\nexit 23\n');
  const failed = await run(setup, ['start', 'smoke', '--plain', '--allow-repo-runners']);
  expect(failed.exitCode).toBe(1);
  expect(failed.stdout + failed.stderr).toContain(
    `Planning failed: ${setup.planner} exited with code 23`,
  );
  expect(failed.stdout + failed.stderr).not.toContain(join(setup.bin, setup.planner));
});
