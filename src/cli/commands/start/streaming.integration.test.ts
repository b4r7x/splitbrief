import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { mockStdoutWrite, type StdoutWrite } from '#testing/helpers/stdout-write.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { setupFetchMock } from '#testing/helpers/fetch-mock.js';
import {
  fakeDeps,
  probeRunnerAvailabilityMock,
  prepareExecutionMock,
  runHeadlessMock,
  setupRunnerTrustIsolation,
  writeConfigMarker,
} from '#testing/helpers/start-command.js';
import { writeEmptyDetectionCache } from '#testing/helpers/write-empty-detection-cache.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { sessionDir, sessionsRoot } from '../../../core/paths.js';
import {
  readActive,
  withSessionMutationLock,
  writeActiveReceiptLocked,
} from '../../../core/sessions/active-pointer.js';
import { cliError } from '../../errors.js';
import { registerContinueCommand } from '../continue/register.js';
import { registerResumeCommand } from '../resume.js';
import { registerStartCommand } from './register.js';

setupFetchMock();
setupRunnerTrustIsolation();

async function startStreams(
  projectDir: string,
  args: string[],
  openingWrite?: StdoutWrite,
  command = 'start',
): Promise<{ stdout: string; stderr: string; rejection: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout =
    openingWrite === undefined
      ? mockStdoutWrite((chunk) => out.push(chunk))
      : vi.spyOn(process.stdout, 'write').mockImplementation(openingWrite);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  let rejection: unknown = null;
  try {
    const program = new Command();
    program.exitOverride();
    registerStartCommand(program, fakeDeps);
    registerContinueCommand(program);
    registerResumeCommand(program);
    await program.parseAsync(['node', 'splitbrief', command, '--project', projectDir, ...args]);
  } catch (caught) {
    rejection = caught;
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { stdout: out.join(''), stderr: err.join(''), rejection };
}

async function startIn(projectDir: string, args: string[]): Promise<string> {
  const streams = await startStreams(projectDir, args);
  if (streams.rejection !== null) throw streams.rejection;
  return streams.stdout;
}

function blockPlannerProbe(): void {
  probeRunnerAvailabilityMock.mockResolvedValueOnce([
    {
      slot: { role: 'planner' },
      provider: 'ollama',
      verdict: { state: 'unavailable', diagnostic: 'Planner endpoint is down.' },
    },
  ]);
}

function project(name: string): string {
  const projectDir = realpathSync(createTempDir(name));
  createTestGitRepo(projectDir);
  writeConfigMarker(projectDir);
  writeEmptyDetectionCache(projectDir);
  resetAllStores();
  routerStore.init({ screen: 'home' });
  process.stdin.isTTY = true;
  runHeadlessMock.mockClear();
  runHeadlessMock.mockResolvedValue(undefined);
  vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('{}', { status: 200 }));
  return projectDir;
}

describe('start --plain', () => {
  it.each(['plain', 'json'])('%s keeps the validated selection', async (mode) => {
    const projectDir = project(`start-${mode}-skills`);
    try {
      const root = join(projectDir, '.splitbrief', 'skills');
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'ship-check.md'), '---\nname: Ship check\n---\n');
      await startIn(projectDir, [`--${mode}`, '--skills', 'ship-check', 'ship the change']);

      expect(runHeadlessMock.mock.calls[0]?.[0]?.selectedSkills).toEqual([
        expect.objectContaining({ id: 'ship-check', scope: 'project' }),
      ]);
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it.each(['plain', 'json'])('%s leaves an omitted --skills selection unset', async (mode) => {
    const projectDir = project('start-omitted-skills');
    try {
      await startIn(projectDir, [`--${mode}`, 'ship the change']);

      expect(runHeadlessMock).toHaveBeenCalledOnce();
      expect(runHeadlessMock.mock.calls[0]?.[0]).not.toHaveProperty('selectedSkills');
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it('plain output keeps its existing lines without JSON framing', async () => {
    const projectDir = project('start-plain-dispatch');
    try {
      runHeadlessMock.mockImplementationOnce(async () => {
        process.stdout.write('phase: planning\ndone: 1/1\n');
      });
      const out = await startIn(projectDir, ['--plain', 'plain dispatched feature']);

      expect(runHeadlessMock).toHaveBeenCalledOnce();
      expect(runHeadlessMock.mock.calls[0]?.[0]).toMatchObject({
        plain: true,
        prepared: {
          purpose: 'new-workflow',
          runtime: { feature: 'plain dispatched feature' },
        },
      });
      expect(out).toBe('phase: planning\ndone: 1/1\n');
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 30_000);

  it('admitted JSON start identifies the actual session on line one', async () => {
    const projectDir = project('start-json-dispatch');
    try {
      const out = await startIn(projectDir, ['--json', 'json dispatched feature']);

      expect(runHeadlessMock).toHaveBeenCalledOnce();
      expect(runHeadlessMock.mock.calls[0]?.[0]).not.toHaveProperty('plain');
      const ref = runHeadlessMock.mock.calls[0]?.[0].prepared.session.ref;
      expect(ref?.sessionId).toBe(readActive(projectDir));
      const records = out
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records[0]).toMatchObject({ type: 'readiness_report', sessionId: ref?.sessionId });
      expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
      expect(records.at(-1)).toMatchObject({
        type: 'result',
        sessionId: ref?.sessionId,
        outcome: 'success',
        exitCode: 0,
      });
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 30_000);

  it.each([
    'sync failure',
    'async failure',
    'success',
    'backpressure',
    'blocked',
    'warning',
    'stop readiness',
    'stop warning',
    'stop blocker',
    'stop with new receipt',
  ] as const)(
    'waits for the opening readiness write with %s',
    async (kind) => {
      const projectDir = project(`start-opening-${kind}`);
      const failure = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      const ready = Promise.withResolvers<{
        complete: (() => void) | undefined;
        sessionId: string | null;
        type: string;
      }>();
      if (kind === 'blocked' || kind === 'stop blocker') blockPlannerProbe();
      if (kind === 'warning' || kind === 'stop warning') {
        const prepare = prepareExecutionMock.getMockImplementation();
        if (prepare === undefined) throw new Error('Missing test preparation');
        prepareExecutionMock.mockImplementationOnce(async (input) => {
          const outcome = await prepare(input);
          if (outcome.kind !== 'prepared') return outcome;
          const { execution } = outcome;
          return {
            ...outcome,
            execution: {
              ...execution,
              report: {
                ...execution.report,
                sections: [
                  {
                    id: 'fixture',
                    title: 'Fixture',
                    checks: [
                      {
                        id: 'large-check',
                        severity: 'info',
                        summary: 'Large check',
                        details: Array.from({ length: 500 }, () => 'x'.repeat(1000)),
                      },
                    ],
                  },
                ],
              },
            },
          };
        });
      }
      try {
        const writing = startStreams(
          projectDir,
          ['--json', 'opening write'],
          (chunk, encodingOrCallback, callback) => {
            const record = JSON.parse(String(chunk));
            const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
            if (record.type === 'result') {
              done?.();
              return true;
            }
            ready.resolve({
              complete:
                done === undefined
                  ? undefined
                  : () =>
                      done(
                        kind === 'async failure' || kind === 'blocked' || kind === 'warning'
                          ? failure
                          : undefined,
                      ),
              sessionId: readActive(projectDir),
              type: record.type,
            });
            if (kind === 'sync failure') throw failure;
            if (kind === 'success') done?.();
            return kind !== 'backpressure';
          },
        );
        const opener = await ready.promise;
        if (kind === 'backpressure') await nextTurn();
        const ranBeforeWrite = runHeadlessMock.mock.calls.length;
        const stopping = kind.startsWith('stop ');
        if (kind === 'stop with new receipt') {
          const sessionId = 'another-run';
          withSessionMutationLock(projectDir, () =>
            writeActiveReceiptLocked(
              { projectDir, sessionId },
              { version: 1, sessionId, generation: randomUUID() },
            ),
          );
        }
        if (stopping) process.emit('SIGTERM', 'SIGTERM');
        const beforeCallback = stopping
          ? await Promise.race([writing, nextTurn('waiting')])
          : undefined;
        if (kind !== 'success') opener.complete?.();
        const streams = await writing;

        expect(opener.type).toBe(
          kind === 'warning' || kind === 'stop warning' ? 'warning' : 'readiness_report',
        );
        if (kind !== 'success') expect(ranBeforeWrite).toBe(0);
        if (stopping) {
          expect(beforeCallback).not.toBe('waiting');
          expect(streams.rejection).toBeNull();
          expect(process.exitCode).toBe(143);
          expect(runHeadlessMock).not.toHaveBeenCalled();
          expect(readActive(projectDir)).toBe(
            kind === 'stop with new receipt' ? 'another-run' : null,
          );
          if (opener.sessionId !== null)
            expect(existsSync(sessionDir(projectDir, opener.sessionId))).toBe(false);
        } else if (
          kind === 'sync failure' ||
          kind === 'async failure' ||
          kind === 'blocked' ||
          kind === 'warning'
        ) {
          expect(streams.rejection).toBe(failure);
          expect(runHeadlessMock).not.toHaveBeenCalled();
          expect(readActive(projectDir)).toBeNull();
          if (opener.sessionId !== null)
            expect(existsSync(sessionDir(projectDir, opener.sessionId))).toBe(false);
        } else {
          expect(opener.complete).toBeDefined();
          expect(streams.rejection).toBeNull();
          expect(runHeadlessMock).toHaveBeenCalledOnce();
          expect(readActive(projectDir)).toBe(opener.sessionId);
        }
      } finally {
        process.exitCode = undefined;
        cleanupTempDir(projectDir);
        delete (process.stdin as { isTTY?: boolean }).isTTY;
      }
    },
    30_000,
  );

  it('closes with the command error when the saved status cannot be read', async () => {
    const projectDir = project('start-unreadable-status');
    const moved = createTempDir('moved-saved-run');
    runHeadlessMock.mockImplementationOnce(async ({ prepared }) => {
      const ownDir = sessionDir(projectDir, prepared.session.ref.sessionId);
      const target = join(moved, 'run');
      renameSync(ownDir, target);
      symlinkSync(target, ownDir, 'dir');
      throw cliError('Run failed before saving', 2);
    });
    try {
      const streams = await startStreams(projectDir, ['--json', 'run with no readable status']);

      expect(streams.rejection).toMatchObject({ exitCode: 2, message: 'Run failed before saving' });
      const records = streams.stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(records).toEqual([
        expect.objectContaining({ type: 'readiness_report', sessionId: readActive(projectDir) }),
        { type: 'result', sessionId: readActive(projectDir), outcome: 'error', exitCode: 2 },
      ]);
    } finally {
      cleanupTempDir(projectDir);
      cleanupTempDir(moved);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 30_000);

  it('prints the readiness blockers on stderr before naming them in the error', async () => {
    const projectDir = project('start-plain-blocked');
    blockPlannerProbe();
    try {
      const streams = await startStreams(projectDir, ['--plain', 'blocked feature']);

      expect(streams.rejection).not.toBeNull();
      expect((streams.rejection as Error).message).toContain('Run readiness blocked');
      expect(streams.stderr).toContain('Run readiness: blocked');
      expect(streams.stderr.split('Run readiness: blocked').length).toBe(2);
      expect(streams.stderr).toContain('Planner endpoint is down.');
      expect(streams.stderr).not.toContain('runners.preparation.planner');
      expect(streams.stdout).not.toContain('Planner endpoint is down.');
      expect(streams.stdout).not.toContain('runners.preparation.planner');
      expect(runHeadlessMock).not.toHaveBeenCalled();
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 30_000);

  it('blocked start retains sessionless readiness', async () => {
    const projectDir = project('start-json-blocked');
    blockPlannerProbe();
    try {
      const streams = await startStreams(projectDir, ['--json', 'blocked feature']);

      expect((streams.rejection as Error).message).toContain('Run readiness blocked');
      const records = streams.stdout
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { type: string });
      expect(records.map((record) => record.type)).toEqual(['readiness_report']);
      expect(records[0]).not.toHaveProperty('sessionId');
      expect(readActive(projectDir)).toBeNull();
      const root = sessionsRoot(projectDir);
      expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
      expect(streams.stderr.split('Run readiness: blocked').length).toBe(2);
      expect(streams.stderr).toContain('Planner endpoint is down.');
      expect(runHeadlessMock).not.toHaveBeenCalled();
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }, 30_000);

  it('refuses --plain without a feature', async () => {
    const projectDir = project('start-plain-no-feature');
    try {
      await expect(startIn(projectDir, ['--plain'])).rejects.toThrow(
        '--plain requires a feature argument',
      );
      expect(runHeadlessMock).not.toHaveBeenCalled();
    } finally {
      cleanupTempDir(projectDir);
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});

it('writes JSON errors for invalid and missing output formats in start --json', async () => {
  for (const role of ['planner', 'implementer', 'reviewer']) {
    const flag = `--${role}-output-format`;
    for (const { args, reason } of [
      { args: [flag, 'json', '--json'], reason: 'not a valid output format' },
      { args: ['--json', flag], reason: 'argument missing' },
    ]) {
      const { stdout, stderr, rejection } = await startStreams('.', ['add a greeting', ...args]);
      const records =
        stdout.trim() === ''
          ? []
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      expect.soft(rejection).toMatchObject({ exitCode: 1 });
      expect
        .soft(records, args.join(' '))
        .toEqual([{ type: 'error', message: expect.stringContaining(`${flag} <format>`) }]);
      expect.soft(stdout, args.join(' ')).toContain(reason);
      expect.soft(stderr, args.join(' ')).toBe('');
    }
  }
});

it.each([
  [
    'continue',
    ['--json', '--reviewer-output-format', 'json'],
    '--reviewer-output-format',
    'not a valid output format',
  ],
  ['resume', ['--json', '--planner-output-format'], '--planner-output-format', 'argument missing'],
])('writes a JSON parse error for %s', async (command, args, flag, reason) => {
  const { stdout, stderr, rejection } = await startStreams('.', args, undefined, command);
  expect(rejection).toMatchObject({ exitCode: 1 });
  expect(stderr).toBe('');
  expect(JSON.parse(stdout)).toEqual({
    type: 'error',
    message: expect.stringContaining(`${flag} <format>`),
  });
  expect(stdout).toContain(reason);
});
