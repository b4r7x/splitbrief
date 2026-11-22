import { readCliPrompt } from '#testing/helpers/prompt-cli-script.js';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import type { Config } from '../../core/schemas/config.js';
import type { RunnerCallEvent } from '../calls/types.js';
import type { ImplementerPublisher } from './types.js';
import { makeConfig as makeBaseConfig, defaultContext } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createImplementer } from '../runners/factory.js';
import { implementerSeatAttempt } from '../orchestrator/escalation/seat/call.js';
import { seatResetWaitDeadline } from '../orchestrator/escalation/seat/wait.js';
import { isTransientSeatFailure } from '../runners/seat-failure/transient.js';
import {
  makeRunnerGate,
  testCliSeats,
  writeRunnerWithMissingInterpreter,
} from '#testing/helpers/runner-gate.js';

type ShellConfig = Extract<Config['implementer'], { kind: 'shell' }>;

function makeConfig(extra?: Partial<ShellConfig>): Config {
  return makeBaseConfig({
    implementer: {
      model: 'test',
      contextLength: 8192,
      kind: 'shell',
      command: 'my-ai-tool',
      outputFormat: 'text',
      ...extra,
    },
  });
}

const context = { ...defaultContext };
let projectDir: string;

function implementerAuthority(config: Config) {
  const preparationId = 'shell-implementer-test';
  const slot = { role: 'implementer', profile: 'default' } as const;
  const gates = [makeRunnerGate(config.implementer, slot, preparationId)];
  return { preparedConfig: config, preparationId, gates, cliSeats: testCliSeats(gates), slot };
}

async function implementTask(
  task: ReturnType<typeof makeTask>,
  opts: {
    projectDir: string;
    config: Config;
    context: typeof defaultContext;
    onOutput: (text: string) => void;
  },
) {
  const implementer = await createImplementer(opts.config, implementerAuthority(opts.config));
  return implementer.implement({ ...opts, task });
}

async function retryTask(
  task: ReturnType<typeof makeTask>,
  opts: {
    projectDir: string;
    config: Config;
    context: typeof defaultContext;
    error: string;
    attempt: number;
    onOutput: (text: string) => void;
  },
) {
  const implementer = await createImplementer(opts.config, implementerAuthority(opts.config));
  return implementer.retry({ ...opts, task, kind: 'correction' });
}

describe('shell implementer', () => {
  beforeEach(() => {
    projectDir = createTempDir('shell-impl-test');
    context.dir = projectDir;
  });

  afterEach(() => {
    cleanupTempDir(projectDir);
  });

  it('implementTask dispatches to shell when kind is shell (empty stdout → extraction fails)', async () => {
    const config = makeConfig({ command: '/bin/sh', args: ['-c', 'cat >/dev/null'] });
    const task = makeTask();

    const result = await implementTask(task, {
      projectDir,
      config,
      context,
      onOutput: () => {},
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/extract/i);
    }
  });

  it('returns failure on non-zero exit code with no output', async () => {
    const config = makeConfig({ command: '/bin/sh', args: ['-c', 'cat >/dev/null; exit 1'] });
    const task = makeTask();

    const result = await implementTask(task, {
      projectDir,
      config,
      context,
      onOutput: () => {},
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/exit(ed)? (with )?(code )?1\b/i);
  });

  it('retries a capacity refusal without waiting for a separate cache retry', async () => {
    const stderr =
      'Request rejected (429)\nChecking workspace.\nCache refresh failed. Try again in 3 minutes.';
    const config = makeConfig({
      command: '/bin/sh',
      args: ['-c', 'cat >/dev/null; printf "%s\\n" "$1" >&2; exit 1', 'sh', stderr],
    });
    const result = await implementTask(makeTask(), {
      projectDir,
      config,
      context,
      onOutput: () => {},
    });
    const attempt = implementerSeatAttempt(result, 'BUILD failed');

    expect(attempt.ok).toBe(false);
    if (attempt.ok) return;
    expect(seatResetWaitDeadline(attempt.failure)).toBeUndefined();
    expect(isTransientSeatFailure(attempt.failure)).toBe(true);
  });

  it('throws on command not found (ENOENT)', async () => {
    const command = writeRunnerWithMissingInterpreter(projectDir, 'runner');
    const config = makeConfig({ command });
    const task = makeTask();

    await expect(
      implementTask(task, { projectDir, config, context, onOutput: () => {} }),
    ).rejects.toThrow(/command not found|ENOENT/);
  });

  it('returns a timed-out call when the shell command outlives the configured timeout', async () => {
    const config = makeConfig({ command: '/bin/sleep', args: ['10'], timeout: 200 });
    const task = makeTask();

    const result = await implementTask(task, { projectDir, config, context, onOutput: () => {} });

    expect(result).toMatchObject({ success: false, outcome: 'timeout' });
    expect(result.error).toMatch(/timed out/);
  });

  it('successful code extraction from stdout with fenced code', async () => {
    const codeOutput = '```typescript\nexport function hello() { return "hi"; }\n```';
    const config = makeConfig({
      command: '/bin/sh',
      args: ['-c', 'cat >/dev/null; printf "%s" "$1"', 'sh', codeOutput],
    });
    const task = makeTask();

    const result = await implementTask(task, {
      projectDir,
      config,
      context,
      onOutput: () => {},
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain('hello');
  });

  it('reports progress via onOutput callback', async () => {
    const code = 'export const x = 1;\n';
    const config = makeConfig({
      command: '/bin/sh',
      args: ['-c', 'cat >/dev/null; printf "%s" "$1"', 'sh', code],
    });
    const task = makeTask();
    const progressCalls: string[] = [];

    await implementTask(task, {
      projectDir,
      config,
      context,
      onOutput: (text) => {
        progressCalls.push(text);
      },
    });

    expect(progressCalls.join('')).toContain('export const x = 1;');
  });

  it('retry passes error context to the prompt', async () => {
    const config = makeConfig({ command: '/bin/cat' });
    const task = makeTask();
    const progressCalls: string[] = [];

    await retryTask(task, {
      projectDir,
      config,
      context,
      error: 'TypeError: x is not a function',
      attempt: 1,
      onOutput: (text) => {
        progressCalls.push(text);
      },
    });

    const fullOutput = progressCalls.join('');
    expect(fullOutput).toContain('TypeError: x is not a function');
  });

  it('threads a configured idleWarnMs override into the spawn', async () => {
    const config = makeConfig({
      command: 'bash',
      args: ['-c', `${readCliPrompt()}\nsleep 0.15`],
      idleWarnMs: 30,
    });
    const task = makeTask();
    const events: RunnerCallEvent[] = [];
    const publisher: ImplementerPublisher = {
      publishRunning: () => {},
      publishCallEvent: ({ event }) => events.push(event),
      publishDone: () => {},
      publishFailed: () => {},
      publishWarning: () => {},
    };

    const implementer = await createImplementer(config, {
      ...implementerAuthority(config),
      publisher,
    });
    await implementer.implement({
      task,
      projectDir,
      config,
      context,
      onOutput: () => {},
      phase: 'implementing',
    });

    expect(events.some((event) => event.type === 'call_stalled')).toBe(true);
  });
});
