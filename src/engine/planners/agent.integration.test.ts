import { writeRunnerWithMissingInterpreter } from '#testing/helpers/runner-gate.js';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createCommandPlanner } from './command-invoke.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import type { RunnerCallEvent } from '../calls/types.js';

let projectDir: string;

beforeEach(() => {
  projectDir = createTempDir('agent-planner-test');
  createTestGitRepo(projectDir);
});

afterEach(() => {
  cleanupTempDir(projectDir);
});

const defaultAgentConfig = () =>
  makeConfig({
    planner: { kind: 'agent', command: 'sh', args: ['-c', 'cat >/dev/null; echo test output'] },
  });

describe('createCommandPlanner with an agent runner', () => {
  it('throws for wrong config kind', () => {
    const config = makeConfig({ planner: { kind: 'shell', command: 'echo' } });
    expect(() => createCommandPlanner(config, 'agent', executableReceipt('/bin/echo'))).toThrow(
      'Expected agent planner config',
    );
  });

  it('supports review', async () => {
    const config = defaultAgentConfig();
    const planner = createCommandPlanner(config, 'agent', executableReceipt('/bin/sh'));
    const callbacks = { onOutput: vi.fn() };

    const result = await planner.review('review prompt', projectDir, callbacks);
    expect(result.text).toContain('test output');
  });

  it('handles command not found error', async () => {
    const command = writeRunnerWithMissingInterpreter(projectDir, 'runner');
    const config = makeConfig({ planner: { kind: 'agent', command } });
    const planner = createCommandPlanner(config, 'agent', executableReceipt(command));
    const callbacks = { onOutput: vi.fn() };

    await expect(planner.review('test', projectDir, callbacks)).rejects.toThrow(
      `Agent planner command not found: ${command}`,
    );
  });

  it('threads a configured idleWarnMs override into the spawn', async () => {
    const config = makeConfig({
      planner: {
        kind: 'agent',
        command: 'bash',
        args: ['-c', 'cat >/dev/null; sleep 0.15'],
        idleWarnMs: 30,
      },
    });
    const planner = createCommandPlanner(config, 'agent', executableReceipt('/bin/bash'));
    const events: RunnerCallEvent[] = [];

    await planner.review('prompt', projectDir, {
      onOutput: vi.fn(),
      onCallEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === 'call_stalled')).toBe(true);
  });
});
