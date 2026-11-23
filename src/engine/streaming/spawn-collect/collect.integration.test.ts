import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectRunnerCallEvents } from '../../calls/event-projection.js';
import { createRunnerCallId } from '../../calls/id.js';
import { boundEngineEventForConsumer } from '../../events/bound.js';
import { thrownSeatFailure } from '../../implementers/pipeline/call-result.js';
import { spawnAndCollect } from './collect.js';
import { spawnCollectError } from './cancellation.js';
import { createCustomRunnerRedactor } from '../../runners/custom/redaction.js';
import { CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE } from '../../runners/custom/tool-input-redaction.js';
import { createRunnerSandboxEnv } from '../../runners/sandbox/env.js';
import { expireDeadlineAfterFile } from '#testing/helpers/fake-timers.js';
import { cleanupTempDir, createTempDir, withTempDir } from '#testing/helpers/temp-dir.js';
import type { RunnerCallContext, RunnerCallEvent } from '../../calls/types.js';
import {
  replayRunnerCallEventsIntoOperations,
  runnerCallErrors,
  runnerCallLogEntry,
  runnerCallTerminals,
} from '#testing/helpers/runner-call-events.js';

const callContext = (): RunnerCallContext => ({
  callId: createRunnerCallId('call'),
  role: 'implementer',
  backendKind: 'cli',
});

const SIGN_IN_REFUSAL = 'Error: not logged in';
const STDERR_PROGRESS = 'Checking the workspace index.\n'.repeat(170);
const EXIT_PREFIX = `${process.execPath} exited with code 1: `;

function collectProgram(
  script: string,
  options: Partial<Parameters<typeof spawnAndCollect>[0]> = {},
) {
  return spawnAndCollect({
    callContext: callContext(),
    command: process.execPath,
    args: ['-e', script],
    ...options,
  });
}

function stderrProgram(stderr: string, code: number): string {
  return `require('node:fs').writeSync(2, ${JSON.stringify(stderr)}); process.exitCode = ${code};`;
}

async function thrownBy(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => {
      throw new Error('Expected the command to fail');
    },
    (failure: unknown) => failure,
  );
}

function expectRefusal(failure: unknown, events: RunnerCallEvent[], words = SIGN_IN_REFUSAL) {
  const message = EXIT_PREFIX + words;
  expect(failure).toMatchObject({ kind: 'process-output', message, data: { code: 1 } });
  expect(thrownSeatFailure(failure).classification).toEqual({ class: 'account', cause: 'auth' });
  expect(runnerCallErrors(events).at(-1)).toMatchObject({
    status: 'failed',
    error: { code: 'process-output', message },
  });
}

describe('command stderr refusals', () => {
  it.each([
    [
      'retains a refusal after the display prefix',
      stderrProgram(`${STDERR_PROGRESS}${SIGN_IN_REFUSAL}\n`, 1),
    ],
    [
      'retains a refusal evicted from the stderr tail',
      stderrProgram(`${SIGN_IN_REFUSAL}\n`, 1) +
        `const progress = 'Checking the workspace index. '.repeat(32) + '\\n';
         for (let i = 0; i < 300; i++) require('node:fs').writeSync(2, progress);`,
    ],
  ])('%s', async (_, program) => {
    const events: RunnerCallEvent[] = [];
    const failure = await thrownBy(
      collectProgram(program, {
        onCallEvent: (event) => events.push(event),
      }),
    );

    expectRefusal(failure, events);
  });

  it.each([
    {
      name: 'recognizes a refusal split across writes and flushed at EOF',
      credential: '',
      padding: '',
    },
    {
      name: 'redacts a split credential in the retained refusal',
      credential: 'command-seat-credential-9da627',
      padding: '',
    },
    {
      name: 'recognizes a split refusal in the middle of an overlong line',
      credential: '',
      padding: 'workspace '.repeat(160),
    },
  ])('$name', async ({ credential, padding }) => {
    await withTempDir('command-stderr-split', async (dir) => {
      const ack = join(dir, 'drained');
      const half = Math.ceil(credential.length / 2);
      const before = credential
        ? `Error: not logged in for ${credential.slice(0, half)}`
        : 'Error: not';
      const after = credential ? credential.slice(half) : ' logged in';
      const script = `
        const fs = require('node:fs');
        const ack = ${JSON.stringify(ack)};
        const waiting = setInterval(() => {
          if (!fs.existsSync(ack)) return;
          clearInterval(waiting);
          fs.writeSync(2, ${JSON.stringify(after + (padding ? '. ' + padding : ''))});
          process.exitCode = 1;
        }, 5);
        fs.writeSync(2, ${JSON.stringify(STDERR_PROGRESS + padding + before)});
      `;
      const events: RunnerCallEvent[] = [];
      let output = '';
      let acknowledged = false;
      const failure = await thrownBy(
        collectProgram(script, {
          credentialValues: credential ? [credential] : [],
          onCallEvent: (event) => events.push(event),
          onStderr: (chunk) => {
            output += chunk;
            if (!acknowledged && output.includes('Error: not')) {
              acknowledged = true;
              writeFileSync(ack, '');
            }
          },
        }),
      );

      const words = credential ? `${SIGN_IN_REFUSAL} for ***REDACTED***` : SIGN_IN_REFUSAL;
      if (padding) {
        expect(output).toContain(words);
        expect(thrownSeatFailure(failure).classification).toEqual({
          class: 'account',
          cause: 'auth',
        });
        expect(runnerCallErrors(events).at(-1)?.error.message).toContain(words);
        return;
      }
      expect(output.endsWith(words)).toBe(true);
      expectRefusal(failure, events, words);
      if (credential) {
        const terminal = runnerCallErrors(events).at(-1);
        expect(terminal).toBeDefined();
        const record =
          terminal &&
          runnerCallLogEntry(terminal, {
            rootDir: dir,
            phase: 'implementing',
            sequence: events.length,
          });
        expect([
          output,
          JSON.stringify(events),
          JSON.stringify(record),
          JSON.stringify(failure),
        ]).toEqual(Array.from({ length: 4 }, () => expect.not.stringContaining(credential)));
      }
    });
  });

  it('keeps the original diagnostic for a short refusal', async () => {
    const stderr = `Checking the workspace.\n${SIGN_IN_REFUSAL}\n`;
    const events: RunnerCallEvent[] = [];
    const failure = await thrownBy(
      collectProgram(stderrProgram(stderr, 1), {
        onCallEvent: (event) => events.push(event),
      }),
    );

    expectRefusal(failure, events, `Checking the workspace. ${SIGN_IN_REFUSAL}`);
    expect(failure).toMatchObject({ data: { stderr } });
  });

  it('keeps a successful exit after diagnostic-looking stderr', async () => {
    const result = await collectProgram(
      stderrProgram(`${SIGN_IN_REFUSAL}\n`, 0) + "process.stdout.write('ready\\n');",
    );

    expect(result).toMatchObject({ status: 'completed', text: expect.stringContaining('ready') });
  });

  it('keeps an ordinary exit after a successful sign-in notice', async () => {
    const stderr = 'Sign in was successful.\nError: workspace index is corrupt.\n';
    const failure = await thrownBy(collectProgram(stderrProgram(stderr, 1)));

    expect(failure).toMatchObject({
      kind: 'process-output',
      message: `${EXIT_PREFIX}Sign in was successful. Error: workspace index is corrupt.`,
      data: { code: 1, stderr },
    });
    expect(thrownSeatFailure(failure).classification).toEqual({ class: 'other' });
  });

  it.each([
    ['stop', 'operation-aborted', 'aborted', 'runner_interrupted'],
    ['timeout', 'command-timeout', 'timeout', 'command-timeout'],
    ['incomplete prompt', 'prompt-transport-error', 'failed', 'prompt-transport-error'],
  ] as const)('keeps %s authoritative after a late refusal', async (source, kind, status, code) => {
    const controller = new AbortController();
    const received = Promise.withResolvers<void>();
    const events: RunnerCallEvent[] = [];
    if (source === 'timeout') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
    }
    const program = stderrProgram(`${STDERR_PROGRESS}${SIGN_IN_REFUSAL}\n`, 0);
    const incomplete = source === 'incomplete prompt';
    let stderr = '';
    const pending = thrownBy(
      collectProgram(incomplete ? program : `${program}setInterval(() => {}, 60_000);`, {
        ...(incomplete && { stdin: 'prompt context\n'.repeat(100_000) }),
        ...(source === 'timeout' && { timeoutMs: 500 }),
        signal: controller.signal,
        onCallEvent: (event) => events.push(event),
        onStderr: (chunk) => {
          stderr += chunk;
          if (stderr.includes(`${SIGN_IN_REFUSAL}\n`)) received.resolve();
        },
      }),
    );
    if (!incomplete) {
      await Promise.race([received.promise, pending]);
      if (source === 'timeout') await vi.advanceTimersToNextTimerAsync();
      else controller.abort();
    }

    await expect(pending).resolves.toMatchObject({ kind });
    expect(runnerCallErrors(events)).toEqual([
      expect.objectContaining({ status, error: expect.objectContaining({ code }) }),
    ]);
  });

  it('records the late refusal in place of a parsed stream-json failure', async () => {
    const events: RunnerCallEvent[] = [];
    const failure = await thrownBy(
      collectProgram(
        streamJsonProgram([{ type: 'result', is_error: true, result: 'Request failed' }]) +
          stderrProgram(`${STDERR_PROGRESS}${SIGN_IN_REFUSAL}\n`, 1),
        { format: 'stream-json', onCallEvent: (event) => events.push(event) },
      ),
    );

    expect(runnerCallErrors(events)).toHaveLength(1);
    expectRefusal(failure, events);
  });

  it('retains refusals after CR progress and on overlong lines, and completes after 8 MiB of CR progress', async () => {
    for (const stderr of [
      `${STDERR_PROGRESS.replaceAll('\n', '\r')}${SIGN_IN_REFUSAL}\r`,
      `${'progress '.repeat(2223)}${SIGN_IN_REFUSAL}\n`,
    ]) {
      const events: RunnerCallEvent[] = [];
      const failure = await thrownBy(
        collectProgram(stderrProgram(stderr, 1), {
          onCallEvent: (event) => events.push(event),
        }),
      );
      expect.soft(thrownSeatFailure(failure).classification).toEqual({
        class: 'account',
        cause: 'auth',
      });
      const terminal = runnerCallErrors(events).at(-1);
      expect.soft(terminal?.error.message).toContain(SIGN_IN_REFUSAL);
      expect.soft(failure).toMatchObject({ message: terminal?.error.message });
    }

    const result = await collectProgram(
      `const { writeSync } = require('node:fs');
       const frame = 'progress'.padEnd(1023) + '\\r';
       for (let i = 0; i < 8192; i++) writeSync(2, frame);`,
    );
    expect(result.status).toBe('completed');
  });

  it.each([
    ['usage limit reached', SIGN_IN_REFUSAL],
    [SIGN_IN_REFUSAL, 'usage limit reached'],
  ])('retains auth over quota with %s first', async (first, second) => {
    const events: RunnerCallEvent[] = [];
    const failure = await thrownBy(
      collectProgram(stderrProgram(`${STDERR_PROGRESS}${first}\n${second}\n`, 1), {
        onCallEvent: (event) => events.push(event),
      }),
    );

    expectRefusal(failure, events);
  });
});

describe('spawnAndCollect', () => {
  it('redacts selected environment credentials from result and live callbacks', async () => {
    const credential = 'opaque-spawn-credential-canary-7d93c612';
    const events: RunnerCallEvent[] = [];
    const output: string[] = [];
    const stderr: string[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: [
        '-e',
        `process.stdout.write(JSON.stringify({type:'result',result:${JSON.stringify(credential)}})+'\\n');process.stderr.write(${JSON.stringify(`debug ${credential}`)})`,
      ],
      cwd: '.',
      env: { ...process.env, OPENAI_API_KEY: credential },
      format: 'stream-json',
      onText: (text) => output.push(text),
      onStderr: (text) => stderr.push(text),
      onCallEvent: (event) => events.push(event),
    });

    const persisted = JSON.stringify({ result, events, output, stderr });
    expect(persisted).not.toContain(credential);
    expect(persisted).toContain('***REDACTED***');
    expect(result.text).toContain('***REDACTED***');

    const failureEvents: RunnerCallEvent[] = [];
    await expect(
      spawnAndCollect({
        callContext: callContext(),
        command: 'node',
        args: ['-e', `process.stderr.write(${JSON.stringify(credential)});process.exit(2)`],
        cwd: '.',
        env: { ...process.env, OPENAI_API_KEY: credential },
        onCallEvent: (event) => failureEvents.push(event),
      }),
    ).rejects.toThrow('***REDACTED***');
    expect(JSON.stringify(failureEvents)).not.toContain(credential);
  });

  it('rejects invalid hard deadlines as typed errors without leaking declared values', async () => {
    const declaredValue = 'invalid-hard-deadline-value-canary-7c3d';
    let callbackCalled = false;
    let failure: unknown;

    try {
      await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: ['-e', 'process.stdout.write(process.env.CUSTOM_PUBLIC_VALUE)'],
        cwd: process.cwd(),
        env: { CUSTOM_PUBLIC_VALUE: declaredValue },
        credentialValues: [declaredValue],
        redact: createCustomRunnerRedactor([declaredValue]),
        timeoutMs: -1,
        onText: () => {
          callbackCalled = true;
        },
      });
    } catch (error) {
      failure = error;
    }

    expect(spawnCollectError.isInvalidHardDeadline(failure)).toBe(true);
    expect(failure).toMatchObject({
      kind: 'runner-invalid-timeout',
      message: 'Runner hard deadline must be a positive finite number of milliseconds.',
      data: { timeoutMs: -1 },
    });
    expect(callbackCalled).toBe(false);
    expect(
      JSON.stringify(
        failure instanceof Error
          ? { message: failure.message, enumerable: Object.fromEntries(Object.entries(failure)) }
          : failure,
      ),
    ).not.toContain(declaredValue);
  });

  it('keeps a declared value split between structured assistant and final output off every observable surface', async () => {
    const declaredValue = 'structured-assistant-final-value-canary-a91f';
    const splitAt = 'structured-assistant-final-'.length;
    const assistantText = `assistant: ${declaredValue.slice(0, splitAt)}`;
    const finalText = `assistant: ${declaredValue}`;
    const callbacks: string[] = [];
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        [
          "const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
          `emit(${JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: assistantText }] },
          })});`,
          `emit(${JSON.stringify({ type: 'result', result: finalText, is_error: true })});`,
        ].join(''),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [declaredValue],
      redact: createCustomRunnerRedactor([declaredValue]),
      onText: (text) => callbacks.push(text),
      onCallEvent: (event) => events.push(event),
    });

    const observed = JSON.stringify({
      callbacks,
      result,
      events,
      errors: runnerCallErrors(events),
    });

    expect(result).toMatchObject({
      status: 'failed',
      text: 'assistant: ***REDACTED***',
      error: { code: 'runner_result_error', message: 'assistant: ***REDACTED***' },
    });
    expect(callbacks.join('')).toBe('assistant: ***REDACTED***');
    expect(observed).not.toContain(declaredValue.slice(0, splitAt));
    expect(observed).not.toContain(declaredValue.slice(splitAt));
  });

  it('redacts fragmented stream-json tool input before callback, event, protected, and session-log surfaces', async () => {
    const canary = 'tool-input-stream-fragment-canary-6f2a';
    const splitAt = 'tool-input-stream-'.length;
    const callbackEvents: RunnerCallEvent[] = [];
    const records = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'tool-real', name: 'Write', input: {} },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: {
            type: 'input_json_delta',
            partial_json: `{"value":"${canary.slice(0, splitAt)}`,
          },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'tool-parallel', name: 'Read', input: {} },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"path":"src/app.ts"}' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: {
            type: 'input_json_delta',
            partial_json: `${canary.slice(splitAt)}"}`,
          },
        },
      },
      { type: 'result', result: 'runner failed', is_error: true },
    ];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        `for (const record of ${JSON.stringify(records)}) process.stdout.write(JSON.stringify(record) + '\\n');`,
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [canary],
      redact: createCustomRunnerRedactor([canary]),
      onCallEvent: (event) => callbackEvents.push(event),
    });

    const projected = callbackEvents.flatMap((event, index) =>
      projectRunnerCallEvents(event, {
        rootDir: process.cwd(),
        phase: 'planning',
        sequence: index + 1,
      }),
    );
    const protectedEvents = projected.map((event) => boundEngineEventForConsumer(event, 'tui'));
    const sessionEntries = callbackEvents.map((event, index) =>
      runnerCallLogEntry(event, {
        rootDir: process.cwd(),
        phase: 'planning',
        sequence: index + 1,
      }),
    );
    const observed = JSON.stringify({
      callbackEvents,
      events: callbackEvents,
      protectedEvents,
      result,
      sessionEntries,
    });
    const toolDeltas = callbackEvents.filter((event) => event.type === 'call_tool_use_delta');

    expect(result.status).toBe('failed');
    expect(
      toolDeltas.map(({ toolUseId, name, inputDelta }) => ({ toolUseId, name, inputDelta })),
    ).toEqual([
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '{}' },
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '{"value":"' },
      { toolUseId: 'tool-parallel', name: 'Read', inputDelta: '{}' },
      { toolUseId: 'tool-parallel', name: 'Read', inputDelta: '{"path":"src/app.ts"}' },
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '***REDACTED***"}' },
    ]);
    expect(observed).not.toContain(canary);
    expect(observed).not.toContain(canary.slice(0, splitAt));
    expect(observed).not.toContain(canary.slice(splitAt));
    expect(observed).toContain('***REDACTED***');
  });

  it('keeps a tool-input redaction boundary across an unrelated stream-json text delta', async () => {
    const canary = 'tool-input-interleaved-text-canary-45af';
    const splitAt = 'tool-input-interleaved-'.length;
    const callbacks: string[] = [];
    const callbackEvents: RunnerCallEvent[] = [];
    const records = [
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'tool-real', name: 'Write', input: {} },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: {
            type: 'input_json_delta',
            partial_json: `{"value":"${canary.slice(0, splitAt)}`,
          },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'unrelated assistant text' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: {
            type: 'input_json_delta',
            partial_json: `${canary.slice(splitAt)}"}`,
          },
        },
      },
      { type: 'result', result: 'done' },
    ];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        `for (const record of ${JSON.stringify(records)}) process.stdout.write(JSON.stringify(record) + '\\n');`,
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [canary],
      redact: createCustomRunnerRedactor([canary]),
      onText: (text) => callbacks.push(text),
      onCallEvent: (event) => callbackEvents.push(event),
    });

    const projected = callbackEvents.flatMap((event, index) =>
      projectRunnerCallEvents(event, {
        rootDir: process.cwd(),
        phase: 'planning',
        sequence: index + 1,
      }),
    );
    const protectedEvents = projected.map((event) => boundEngineEventForConsumer(event, 'tui'));
    const sessionEntries = callbackEvents.map((event, index) =>
      runnerCallLogEntry(event, {
        rootDir: process.cwd(),
        phase: 'planning',
        sequence: index + 1,
      }),
    );
    const toolDeltas = callbackEvents.filter((event) => event.type === 'call_tool_use_delta');
    const observed = JSON.stringify({
      callbacks,
      callbackEvents,
      protectedEvents,
      result,
      sessionEntries,
    });

    expect(result).toMatchObject({ status: 'completed', text: 'done' });
    expect(
      toolDeltas.map(({ toolUseId, name, inputDelta }) => ({ toolUseId, name, inputDelta })),
    ).toEqual([
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '{}' },
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '{"value":"' },
      { toolUseId: 'tool-real', name: 'Write', inputDelta: '***REDACTED***"}' },
    ]);
    expect(callbacks.join('')).toBe('unrelated assistant tex***REDACTED***');
    expect(observed).not.toContain(canary);
    expect(observed).not.toContain(canary.slice(0, splitAt));
    expect(observed).not.toContain(canary.slice(splitAt));
  });

  it('fails closed and reaps the process tree when concurrent structured tool-input state exceeds its bound', async () => {
    const canary = 'tool-input-capacity-stream-canary-62bc';
    const splitAt = 'tool-input-capacity-'.length;
    const prefix = canary.slice(0, splitAt);
    const suffix = canary.slice(splitAt);
    const callbacks: string[] = [];
    const callbackEvents: RunnerCallEvent[] = [];
    let leaderPid = 0;
    let descendantPid = 0;
    let absentAtRejection: { leader: boolean; descendant: boolean } | undefined;
    let result: Awaited<ReturnType<typeof spawnAndCollect>> | undefined;
    let failure: unknown;
    const processIsAbsent = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    const program = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });`,
      "const emit = (record) => process.stdout.write(JSON.stringify(record) + '\\n');",
      "emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'pids:' + process.pid + ':' + child.pid }] } });",
      `const prefix = ${JSON.stringify(`{"value":"${prefix}`)};`,
      `const suffix = ${JSON.stringify(`${suffix}"}`)};`,
      `for (let index = 0; index < ${CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE}; index += 1) {`,
      "  emit({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: prefix } } });",
      '}',
      `emit({ type: 'stream_event', event: { type: 'content_block_delta', index: ${CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE}, delta: { type: 'input_json_delta', partial_json: prefix } } });`,
      "emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: suffix } } });",
      'setInterval(() => {}, 60_000);',
    ].join('');

    try {
      result = await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: ['-e', program],
        cwd: process.cwd(),
        format: 'stream-json',
        credentialValues: [canary],
        redact: createCustomRunnerRedactor([canary]),
        onText: (text) => {
          callbacks.push(text);
          const match = /^pids:(\d+):(\d+)$/.exec(text);
          if (match?.[1] === undefined || match[2] === undefined) return;
          leaderPid = Number.parseInt(match[1], 10);
          descendantPid = Number.parseInt(match[2], 10);
        },
        onCallEvent: (event) => callbackEvents.push(event),
      });
    } catch (error) {
      failure = error;
      absentAtRejection = {
        leader: processIsAbsent(leaderPid),
        descendant: processIsAbsent(descendantPid),
      };
    }

    try {
      const projected = callbackEvents.flatMap((event, index) =>
        projectRunnerCallEvents(event, {
          rootDir: process.cwd(),
          phase: 'planning',
          sequence: index + 1,
        }),
      );
      const protectedEvents = projected.map((event) => boundEngineEventForConsumer(event, 'tui'));
      const sessionEntries = callbackEvents.map((event, index) =>
        runnerCallLogEntry(event, {
          rootDir: process.cwd(),
          phase: 'planning',
          sequence: index + 1,
        }),
      );
      const observedFailure =
        failure instanceof Error
          ? {
              kind: (failure as Error & { kind?: unknown }).kind,
              message: failure.message,
              data: (failure as Error & { data?: unknown }).data,
            }
          : failure;
      const observed = JSON.stringify({
        callbacks,
        callbackEvents,
        protectedEvents,
        sessionEntries,
        result,
        failure: observedFailure,
      });

      expect(result).toBeUndefined();
      expect(failure).toMatchObject({ kind: 'custom-runner-tool-input-state-limit' });
      expect(runnerCallErrors(callbackEvents)).toEqual([
        expect.objectContaining({
          status: 'failed',
          partial: false,
          error: expect.objectContaining({ code: 'custom-runner-tool-input-state-limit' }),
        }),
      ]);
      expect(callbackEvents.some((event) => event.type === 'call_completed')).toBe(false);
      expect(leaderPid).toBeGreaterThan(1);
      expect(descendantPid).toBeGreaterThan(1);
      expect(absentAtRejection).toEqual({ leader: true, descendant: true });
      expect(observed).not.toContain(canary);
      expect(observed).not.toContain(prefix);
      expect(observed).not.toContain(suffix);
    } finally {
      for (const pid of [leaderPid, descendantPid]) {
        if (pid <= 1 || processIsAbsent(pid)) continue;
        process.kill(pid, 'SIGKILL');
      }
    }
  });

  it('redacts declared values from enumerable process-failure data before any controlled surface observes it', async () => {
    const declaredValue = 'enumerable-error-value-canary-83de';
    const callbacks: string[] = [];
    const events: RunnerCallEvent[] = [];
    let failure: unknown;

    try {
      await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: [
          '-e',
          'const value = process.env.CUSTOM_PUBLIC_VALUE;process.stdout.write("stdout-" + value);process.stderr.write("stderr-" + value);process.exit(2);',
        ],
        cwd: process.cwd(),
        env: { CUSTOM_PUBLIC_VALUE: declaredValue },
        credentialValues: [declaredValue],
        redact: createCustomRunnerRedactor([declaredValue]),
        onText: (value) => callbacks.push(value),
        onStderr: (value) => callbacks.push(value),
        onCallEvent: (event) => events.push(event),
      });
    } catch (error) {
      failure = error;
    }

    const observedFailure =
      failure instanceof Error || failure instanceof DOMException
        ? {
            name: failure.name,
            message: failure.message,
            enumerable: Object.fromEntries(Object.entries(failure)),
          }
        : failure;
    const observed = JSON.stringify({
      callbacks: callbacks.join(''),
      events,
      failure: observedFailure,
    });

    expect(failure).toMatchObject({ kind: 'process-output' });
    expect(observed).not.toContain(declaredValue);
  });

  it('redacts credentials read from a bridged state file in the collector path', async () => {
    await withTempDir('splitbrief-collector-state-host', async (hostHome) => {
      await withTempDir('splitbrief-collector-state-project', async (projectDir) => {
        const credential = 'bridged-collector-state-canary-90e2';
        mkdirSync(join(hostHome, '.codex'), { recursive: true });
        writeFileSync(join(hostHome, '.codex', 'auth.json'), JSON.stringify({ token: credential }));
        const previousHome = process.env.HOME;
        process.env.HOME = hostHome;
        try {
          const env = await createRunnerSandboxEnv(
            projectDir,
            { kind: 'cli', tool: 'codex' },
            'implementer',
          );
          const events: RunnerCallEvent[] = [];
          const result = await spawnAndCollect({
            callContext: callContext(),
            command: 'node',
            args: [
              '-e',
              "const fs=require('node:fs');const path=require('node:path');const token=JSON.parse(fs.readFileSync(path.join(process.env.HOME,'.codex','auth.json'),'utf8')).token;process.stdout.write(token+'\\n');process.stderr.write('state='+token)",
            ],
            cwd: projectDir,
            env,
            onCallEvent: (event) => events.push(event),
          });
          const persisted = JSON.stringify({ result, events });
          expect(persisted).not.toContain(credential);
          expect(persisted).toContain('***REDACTED***');
        } finally {
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
        }
      });
    });
  });

  it('collects parsed text from lines', async () => {
    const outputChunks: string[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'echo',
      args: ['collected'],
      cwd: '.',
      notFoundMessage: 'echo not found',
      onText: (text) => outputChunks.push(text),
    });

    expect(result.text).toContain('collected');
    expect(outputChunks.join('')).toContain('collected');
  });

  it('emits one failed terminal before rethrowing command-not-found', async () => {
    const events: RunnerCallEvent[] = [];

    await expect(
      spawnAndCollect({
        callContext: callContext(),
        command: 'nonexistent-command-xyz',
        args: [],
        cwd: process.cwd(),
        notFoundMessage: 'missing command',
        onCallEvent: (event) => events.push(event),
      }),
    ).rejects.toThrow('missing command');

    const errors = runnerCallErrors(events);
    expect(runnerCallTerminals(events)).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      status: 'failed',
      error: { code: 'command-not-found', message: 'missing command' },
      partial: false,
    });
    const operations = replayRunnerCallEventsIntoOperations(events);
    expect(operations.active).toBeNull();
    expect(operations.last).toMatchObject({
      callId: errors[0]?.callId,
      status: 'failed',
      reason: 'missing command',
    });
  });

  it('emits one failed terminal before rethrowing a non-abort process failure', async () => {
    const events: RunnerCallEvent[] = [];

    await expect(
      spawnAndCollect({
        callContext: callContext(),
        command: 'node',
        args: ['-e', 'console.log("partial"); process.exit(2)'],
        cwd: process.cwd(),
        onCallEvent: (event) => events.push(event),
      }),
    ).rejects.toMatchObject({ kind: 'process-output' });

    const errors = runnerCallErrors(events);
    expect(runnerCallTerminals(events)).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      status: 'failed',
      error: { code: 'process-output', message: expect.stringContaining('exited with code 2') },
      partial: true,
    });
    const operations = replayRunnerCallEventsIntoOperations(events);
    expect(operations.active).toBeNull();
    expect(operations.last).toMatchObject({
      callId: errors[0]?.callId,
      status: 'failed',
      reason: expect.stringContaining('exited with code 2'),
      partial: true,
    });
  });

  it('records a call the user stops as stopped by you', async () => {
    const controller = new AbortController();
    const events: RunnerCallEvent[] = [];

    await expect(
      spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000)'],
        cwd: process.cwd(),
        signal: controller.signal,
        onText: () => controller.abort(),
        onCallEvent: (event) => events.push(event),
      }),
    ).rejects.toBeDefined();

    expect(runnerCallErrors(events)).toEqual([
      expect.objectContaining({
        status: 'aborted',
        error: { code: 'runner_interrupted', message: 'stopped by you' },
      }),
    ]);
  });

  it('buffers stderr chunks without promoting them to result warnings by default', async () => {
    const stderrChunks: string[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: [
        '-e',
        'process.stderr.write("first "); process.stderr.write("line\\nsecond"); process.stderr.write(" line\\n")',
      ],
      cwd: process.cwd(),
      onStderr: (chunk) => stderrChunks.push(chunk),
    });

    expect(stderrChunks.join('')).toBe('first line\nsecond line\n');
    expect(result.warnings).toEqual([]);
  });

  it('flushes warning-like trailing stderr as a bounded status warning', async () => {
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: ['-e', 'process.stderr.write("trailing warning")'],
      cwd: process.cwd(),
    });

    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'stderr_diagnostic',
        source: 'stderr',
        surface: 'status',
        channel: 'stderr',
        message: 'trailing warning',
      }),
    ]);
  });

  // G-23 synthetic strictness for the custom text-exit path: unlike the structured-terminal CLI
  // guard, this collector sees no terminal event mid-stream, so a warning frame that trails a
  // successful result is recorded, not suppressed. The observed custom-run sequence is still
  // unproven live; this test only pins the contract the current collector provides.
  it('keeps a warning frame that trails a successful result in a stream-json run', async () => {
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        [
          "const emit=(event)=>process.stdout.write(JSON.stringify(event)+'\\n');",
          "emit({type:'result',result:'done'});",
          "emit({type:'system',subtype:'model_fallback',original_model:'claude-opus-5-5',fallback_model:'claude-sonnet-5',trigger:'overloaded'});",
        ].join(''),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      onCallEvent: (event) => events.push(event),
    });

    expect(result.status).toBe('completed');
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'claude_fallback',
        message: 'claude-opus-5-5 → claude-sonnet-5 (overloaded)',
        originalModel: 'claude-opus-5-5',
        fallbackModel: 'claude-sonnet-5',
      }),
    );
    expect(
      events.some(
        (event) => event.type === 'call_warning' && event.warning.code === 'claude_fallback',
      ),
    ).toBe(true);
  });

  it('reaps the process tree when an oversized diagnostic becomes fatal', async () => {
    let descendantPid = 0;
    let descendantAliveOnWarning = false;
    const program = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });",
      'child.unref();',
      'process.stderr.write("descendant:" + child.pid + "\\n");',
      'process.stderr.write("x".repeat(9000));',
    ].join('');
    try {
      const result = await spawnAndCollect({
        callContext: callContext(),
        command: 'node',
        args: ['-e', program],
        cwd: process.cwd(),
        onStderr: (chunk) => {
          const match = /descendant:(\d+)/.exec(chunk);
          if (match?.[1] !== undefined) descendantPid = Number.parseInt(match[1], 10);
        },
        onCallEvent: (event) => {
          if (event.type === 'call_warning' && event.warning.code === 'stderr_line_overflow') {
            try {
              process.kill(descendantPid, 0);
              descendantAliveOnWarning = true;
            } catch {
              descendantAliveOnWarning = false;
            }
          }
        },
      });

      expect(result.status).toBe('completed');
      expect(result.warnings.filter((w) => w.code === 'stderr_line_overflow')).toHaveLength(1);
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          code: 'stderr_line_overflow',
          severity: 'warning',
          source: 'provider',
          surface: 'activity',
          message: 'A line of the tool error output longer than 8 KB was skipped.',
        }),
      );
      expect(descendantPid).toBeGreaterThan(1);
      expect(descendantAliveOnWarning).toBe(true);
    } finally {
      if (descendantPid > 1) {
        try {
          process.kill(descendantPid, 'SIGKILL');
        } catch {}
      }
    }
  });

  it('parses a stream-json line above 1 MiB and completes on the terminal result', async () => {
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: [
        '-e',
        [
          `process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"x".repeat(${1024 * 1024 + 100})}]}}) + "\\n");`,
          `process.stdout.write(JSON.stringify({type:"result",result:"valid terminal output"}) + "\\n");`,
        ].join(''),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
    });

    expect(result.status).toBe('completed');
    expect(result.text).toBe('valid terminal output');
    expect(result.warnings).toEqual([]);
  });

  it('returns a plain-text stdout line above 1 MiB whole', async () => {
    const lineBytes = 1024 * 1024 + 100;
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: [
        '-e',
        `process.stdout.write("x".repeat(${lineBytes}) + "\\n"); process.stdout.write("plain output\\n");`,
      ],
      cwd: process.cwd(),
    });

    expect(result.status).toBe('completed');
    expect(result.text.length).toBe(lineBytes + '\nplain output\n'.length);
    expect(result.text.endsWith('x\nplain output\n')).toBe(true);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'runner_call_text_limit', surface: 'debug' }),
    ]);
  });

  it('caps aggregate parsed stdout and reaps the producer on event overflow', async () => {
    const events: RunnerCallEvent[] = [];
    let descendantPid = 0;
    let descendantAliveOnWarning = false;
    const program = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });",
      'child.unref();',
      'process.stderr.write("descendant:" + child.pid + "\\n");',
      'for (let i = 0; i < 4200; i += 1) process.stdout.write("x\\n");',
      'process.stdout.write(JSON.stringify({ type: "result", result: "done" }) + "\\n");',
    ].join('');
    try {
      const result = await spawnAndCollect({
        callContext: callContext(),
        command: 'node',
        args: ['-e', program],
        cwd: process.cwd(),
        format: 'stream-json',
        onText: (text) => {
          if (text.startsWith('descendant:')) {
            descendantPid = Number.parseInt(text.slice('descendant:'.length), 10);
          }
        },
        onStderr: (chunk) => {
          const match = /descendant:(\d+)/.exec(chunk);
          if (match?.[1] !== undefined) descendantPid = Number.parseInt(match[1], 10);
        },
        onCallEvent: (event) => {
          events.push(event);
          if (event.type === 'call_warning') {
            try {
              process.kill(descendantPid, 0);
              descendantAliveOnWarning = true;
            } catch {
              descendantAliveOnWarning = false;
            }
          }
        },
      });

      expect(result.status).toBe('completed');
      expect(result.text).toBe('done');
      expect(result.error).toBeNull();
      expect(descendantPid).toBeGreaterThan(1);
      expect(descendantAliveOnWarning).toBe(true);
    } finally {
      if (descendantPid > 1) {
        try {
          process.kill(descendantPid, 'SIGKILL');
        } catch {}
      }
    }
  });

  it('idle warnings emit call_stalled and call_stall_cleared events', async () => {
    vi.useFakeTimers();
    try {
      const events: RunnerCallEvent[] = [];
      const promise = spawnAndCollect({
        callContext: callContext(),
        command: 'node',
        args: ['-e', 'setTimeout(() => { console.log("late output"); }, 50)'],
        cwd: process.cwd(),
        onCallEvent: (event) => events.push(event),
        idle: { warnMs: 1_000, killMs: 600_000 },
      });

      vi.advanceTimersByTime(1_000);
      vi.useRealTimers();
      const result = await promise;

      expect(result.status).toBe('completed');
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'call_stalled', silentMs: 1_000 }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: 'call_stall_cleared' }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('an idle-killed call fails with no-progress-cut and leaves no process behind', async () => {
    const events: RunnerCallEvent[] = [];
    let leaderPid = 0;
    let absentAtRejection: boolean | undefined;
    const processIsAbsent = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    const leaderProgram = [
      'process.stdout.write(String(process.pid) + "\\n");',
      'setInterval(() => {}, 60_000);',
    ].join('');
    const promise = spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: ['-e', leaderProgram],
      cwd: process.cwd(),
      onText: (text) => {
        const pid = Number.parseInt(text.trim(), 10);
        if (Number.isInteger(pid)) leaderPid = pid;
      },
      onCallEvent: (event) => events.push(event),
      idle: { warnMs: 500, killMs: 1_000 },
    });
    const observedRejection = promise.catch((error: unknown) => {
      absentAtRejection = processIsAbsent(leaderPid);
      throw error;
    });

    try {
      await expect(observedRejection).rejects.toMatchObject({ kind: 'command-idle-timeout' });

      expect(leaderPid).toBeGreaterThan(1);
      expect(absentAtRejection).toBe(true);

      const errors = runnerCallErrors(events);
      expect(runnerCallTerminals(events)).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        status: 'failed',
        error: {
          code: 'no-progress-cut',
          message: expect.stringContaining('sent no output for 0:01; SPLITBRIEF stopped it'),
        },
      });
    } finally {
      if (leaderPid > 1 && !processIsAbsent(leaderPid)) process.kill(leaderPid, 'SIGKILL');
    }
  });

  it('enforces a hard deadline despite chatty output and reaps a stubborn process tree', async () => {
    const declaredValue = 'deadline-value-canary-c5e1';
    const events: RunnerCallEvent[] = [];
    const callbacks: string[] = [];
    let leaderPid = 0;
    let descendantPid = 0;
    let absentAtRejection: { leader: boolean; descendant: boolean } | undefined;
    let failure: unknown;
    const processIsAbsent = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    const pidDir = createTempDir('spawn-collect-deadline');
    const pidFile = join(pidDir, 'tree.pid');
    const program = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 60_000)'], { stdio: 'ignore' });",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + ':' + String(child.pid));`,
      'process.stdout.write(process.env.CUSTOM_PUBLIC_VALUE + "\\n");',
      'setInterval(() => process.stdout.write("chatty\\n"), 5);',
    ].join('');
    const startedAt = Date.now();
    const pending = spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: ['-e', program],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      idle: { warnMs: 4_000, killMs: 8_000 },
      env: { CUSTOM_PUBLIC_VALUE: declaredValue },
      credentialValues: [declaredValue],
      redact: createCustomRunnerRedactor([declaredValue]),
      onText: (text) => callbacks.push(text),
      onCallEvent: (event) => events.push(event),
    });
    const observedRejection = pending.catch((error: unknown) => {
      failure = error;
      const [leader = '', descendant = ''] = readFileSync(pidFile, 'utf8').split(':');
      leaderPid = Number.parseInt(leader, 10);
      descendantPid = Number.parseInt(descendant, 10);
      absentAtRejection = {
        leader: processIsAbsent(leaderPid),
        descendant: processIsAbsent(descendantPid),
      };
      throw error;
    });

    try {
      await expect(observedRejection).rejects.toMatchObject({ kind: 'command-timeout' });

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      expect(leaderPid).toBeGreaterThan(1);
      expect(descendantPid).toBeGreaterThan(1);
      expect(absentAtRejection).toEqual({ leader: true, descendant: true });
      expect(runnerCallErrors(events)).toEqual([
        expect.objectContaining({
          status: 'timeout',
          error: expect.objectContaining({ code: 'command-timeout' }),
        }),
      ]);
      const observedFailure =
        failure instanceof Error || failure instanceof DOMException
          ? {
              name: failure.name,
              message: failure.message,
              enumerable: Object.fromEntries(Object.entries(failure)),
            }
          : failure;
      expect(JSON.stringify({ callbacks, events, failure: observedFailure })).not.toContain(
        declaredValue,
      );
    } finally {
      for (const pid of [leaderPid, descendantPid]) {
        if (pid <= 1 || processIsAbsent(pid)) continue;
        process.kill(pid, 'SIGKILL');
      }
      cleanupTempDir(pidDir);
    }
  }, 30_000);

  it('clears hard-deadline timers after a successful collection', async () => {
    vi.useFakeTimers();
    try {
      const result = await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: ['-e', 'process.stdout.write("done\\n")'],
        cwd: process.cwd(),
        timeoutMs: 60_000,
      });

      expect(result.status).toBe('completed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an external TimeoutError abort classified as aborted and reaps its process tree', async () => {
    const controller = new AbortController();
    const declaredValue = 'external-timeout-value-canary-4ab9';
    const events: RunnerCallEvent[] = [];
    let leaderPid = 0;
    let descendantPid = 0;
    const processIsAbsent = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    const program = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' });",
      'process.stdout.write(String(process.pid) + ":" + String(child.pid) + "\\n");',
      'setInterval(() => process.stdout.write("chatty\\n"), 5);',
    ].join('');
    const pending = spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: ['-e', program],
      cwd: process.cwd(),
      timeoutMs: 60_000,
      signal: controller.signal,
      credentialValues: [declaredValue],
      redact: createCustomRunnerRedactor([declaredValue]),
      onText: (text) => {
        const match = /(\d+):(\d+)/.exec(text);
        if (match?.[1] === undefined || match[2] === undefined) return;
        leaderPid = Number.parseInt(match[1], 10);
        descendantPid = Number.parseInt(match[2], 10);
        controller.abort(new DOMException(`external-${declaredValue}`, 'TimeoutError'));
      },
      onCallEvent: (event) => events.push(event),
    });

    try {
      let failure: unknown;
      try {
        await pending;
      } catch (error) {
        failure = error;
      }
      const observedFailure =
        failure instanceof Error || failure instanceof DOMException
          ? {
              name: failure.name,
              message: failure.message,
              enumerable: Object.fromEntries(Object.entries(failure)),
            }
          : failure;

      expect(failure).toBeDefined();
      expect(leaderPid).toBeGreaterThan(1);
      expect(descendantPid).toBeGreaterThan(1);
      expect(processIsAbsent(leaderPid)).toBe(true);
      expect(processIsAbsent(descendantPid)).toBe(true);
      expect(runnerCallErrors(events)).toEqual([expect.objectContaining({ status: 'aborted' })]);
      expect(JSON.stringify({ events, failure: observedFailure })).not.toContain(declaredValue);
    } finally {
      for (const pid of [leaderPid, descendantPid]) {
        if (pid <= 1 || processIsAbsent(pid)) continue;
        process.kill(pid, 'SIGKILL');
      }
    }
  });
});

const mainText = (text: string) => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
});

const subagentText = (subagentId: string, text: string) => ({
  ...mainText(text),
  parent_tool_use_id: subagentId,
});

function streamJsonProgram(records: readonly unknown[]): string {
  const chunk = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  return `process.stdout.write(${JSON.stringify(chunk)});`;
}

function streamOrder(events: readonly RunnerCallEvent[]): string[] {
  return events.flatMap((event) => {
    switch (event.type) {
      case 'call_text_delta':
        return [
          `${event.channel}${event.subagentId === undefined ? '' : `@${event.subagentId}`}:${event.text}`,
        ];
      case 'call_tool_use_delta':
        return [`tool-delta:${event.inputDelta}`];
      case 'call_tool_use_done':
        return [`tool-done:${JSON.stringify(event.toolUse.input)}`];
      case 'call_stderr_delta':
        return [`stderr:${event.text}`];
      case 'call_completed':
      case 'call_error':
        return [event.type];
      default:
        return [];
    }
  });
}

describe('spawnAndCollect redacted stream', () => {
  it('emits the held text of a subagent before the main-loop tool result that ends it, with the declared value redacted in both', async () => {
    const declaredValue = 'subagent-order-value-canary-c41d';
    const prefix = declaredValue.slice(0, 'subagent-order-'.length);
    const suffix = declaredValue.slice(prefix.length);
    const callbacks: string[] = [];
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        streamJsonProgram([
          {
            type: 'assistant',
            message: {
              content: [
                {
                  type: 'tool_use',
                  id: 'toolu_task',
                  name: 'Task',
                  input: { prompt: `inspect ${declaredValue}` },
                },
              ],
            },
          },
          subagentText('toolu_task', `sub reads ${prefix}`),
          subagentText('toolu_task', `${suffix} then ${prefix}`),
          {
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_task' }] },
          },
          { type: 'result', result: 'done' },
        ]),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [],
      redact: createCustomRunnerRedactor([declaredValue]),
      onText: (text) => callbacks.push(text),
      onCallEvent: (event) => events.push(event),
    });

    expect(result).toMatchObject({ status: 'completed', text: 'done' });
    expect(streamOrder(events)).toEqual([
      'tool-delta:{"prompt":"inspect ***REDACTED***"}',
      'assistant@toolu_task:sub reads ',
      'assistant@toolu_task:***REDACTED*** then ',
      'assistant@toolu_task:***REDACTED***',
      'tool-done:{"prompt":"inspect ***REDACTED***"}',
      'result:done',
      'call_completed',
    ]);
    const observed = JSON.stringify({ callbacks, events, result });
    expect(observed).not.toContain(prefix);
    expect(observed).not.toContain(suffix);
  });

  it('flushes the held text of a subagent before the final result', async () => {
    const declaredValue = 'subagent-final-value-canary-93be';
    const prefix = declaredValue.slice(0, 'subagent-final-'.length);
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        streamJsonProgram([
          subagentText('toolu_sub', `sub tail ${prefix}`),
          { type: 'result', result: 'done' },
        ]),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [],
      redact: createCustomRunnerRedactor([declaredValue]),
      onCallEvent: (event) => events.push(event),
    });

    expect(result).toMatchObject({ status: 'completed', text: 'done' });
    expect(streamOrder(events)).toEqual([
      'assistant@toolu_sub:sub tail ',
      'assistant@toolu_sub:***REDACTED***',
      'result:done',
      'call_completed',
    ]);
    expect(JSON.stringify(events)).not.toContain(prefix);
  });

  it('keeps a subagent line behind main-loop text held as a possible declared value', async () => {
    const declaredValue = 'held-main-value-canary-5e09';
    const prefix = declaredValue.slice(0, 'held-main-'.length);
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        streamJsonProgram([
          mainText(`main says ${prefix}`),
          subagentText('toolu_sub', 'sub line'),
          mainText('notes'),
          { type: 'result', result: `main says ${prefix}notes` },
        ]),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [],
      redact: createCustomRunnerRedactor([declaredValue]),
      onCallEvent: (event) => events.push(event),
    });

    expect(result).toMatchObject({ status: 'completed', text: `main says ${prefix}notes` });
    expect(streamOrder(events)).toEqual([
      'assistant:main says ',
      `assistant:${prefix}`,
      'assistant@toolu_sub:sub line',
      'assistant:notes',
      'call_completed',
    ]);
  });

  it.each([
    {
      close: 'a clean exit',
      exitCode: 0,
      terminal: 'call_completed',
      text: 'main tail ***REDACTED***',
      failure: undefined,
    },
    {
      close: 'a failed exit',
      exitCode: 2,
      terminal: 'call_error',
      text: undefined,
      failure: expect.objectContaining({ kind: 'process-output' }),
    },
  ])(
    'releases the held tool input, main text, subagent text and stderr line in that order before the terminal at $close',
    async ({ exitCode, terminal, text, failure: expectedFailure }) => {
      const declaredValue = 'close-order-value-canary-71fa';
      const prefix = declaredValue.slice(0, 'close-order-'.length);
      const events: RunnerCallEvent[] = [];
      let result: Awaited<ReturnType<typeof spawnAndCollect>> | undefined;
      let failure: unknown;
      try {
        result = await spawnAndCollect({
          callContext: callContext(),
          command: process.execPath,
          args: [
            '-e',
            [
              `process.stderr.write(${JSON.stringify(`warn tail ${prefix}`)});`,
              streamJsonProgram([
                subagentText('toolu_sub', `sub tail ${prefix}`),
                {
                  type: 'stream_event',
                  event: {
                    type: 'content_block_start',
                    content_block: { type: 'tool_use', id: 'tool-w', name: 'Write', input: {} },
                  },
                },
                {
                  type: 'stream_event',
                  event: {
                    type: 'content_block_delta',
                    index: 1,
                    delta: { type: 'input_json_delta', partial_json: `{"value":"${prefix}` },
                  },
                },
                mainText(`main tail ${prefix}`),
              ]),
              `process.exitCode = ${exitCode};`,
            ].join(''),
          ],
          cwd: process.cwd(),
          format: 'stream-json',
          credentialValues: [],
          redact: createCustomRunnerRedactor([declaredValue]),
          onCallEvent: (event) => events.push(event),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toEqual(expectedFailure);
      expect(result?.text).toBe(text);
      expect(streamOrder(events)).toEqual([
        'assistant@toolu_sub:sub tail ',
        'tool-delta:{}',
        'tool-delta:{"value":"',
        'assistant:main tail ',
        'tool-delta:***REDACTED***',
        'assistant:***REDACTED***',
        'assistant@toolu_sub:***REDACTED***',
        'stderr:warn tail ***REDACTED***',
        terminal,
      ]);
    },
  );

  it('releases the held main text and the stderr line before the result of a call that its tool-call limit stops', async () => {
    await withTempDir('splitbrief-collect-limit-close', async (dir) => {
      const declaredValue = 'stop-close-value-canary-2d8b';
      const prefix = declaredValue.slice(0, 'stop-close-'.length);
      const stderrRead = join(dir, 'stderr-read');
      const stderr: string[] = [];
      const events: RunnerCallEvent[] = [];
      const result = await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: [
          '-e',
          [
            "process.stderr.write('limit warning');",
            "const fs = require('node:fs');",
            `const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(stderrRead)})) return; clearInterval(wait);`,
            streamJsonProgram([
              mainText(`main tail ${prefix}`),
              {
                type: 'user',
                message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a' }] },
              },
              {
                type: 'user',
                message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b' }] },
              },
            ]),
            'setInterval(() => {}, 60_000); }, 5);',
          ].join(''),
        ],
        cwd: process.cwd(),
        format: 'stream-json',
        credentialValues: [],
        redact: createCustomRunnerRedactor([declaredValue]),
        maxToolCalls: 1,
        onStderr: (chunk) => {
          stderr.push(chunk);
          if (stderr.join('') === 'limit warning') writeFileSync(stderrRead, '');
        },
        onCallEvent: (event) => events.push(event),
      });

      expect(result.text).toBe('main tail ***REDACTED***');
      expect(streamOrder(events)).toEqual([
        'assistant:main tail ',
        'tool-done:{}',
        'tool-done:{}',
        'assistant:***REDACTED***',
        'stderr:limit warning',
        'call_error',
      ]);
    });
  });

  it('releases the stderr line and no held main text before the error of a call that exceeds its tool-input capacity', async () => {
    await withTempDir('splitbrief-collect-capacity-close', async (dir) => {
      const declaredValue = 'capacity-close-value-canary-0f4c';
      const prefix = declaredValue.slice(0, 'capacity-close-'.length);
      const stderrRead = join(dir, 'stderr-read');
      const stderr: string[] = [];
      const events: RunnerCallEvent[] = [];
      const toolInputs = Array.from(
        { length: CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE + 1 },
        (_, index) => ({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: 'x' },
          },
        }),
      );
      let failure: unknown;
      try {
        await spawnAndCollect({
          callContext: callContext(),
          command: process.execPath,
          args: [
            '-e',
            [
              "process.stderr.write('capacity warning');",
              "const fs = require('node:fs');",
              `const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(stderrRead)})) return; clearInterval(wait);`,
              streamJsonProgram([mainText(`main tail ${prefix}`), ...toolInputs]),
              'setInterval(() => {}, 60_000); }, 5);',
            ].join(''),
          ],
          cwd: process.cwd(),
          format: 'stream-json',
          credentialValues: [],
          redact: createCustomRunnerRedactor([declaredValue]),
          onStderr: (chunk) => {
            stderr.push(chunk);
            if (stderr.join('') === 'capacity warning') writeFileSync(stderrRead, '');
          },
          onCallEvent: (event) => events.push(event),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({ kind: 'custom-runner-tool-input-state-limit' });
      expect(streamOrder(events).filter((entry) => !entry.startsWith('tool-delta:'))).toEqual([
        'assistant:main tail ',
        'stderr:capacity warning',
        'call_error',
      ]);
    });
  });

  it('holds a credential split across two main-loop text deltas when no declared value is set', async () => {
    const credential = 'split-credential-canary-6b2e';
    const prefix = credential.slice(0, 'split-credential-'.length);
    const suffix = credential.slice(prefix.length);
    const texts: string[] = [];
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        streamJsonProgram([
          mainText(`key ${prefix}`),
          mainText(`${suffix} end`),
          { type: 'result', result: 'done' },
        ]),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [credential],
      onText: (text) => texts.push(text),
      onCallEvent: (event) => events.push(event),
    });

    expect(texts).toEqual(['key ', '***REDACTED*** end']);
    expect(JSON.stringify({ texts, events, result })).not.toContain(prefix);
  });

  it('records a subagent line held behind main-loop text before an error result with no text ends the call', async () => {
    const declaredValue = 'error-drain-value-canary-4c1a';
    const prefix = declaredValue.slice(0, 'error-drain-'.length);
    const events: RunnerCallEvent[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        streamJsonProgram([
          mainText(`main tail ${prefix}`),
          subagentText('toolu_sub', 'sub said'),
          { type: 'result', is_error: true },
        ]),
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      credentialValues: [],
      redact: createCustomRunnerRedactor([declaredValue]),
      onCallEvent: (event) => events.push(event),
    });

    expect(result.status).toBe('failed');
    expect(streamOrder(events)).toEqual([
      'assistant:main tail ',
      'assistant:***REDACTED***',
      'assistant@toolu_sub:sub said',
      'call_error',
    ]);
  });
});

describe('spawnAndCollect thrown call', () => {
  it('returns the session id of a call that its tool-call limit stops', async () => {
    const toolResult = (id: string) => ({
      type: 'user',
      session_id: 'ses-limit-stop',
      message: { content: [{ type: 'tool_result', tool_use_id: id }] },
    });
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: process.execPath,
      args: [
        '-e',
        `${streamJsonProgram([toolResult('toolu_a'), toolResult('toolu_b')])}setInterval(() => {}, 60_000);`,
      ],
      cwd: process.cwd(),
      format: 'stream-json',
      maxToolCalls: 1,
    });

    expect(result.status).toBe('truncated');
    expect(result.sessionId).toBe('ses-limit-stop');
  });

  it('rethrows a stop by the user under the aborted operation code', async () => {
    const controller = new AbortController();

    await expect(
      spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000)'],
        cwd: process.cwd(),
        signal: controller.signal,
        onText: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ kind: 'operation-aborted' });
  });

  it('redacts a declared value in the command of a call that its hard deadline stops', async () => {
    await withTempDir('splitbrief-collect-timeout-command', async (dir) => {
      const declaredValue = 'deadline-command-value-canary-8e3d';
      const command = join(dir, `node-${declaredValue}`);
      symlinkSync(process.execPath, command);
      const events: RunnerCallEvent[] = [];
      let failure: unknown;
      try {
        await spawnAndCollect({
          command,
          args: ['-e', 'setInterval(() => {}, 60_000)'],
          cwd: process.cwd(),
          credentialValues: [],
          redact: createCustomRunnerRedactor([declaredValue]),
          timeoutMs: 200,
          callContext: {
            callId: 'deadline-command',
            role: 'implementer',
            backendKind: 'cli',
            runnerName: 'custom',
            axes: [],
          },
          onCallEvent: (event) => events.push(event),
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({
        kind: 'command-timeout',
        data: { command: join(dir, 'node-***REDACTED***'), label: 'Custom runner' },
      });
      expect(runnerCallErrors(events)).toEqual([expect.objectContaining({ status: 'timeout' })]);
      expect(JSON.stringify({ events, failure })).not.toContain(declaredValue);
    });
  });

  it('keeps the recorded error line and rethrows the deadline stop as it came when the tool outlives the deadline after the line', async () => {
    await withTempDir('splitbrief-collect-terminal-deadline', async (dir) => {
      const recorded = join(dir, 'recorded');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const events: RunnerCallEvent[] = [];
      const running = spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: [
          '-e',
          `${streamJsonProgram([{ type: 'result', is_error: true, result: 'tool failed' }])}setInterval(() => {}, 60_000);`,
        ],
        cwd: process.cwd(),
        format: 'stream-json',
        timeoutMs: 500,
        onCallEvent: (event) => {
          events.push(event);
          if (event.type === 'call_text_delta' && event.text === 'tool failed')
            writeFileSync(recorded, '');
        },
      }).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      await expireDeadlineAfterFile(recorded);
      const failure = await running;

      expect(failure).toMatchObject({
        kind: 'runner_process_error',
        message: 'Runner hard deadline exceeded.',
      });
      expect(runnerCallErrors(events)).toEqual([
        expect.objectContaining({
          status: 'failed',
          error: expect.objectContaining({ message: 'tool failed' }),
        }),
      ]);
    });
  });

  it('returns the result of a limit stop when a later line of the same output chunk exceeds the tool-input capacity', async () => {
    const toolInput = (index: number) => ({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: 'x' },
      },
    });
    const toolResult = (id: string) => ({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id }] },
    });
    const lines = (records: readonly unknown[]): string =>
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;

    await withTempDir('splitbrief-collect-c16', async (dir) => {
      const openRead = join(dir, 'open-read');
      const events: RunnerCallEvent[] = [];
      const open = Array.from({ length: CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE }, (_, index) =>
        toolInput(index),
      );
      const last = [
        toolResult('toolu_a'),
        toolResult('toolu_b'),
        toolInput(CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE),
      ];
      let deltas = 0;
      const result = await spawnAndCollect({
        callContext: callContext(),
        command: process.execPath,
        args: [
          '-e',
          [
            `process.stdout.write(${JSON.stringify(lines(open))});`,
            "const fs = require('node:fs');",
            `const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(openRead)})) return; clearInterval(wait);`,
            `process.stdout.write(${JSON.stringify(lines(last))});`,
            'setInterval(() => {}, 60_000); }, 5);',
          ].join(''),
        ],
        cwd: process.cwd(),
        format: 'stream-json',
        credentialValues: [],
        redact: createCustomRunnerRedactor(['declared-value-c16']),
        maxToolCalls: 1,
        onCallEvent: (event) => {
          events.push(event);
          if (event.type !== 'call_tool_use_delta') return;
          deltas += 1;
          if (deltas === CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE) writeFileSync(openRead, '');
        },
      });

      expect(deltas).toBe(CUSTOM_RUNNER_TOOL_INPUT_MAX_ACTIVE);
      expect(events.filter((event) => event.type === 'call_tool_use_done')).toHaveLength(2);
      expect(result.status).toBe('truncated');
    });
  });
});

describe('CLI implementer JSONL parsing', () => {
  it('parses codex-style JSONL into human-readable text', async () => {
    const jsonlOutput = [
      JSON.stringify({ type: 'thread.started', thread_id: 'sess_123' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'agent_message',
          content: [{ type: 'output_text', text: 'Created the file successfully.' }],
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
      }),
    ].join('\n');

    const script = `process.stdout.write(${JSON.stringify(jsonlOutput + '\n')})`;

    const collected: string[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: ['-e', script],
      cwd: process.cwd(),
      format: 'jsonl',
      onText: (text) => collected.push(text),
    });

    expect(result.text).toContain('Created the file successfully.');
    expect(result.text).not.toContain('"type":"item.completed"');
    expect(result.text).not.toContain('"type":"thread.started"');
    expect(collected.join('')).toContain('Created the file successfully.');
    expect(result.sessionId).toBe('sess_123');
  });

  it('collects malformed JSONL lines as per-call warnings', async () => {
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: ['-e', 'process.stdout.write("not json {{\\n")'],
      cwd: process.cwd(),
      format: 'jsonl',
    });

    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: 'malformed_jsonl',
        severity: 'warning',
        source: 'jsonl',
        surface: 'activity',
        parser: 'jsonl',
        upstreamType: 'malformed_json',
        channel: 'stdout',
        message: expect.stringContaining('Malformed jsonl record'),
      }),
    ]);
  });

  it('falls back to text parsing for plain-text CLI output', async () => {
    const plainOutput = 'Applied changes to src/main.ts\nDone.\n';
    const script = `process.stdout.write(${JSON.stringify(plainOutput)})`;

    const collected: string[] = [];
    const result = await spawnAndCollect({
      callContext: callContext(),
      command: 'node',
      args: ['-e', script],
      cwd: process.cwd(),
      onText: (text) => collected.push(text),
    });

    expect(result.text).toContain('Applied changes to src/main.ts');
    expect(result.text).toContain('Done.');
  });
});

it('audit f1-M2: a sign-in refusal inside a late long stderr line reaches recovery', async () => {
  const line = 'Tool diagnostic: ' + SIGN_IN_REFUSAL + '. Details: ' + 'workspace '.repeat(160);
  const failure = await thrownBy(collectProgram(stderrProgram(STDERR_PROGRESS + line + '\n', 1)));
  expect(thrownSeatFailure(failure).classification).toEqual({ class: 'account', cause: 'auth' });
});

it('audit f1-M4: a short stderr sign-out also explains the final failed call record', async () => {
  const events: RunnerCallEvent[] = [];
  const failure = await thrownBy(
    collectProgram(
      streamJsonProgram([{ type: 'result', is_error: true, result: 'Request failed' }]) +
        stderrProgram(SIGN_IN_REFUSAL + '\n', 1),
      { format: 'stream-json', onCallEvent: (event) => events.push(event) },
    ),
  );
  expect(thrownSeatFailure(failure).classification).toEqual({ class: 'account', cause: 'auth' });
  expect(runnerCallErrors(events).at(-1)?.error.message).toContain(SIGN_IN_REFUSAL);
});
