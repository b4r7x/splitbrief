import { spawn } from 'node:child_process';
import { ok } from 'node:assert/strict';
import { once } from 'node:events';
import { closeSync, constants, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeImplState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { writeActive } from '../../../src/core/sessions/active-pointer.js';
import { saveState } from '../../../src/core/state/persistence.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { makeFifo } from '#testing/helpers/stderr-handshake.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

function readInvocation(
  output: { stdout: string; exitCode: number | null },
  opener: string,
  outcome: 'success' | 'error',
) {
  const records = output.stdout
    .trimEnd()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  const first = records[0];
  if (first?.type !== opener || !('sessionId' in first) || typeof first.sessionId !== 'string') {
    throw new Error(`The first ${opener} record did not identify a run`);
  }
  const last = records.at(-1);
  expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
  expect(last).toMatchObject({
    type: 'result',
    sessionId: first.sessionId,
    outcome,
    exitCode: output.exitCode,
  });
  return { sessionId: first.sessionId, records, last };
}

it('a script gets its saved run from the first line and its outcome from the last', {
  timeout: 240_000,
}, async () => {
  const checkout = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
    { isolation: 'none' },
  );
  try {
    const clean = await cli(checkout, ['start', 'Fix PyPI package publishing workflow'], {
      timeoutMs: 60_000,
      json: true,
    });
    expect(clean.exitCode, clean.stderr).toBe(0);
    const cleanRun = readInvocation(clean, 'readiness_report', 'success');
    expect(readState(checkout, cleanRun.sessionId)).toMatchObject({ phase: 'complete' });
    expect(cleanRun.last).toMatchObject({ status: { kind: 'closed', as: 'complete' } });
  } finally {
    cleanupTempDir(checkout.tmpDir);
  }
});

it('resolves the emitted reference to an older halted run and keeps credentials out of JSON', {
  timeout: 120_000,
}, async () => {
  const halted = createStopContinueFixture(() => '', { isolation: 'none' });
  const sessionId = '2026-11-20-fix-pypi-package-publishing-workflow';
  const ref = { projectDir: halted.projectDir, sessionId };
  const task = makeTask();
  const pendingRecovery = makeRecoveryIssue({
    taskId: task.id,
    message: `Blocked on ${sessionId}`,
  });
  try {
    saveState(ref, makeImplState([task], { pendingRecovery }));
    writeActive(ref);
    const args = { timeoutMs: 60_000, json: true };
    const resumed = await cli(halted, ['resume'], args);
    expect(resumed.exitCode, resumed.stderr).toBe(1);
    const resumedRun = readInvocation(resumed, 'session', 'error');
    expect(resumedRun.records).toEqual([
      { type: 'session', sessionId: resumedRun.sessionId },
      expect.objectContaining({
        type: 'recovery_required',
        sessionId: resumedRun.sessionId,
        resumeCommand: expect.stringContaining(`splitbrief continue ${resumedRun.sessionId}`),
      }),
      expect.objectContaining({ type: 'result', status: { kind: 'open' } }),
    ]);
    expect(resumed.stdout).not.toContain(sessionId);
    const selections = await Promise.all(
      [sessionId, '1', resumedRun.sessionId].map((selection) =>
        cli(halted, ['resume', selection], args),
      ),
    );
    for (const selected of selections) {
      expect(selected.exitCode, selected.stderr).toBe(1);
      expect(selected.stdout).toBe(resumed.stdout);
    }
    expect(readState(halted, sessionId).pendingRecovery).toEqual(pendingRecovery);
  } finally {
    cleanupTempDir(halted.tmpDir);
  }
});

it('prints the same runnable recovery command in JSON and stderr for a Bearer run', async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  const sessionId = '2026-11-20-support-http-bearer';
  const ref = { projectDir: target.projectDir, sessionId };
  const secret = 'fixture-secret-token';
  const task = makeTask();
  try {
    saveState(
      ref,
      makeImplState([task], {
        ...RUN_CREW,
        pendingRecovery: makeRecoveryIssue({
          taskId: task.id,
          message: `Request refused with Bearer ${secret}`,
          availableActions: ['end-run'],
          recommendedAction: 'end-run',
        }),
      }),
    );
    writeActive(ref);
    const options = { timeoutMs: 60_000, json: true };
    const halted = await cli(target, ['resume', sessionId], options);
    expect(halted.exitCode, halted.stderr).toBe(1);
    const invocation = readInvocation(halted, 'session', 'error');
    const recovery = invocation.records.find((record) => record.type === 'recovery_required');
    if (recovery === undefined) throw new Error('Missing recovery command');
    expect(halted.stderr).not.toContain(secret);
    expect(halted.stdout).not.toContain(secret);
    const printed = halted.stderr.match(/^Continue with: (.+) \[--plain\|--json\]$/m)?.[1];
    expect(printed).toBe(recovery.resumeCommand);
    if (printed === undefined) throw new Error('Missing stderr recovery command');
    const [executable, ...args] = printed.split(' ');
    expect(executable).toBe('splitbrief');
    const ended = await cli(target, args, options);
    expect(ended.exitCode, ended.stderr).toBe(0);
    expect(readInvocation(ended, 'session', 'success').last).toMatchObject({
      status: { kind: 'closed', as: 'ended' },
    });
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});

it.each([
  ['resume', 'session', 'SIGINT', 130],
  ['continue', 'session', 'SIGTERM', 143],
  ['resume', 'result', 'SIGHUP', 129],
] as const)(
  'stops %s when its %s is stuck in a full stdout pipe (%s)',
  async (command, recordType, signal, exitCode) => {
    const target = createStopContinueFixture(() => '', { isolation: 'none' });
    const sessionId = '2026-11-20-paused-work';
    const ref = { projectDir: target.projectDir, sessionId };
    const task = makeTask();
    const issue = makeRecoveryIssue({ taskId: task.id });
    const preload = join(target.tmpDir, 'fill-stdout.mjs');
    saveState(ref, makeImplState([task], { pendingRecovery: issue }));
    writeActive(ref);
    writeFileSync(
      preload,
      String.raw`
import { writeSync } from 'node:fs';
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  if (!String(chunk).startsWith('{') || JSON.parse(String(chunk)).type !== ${JSON.stringify(recordType)}) return write(chunk, ...args);
  for (const size of [65536, 1]) {
    const buffer = Buffer.alloc(size, 120);
    try {
      while (true) writeSync(1, buffer);
    } catch (error) {
      if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error;
    }
  }
  const result = write(chunk, ...args);
  process.stderr.write('framing write queued: ' + process.stdout.writableLength + '\n');
  return result;
};
`,
    );
    const fifo = makeFifo(join(target.tmpDir, 'stdout'));
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    const child = spawn(
      process.execPath,
      [
        '--import',
        preload,
        'dist/cli.js',
        command,
        sessionId,
        '--json',
        '--project',
        target.projectDir,
      ],
      {
        stdio: ['ignore', writer, 'pipe'],
        env: { ...process.env, XDG_STATE_HOME: target.stateHome },
      },
    );
    closeSync(writer);
    const exited = once(child, 'exit');
    ok(child.stderr);
    const stderr = createInterface({ input: child.stderr });
    let watchdog = setTimeout(() => child.kill('SIGKILL'), 25_000);
    try {
      const evidence: string[] = [];
      for await (const line of stderr) {
        if (line.startsWith('framing write queued: ')) {
          expect(Number(line.split(': ')[1])).toBeGreaterThan(0);
          evidence.push(line);
          clearTimeout(watchdog);
          watchdog = setTimeout(() => child.kill('SIGKILL'), 4_000);
          child.kill(signal);
          break;
        }
        evidence.push(line);
      }
      expect(await exited, evidence.join('\n')).toEqual([exitCode, null]);
      expect(readState(target, sessionId).pendingRecovery).toEqual(issue);
    } finally {
      clearTimeout(watchdog);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      closeSync(reader);
      stderr.close();
      cleanupTempDir(target.tmpDir);
    }
  },
);

it('uses the Apply and Discard commands emitted for a newly saved Bearer run', async () => {
  for (const action of ['apply', 'discard'] as const) {
    const target = createStopContinueFixture(
      () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
      { isolation: 'staged-copy' },
    );
    try {
      const args = { timeoutMs: 60_000, json: true };
      const started = await cli(target, ['start', 'Support HTTP Bearer'], args);
      expect(started.exitCode, started.stderr).toBe(0);
      const opening = readInvocation(started, 'readiness_report', 'success');
      const ready = opening.records.find((record) => record.type === 'ready_to_apply');
      if (ready === undefined) throw new Error('The run did not reach Apply');
      const command = action === 'apply' ? ready.applyCommand : ready.discardCommand;
      const [, ...argv] = command.split(' ');
      const settled = await cli(target, argv, args);
      expect(settled.exitCode, settled.stderr).toBe(0);
      const closing = readInvocation(settled, 'session', 'success');
      expect(closing.sessionId).toBe(opening.sessionId);
      expect(closing.last).toMatchObject({
        status: { kind: 'closed', as: action === 'apply' ? 'applied' : 'discarded' },
      });
    } finally {
      cleanupTempDir(target.tmpDir);
    }
  }
}, 240_000);
