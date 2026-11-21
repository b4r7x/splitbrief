import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunnerCallError } from '../calls/types.js';
import { thrownSeatFailure } from '../implementers/pipeline/call-result.js';
import { invokeCommandRunner } from './command-based.js';

// Far past the pipe buffer, so a child that never reads stdin breaks the pipe under the prompt.
const LARGE_PROMPT = 'x'.repeat(256 * 1024);
const SHELL_EXECUTABLE = executableReceipt('/bin/sh');

const failureOf = (script: string, callErrors?: RunnerCallError[]): Promise<unknown> =>
  invokeCommandRunner({
    source: {
      kind: 'config',
      executable: SHELL_EXECUTABLE,
      runner: { command: SHELL_EXECUTABLE.path, args: ['-c', script] },
      env: process.env,
      notFoundMessage: 'Shell implementer command not found: sh',
    },
    prompt: LARGE_PROMPT,
    cwd: process.cwd(),
    callContext: { callId: 'call-stdin', role: 'implementer', backendKind: 'shell' },
    onCallEvent(event) {
      if (event.type === 'call_error') callErrors?.push(event.error);
    },
  }).then(
    () => {
      throw new Error('the runner call resolved');
    },
    (err: unknown) => err,
  );

describe('invokeCommandRunner — a child that stops before it reads its prompt', () => {
  it('fails with its own words, so a usage limit reads as rate-limited', async () => {
    const err = await failureOf(
      'echo "Error: You have hit your usage limit. Your limit resets at 3pm." >&2; exit 1',
    );

    const { words, classification } = thrownSeatFailure(err);
    expect(words).toContain('You have hit your usage limit. Your limit resets at 3pm.');
    expect(classification).toMatchObject({ class: 'rate-limited' });
  });

  it('fails on its exit code with its output when it printed only to stdout', async () => {
    const err = await failureOf('echo "note"; exit 1');

    expect(err).toMatchObject({
      kind: 'process-output',
      message: `${SHELL_EXECUTABLE.path} exited with code 1`,
      data: { code: 1, output: 'note\n' },
    });
  });

  it('preserves the exit code when the child says nothing', async () => {
    expect(await failureOf('exit 23')).toMatchObject({
      kind: 'process-output',
      message: `${SHELL_EXECUTABLE.path} exited with code 23`,
      data: { code: 23, output: '' },
    });
  });

  it('reports the incomplete prompt followed by stderr when the child exits cleanly', async () => {
    expect(await failureOf('echo "note" >&2; exit 0')).toMatchObject({
      kind: 'prompt-transport-error',
      message: 'Command prompt could not be fully delivered through stdin: note',
      data: { error: { code: 'prompt-transport-error' } },
    });
  });

  it('keeps the opening of a long JSON line in the recorded and thrown transport failures', async () => {
    const callErrors: RunnerCallError[] = [];
    const err = await failureOf(
      `node -e 'require("node:fs").writeSync(2, JSON.stringify({message: "Cannot open the workspace", context: "x".repeat(9000)}) + "\\n")'; exit 0`,
      callErrors,
    );

    expect(err).toMatchObject({
      kind: 'prompt-transport-error',
      message: expect.stringContaining('Cannot open the workspace'),
    });
    expect(callErrors).toEqual([
      expect.objectContaining({
        code: 'prompt-transport-error',
        message: expect.stringContaining('Cannot open the workspace'),
      }),
    ]);
  });
});

describe('inline command failure labels', () => {
  const canary = 'runner-diagnostic-secret-value';
  const name = 'configured-runner';

  function call(input: {
    script: string;
    prompt: string;
    absolute?: boolean;
    idle?: boolean;
    interpreter?: string;
  }) {
    return withTempDir('private-runner-installation', async (dir) => {
      const path = join(dir, name);
      const installed = join(dir, 'installed-runner');
      writeFileSync(installed, `#!${input.interpreter ?? '/bin/sh'}\n${input.script}\n`, {
        mode: 0o755,
      });
      symlinkSync(installed, path);
      const command = input.absolute ? path : name;
      const runner = {
        command,
        ...(input.idle && { idleWarnMs: 20, idleKillMs: 40 }),
      };
      const result = await invokeCommandRunner({
        source: {
          kind: 'config',
          executable: executableReceipt(path),
          runner,
          env: { ...process.env, OPENAI_API_KEY: canary },
          notFoundMessage: `Shell implementer command not found: ${command}`,
        },
        prompt: input.prompt,
        cwd: dir,
        callContext: { callId: 'inline-diagnostics', role: 'implementer', backendKind: 'shell' },
      }).then(
        () => {
          throw new Error('the runner call resolved');
        },
        (err: unknown) => err,
      );
      return { result, command };
    });
  }

  it.each([
    {
      state: 'stderr with redaction',
      script: `echo '${canary}' >&2`,
      stderr: '***REDACTED***\n',
      output: '',
    },
    { state: 'stdout only', script: 'echo note', stderr: '', output: 'note\n' },
    { state: 'no output', script: ':', stderr: '', output: '' },
  ])('labels a nonzero exit with $state', async ({ script, stderr, output }) => {
    const { result } = await call({
      script: `cat >/dev/null; ${script}; exit 23`,
      prompt: 'prompt',
    });
    expect(result).toMatchObject({
      kind: 'process-output',
      message: `${name} exited with code 23${stderr ? `: ${stderr.trim()}` : ''}`,
      data: { command: name, code: 23, stderr, output },
    });
  });

  it('labels the nonzero exit when stdin was incomplete', async () => {
    const { result } = await call({ script: 'echo early >&2; exit 23', prompt: LARGE_PROMPT });
    expect(result).toMatchObject({
      kind: 'process-output',
      message: `${name} exited with code 23: early`,
      data: { command: name, code: 23, stderr: 'early\n', output: '' },
    });
  });

  it('labels idle termination with the configured command', async () => {
    const { result } = await call({
      script: 'cat >/dev/null; exec tail -f /dev/null',
      prompt: '',
      idle: true,
    });
    expect(result).toMatchObject({
      kind: 'command-idle-timeout',
      message: expect.stringContaining(`${name} sent no output for`),
      data: { command: name, idleMs: 40 },
    });
    expect(result).not.toMatchObject({
      message: expect.stringContaining('private-runner-installation'),
    });
  });

  it.each([
    {
      state: 'missing interpreter',
      interpreter: '/splitbrief-test/missing-interpreter',
      script: ':',
    },
    { state: 'exit 127', interpreter: '/bin/sh', script: 'cat >/dev/null; exit 127' },
  ])('keeps the not-found wording for $state', async ({ interpreter, script }) => {
    const { result } = await call({ interpreter, script, prompt: 'prompt' });
    expect(result).toMatchObject({
      kind: 'command-not-found',
      message: `Shell implementer command not found: ${name}`,
      data: { command: name },
    });
  });

  it('keeps the absolute spelling the user supplied', async () => {
    const { result, command } = await call({
      script: 'cat >/dev/null; exit 23',
      prompt: '',
      absolute: true,
    });
    expect(result).toMatchObject({
      kind: 'process-output',
      message: `${command} exited with code 23`,
      data: { command, code: 23 },
    });
  });
});
