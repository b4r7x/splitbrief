import { existsSync, symlinkSync } from 'node:fs';
import { delimiter, join, relative } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { writeFakeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  emitRecoveryAndFailIfPending,
  recordWriterFor,
} from '../../../src/cli/headless/outcome.js';
import { recoveryMenuActionLabel } from '../../../src/features/workflow/recovery/menu-label.js';
import { formatRecoveryPrompt } from '../../../src/features/workflow/recovery/prompt-text.js';
import { createProductionDetectionDeps } from '../../../src/engine/detection/deps.js';
import { getDefaultDetectionService } from '../../../src/engine/detection/service/create.js';
import { buildSeatDownIssue } from '../../../src/engine/orchestrator/recovery/builders/seat-down.js';
import { switchSeatOffer } from '../../../src/engine/orchestrator/recovery/builders/switch-offer.js';
import {
  loadSeatDownSwapContext,
  loadSeatSwapContext,
} from '../../../src/engine/orchestrator/recovery/seat/swap-context.js';

const dirs: string[] = [];

function tempDir(name: string): string {
  const dir = createTempDir(name);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

it('offers an installed alternative without checking its version or sign-in at the halt', async () => {
  const projectDir = tempDir('seat-swap-cold-project');
  const bin = tempDir('seat-swap-cold-path');
  const aliases = tempDir('seat-swap-cold-aliases');
  const shadow = tempDir('seat-swap-cold-shadow');
  writeFakeCli(bin, 'claude', 'exit 1');
  writeFakeCli(shadow, 'opencode', 'exit 1');
  const alias = join(aliases, 'bin');
  symlinkSync(bin, alias);
  vi.stubEnv('PATH', [relative(projectDir, shadow), alias, shadow].join(delimiter));
  const config = makeConfig({ planner: { kind: 'cli', tool: 'codex' } });

  const context = await loadSeatSwapContext({
    projectDir,
    seat: 'plan',
    runner: config.planner,
    config,
    modelCache: undefined,
    signal: undefined,
  });

  expect(switchSeatOffer(context)?.candidates).toMatchObject([{ tool: 'claude-code' }]);
});

const NOW = 1_786_000_000_000;
const OLD_AGE = 600_001;
const DISPLAY = 'Claude Code CLI';
const snapshots = ['fresh', 'expired', 'missing'] as const;
const candidates = ['ready', 'not-ready', 'unchecked'] as const;
const surfaces = ['TUI offer', 'headless text', '--json'] as const;
const rows = snapshots.flatMap((snapshot) =>
  candidates.flatMap((candidate) => surfaces.map((surface) => ({ snapshot, candidate, surface }))),
);

it.each(rows)('$snapshot snapshot, $candidate candidate, $surface', async (row) => {
  const { snapshot, candidate, surface } = row;
  const projectDir = tempDir('recovery-readiness-project');
  const bin = tempDir('recovery-readiness-path');
  const probe = join(bin, 'probe-started');
  vi.stubEnv('PATH', bin);
  const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
  let now = NOW;
  const checked = snapshot !== 'missing' && candidate !== 'unchecked';
  if (snapshot !== 'missing') {
    const state =
      candidate === 'ready'
        ? 'ready'
        : candidate === 'not-ready'
          ? 'unauthenticated'
          : 'unavailable';
    const deps = createProductionDetectionDeps({ projectDir, config });
    await getDefaultDetectionService().loadDetection({
      projectDir,
      deps: {
        ...deps,
        now: () => now,
        detectAll: async () => ({
          providers: [],
          cliTools: [cliDetectionFor(state, 'claude-code')],
        }),
        discoverAllCliTools: async () => [],
        fetchModelsDevCatalog: async () => ({
          kind: 'failed',
          failure: { kind: 'request-failed', message: 'Offline fixture' },
        }),
      },
    });
    if (snapshot === 'expired') now += OLD_AGE;
  }
  if (!checked) writeFakeCli(bin, 'claude', `printf started > "${probe}"\nexit 1`);
  const seatSwap = await loadSeatDownSwapContext(
    {
      projectDir,
      config,
      seat: 'build',
      runner: config.implementer,
      signal: undefined,
      modelCache: undefined,
    },
    undefined,
  );
  const issue = buildSeatDownIssue({
    seat: 'build',
    runner: config.implementer,
    phase: 'implementing',
    classification: { class: 'account', cause: 'balance' },
    words: 'payment required',
    seatSwap,
    createdAt: new Date(now).toISOString(),
  });

  const readiness = checked ? candidate : 'unchecked';
  const age = checked && snapshot === 'expired' ? OLD_AGE : undefined;
  const words =
    readiness === 'unchecked'
      ? 'Unchecked'
      : readiness === 'not-ready'
        ? 'Needs sign-in'
        : undefined;
  const status =
    age === undefined
      ? words
      : words === undefined
        ? 'checked 10m 0s ago'
        : `${words} (checked 10m 0s ago)`;
  const line = status === undefined ? DISPLAY : `${DISPLAY} · ${status}`;
  expect(existsSync(probe)).toBe(false);

  if (surface === 'TUI offer') {
    expect.soft(issue.availableActions).toContain('switch-seat');
    expect.soft(recoveryMenuActionLabel('switch-seat', issue, false)).toBe('Change BUILD tool');
    expect(formatRecoveryPrompt(issue)).toContain(line);
    return;
  }

  const output: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  let message = '';
  try {
    emitRecoveryAndFailIfPending({
      state: makeWorkflowState({ pendingRecovery: issue }),
      sessionId: 'seat-halt',
      reviewNone: false,
      writeRecord: recordWriterFor(surface === 'headless text'),
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    message = error.message;
  } finally {
    stdout.mockRestore();
  }
  if (readiness === 'not-ready') {
    if (surface === 'headless text') {
      expect(message).toContain(`Recommended: retry-same-worker\n${line}`);
      expect(message).toContain('--action retry [--plain|--json]');
    } else {
      const record = JSON.parse(output.join(''));
      expect(record).toMatchObject({
        type: 'recovery_required',
        recommendedAction: 'retry-same-worker',
        resumeCommand: expect.stringMatching(/--action retry$/u),
        switchSeat: { candidates: [{ tool: 'claude-code', readiness }] },
      });
      expect(record).not.toHaveProperty('recommendedTool');
      expect(record.switchSeat.candidates[0].readinessAgeMs).toBe(age);
    }
    return;
  }
  if (surface === 'headless text') {
    expect.soft(message).toContain(`Recommended tool · ${line}`);
    expect(message).toContain('--action switch-seat:claude-code');
  } else {
    const record = JSON.parse(output.join(''));
    expect.soft(record).toMatchObject({
      type: 'recovery_required',
      recommendedAction: 'switch-seat',
      resumeCommand: expect.stringContaining('--action switch-seat:claude-code'),
      switchSeat: {
        candidates: [{ tool: 'claude-code', readiness }],
      },
      recommendedTool: { tool: 'claude-code', readiness },
    });
    expect(record?.recommendedTool?.readinessAgeMs).toBe(age);
    expect(record?.switchSeat?.candidates[0]?.readinessAgeMs).toBe(age);
  }
});
