import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requireLiveTools, runLiveToolRow } from '../e2e/helpers/live-harness.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';

const detectAvailableCliToolsMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/engine/detection/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/engine/detection/detect.js')>()),
  detectAvailableCliTools: detectAvailableCliToolsMock,
}));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  detectAvailableCliToolsMock.mockReset();
});

function failIfRun(): never {
  throw new Error('the guarded scenario reached its assertions');
}

describe('live e2e tier gating', () => {
  beforeEach(() => {
    vi.stubEnv('SPLITBRIEF_REAL_CLI_E2E', '1');
  });

  it('refuses to run a scenario while the master switch is unset', async () => {
    vi.stubEnv('SPLITBRIEF_REAL_CLI_E2E', '');

    await expect(
      runLiveToolRow({ tool: 'claude-code', timeoutMs: 300_000, run: async () => failIfRun() }),
    ).rejects.toThrow(/SPLITBRIEF_REAL_CLI_E2E=1/);
  });

  it('skips a tool that is absent from the CLI catalog instead of failing', async () => {
    await expect(
      runLiveToolRow({ tool: 'not-a-cli-tool', timeoutMs: 300_000, run: async () => failIfRun() }),
    ).resolves.toEqual({ kind: 'skip', reason: 'not-a-cli-tool is not in the CLI tool catalog' });
  });

  it('clears an installed, authenticated tool with no blocker', async () => {
    detectAvailableCliToolsMock.mockResolvedValue([cliDetectionFor('ready', 'command-code')]);
    let completed = false;
    await expect(
      runLiveToolRow({
        tool: 'command-code',
        timeoutMs: 300_000,
        run: async () => {
          completed = true;
        },
      }),
    ).resolves.toEqual({ kind: 'run' });
    expect(completed).toBe(true);
  });

  it('still blocks a catalog tool that is genuinely absent from the machine', async () => {
    detectAvailableCliToolsMock.mockResolvedValue([cliDetectionFor('unavailable', 'command-code')]);

    await expect(
      runLiveToolRow({ tool: 'command-code', timeoutMs: 300_000, run: async () => failIfRun() }),
    ).resolves.toEqual({ kind: 'skip', reason: 'command-code is not ready (unavailable)' });
  });

  it('cuts a delayed readiness probe at the row deadline before running the scenario', async () => {
    vi.useFakeTimers();
    detectAvailableCliToolsMock.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => resolve([cliDetectionFor('ready', 'claude-code')]),
            40_000,
          );
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    const startedAt = Date.now();
    let settledAt: number | undefined;
    const row = runLiveToolRow({
      tool: 'claude-code',
      timeoutMs: 30_000,
      run: async () => failIfRun(),
    }).finally(() => {
      settledAt = Date.now() - startedAt;
    });
    const rejected = expect(row).rejects.toThrow('Live row timed out after 20000ms.');
    await vi.advanceTimersByTimeAsync(40_000);
    await rejected;
    expect(settledAt).toBe(20_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('required live tools', () => {
  it('probes every seat tool', async () => {
    const signal = new AbortController().signal;
    detectAvailableCliToolsMock
      .mockResolvedValueOnce([cliDetectionFor('ready', 'codex')])
      .mockResolvedValueOnce([cliDetectionFor('ready', 'cursor')]);

    await expect(requireLiveTools(['codex', 'cursor'], signal)).resolves.toBeUndefined();

    expect(detectAvailableCliToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: ['cursor'],
        signal,
      }),
    );
  });

  it('rejects an aborted probe even when it returns ready records', async () => {
    const controller = new AbortController();
    const reason = new Error('readiness cancelled');
    detectAvailableCliToolsMock.mockImplementation(async () => {
      controller.abort(reason);
      return [cliDetectionFor('ready', 'codex')];
    });

    await expect(requireLiveTools(['codex'], controller.signal)).rejects.toBe(reason);
  });
});

it('documents the timeouts of the live scenarios', () => {
  const root = join(import.meta.dirname, '../..');
  const dir = join(root, 'testing/e2e/scenarios/live');
  const doc = readFileSync(join(root, 'docs/TESTING.md'), 'utf8').split('## Live CLI e2e tier')[1];
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.test.ts'))) {
    const source = readFileSync(join(dir, name), 'utf8');
    const timeouts = [...source.matchAll(/(?:timeoutMs[: =]+)([\d_]+)/g)];
    expect(timeouts.length, name).toBeGreaterThan(0);
    for (const [, ms] of timeouts)
      expect(doc).toContain(`${Number(ms?.replaceAll('_', '')) / 1000} s`);
  }
});
