import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { CLI_TOOL_CATALOG } from '../../../../core/runners/cli-tool/catalog.js';
import { formatSwapCandidateLabel } from '../../../../core/recovery/swap-candidate-label.js';
import { deriveCliStatus } from '../../../../features/runners/model-catalog/status.js';
import { switchSeatOffer } from '../builders/switch-offer.js';
import { loadSeatDownSwapContext } from './swap-context.js';

const evidence = vi.hoisted(() => ({ detectRunnerEvidence: vi.fn() }));
vi.mock('../../../detection/runner-evidence/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/runner-evidence/detect.js')>()),
  ...evidence,
}));
const live = vi.hoisted(() => ({ detectAvailableCliTools: vi.fn() }));
vi.mock('../../../detection/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/detect.js')>()),
  ...live,
}));

let dirs: string[] = [];

beforeEach(() => {
  vi.stubEnv('PATH', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
  evidence.detectRunnerEvidence.mockReset();
  live.detectAvailableCliTools.mockReset();
});

describe('swap candidate label', () => {
  it('labels an offered OpenCode fallback the way the picker reads the same tool', async () => {
    const detection = cliDetectionFor('unauthenticated', 'opencode', {
      providerAuth: { kind: 'empty' },
    });
    const models = [{ id: 'ollama/llama3' }];
    live.detectAvailableCliTools.mockResolvedValue([detection]);
    evidence.detectRunnerEvidence.mockResolvedValue({
      providerAuth: { kind: 'empty' },
      catalog: { kind: 'success', value: models },
    });
    const projectDir = createTempDir('opencode-fallback-swap-label');
    dirs.push(projectDir);
    const fallback = { tool: 'opencode', model: 'ollama/llama3' };
    const runner = { kind: 'cli', tool: 'codex', fallback } as const;
    const config = makeConfig({ implementer: runner });
    writeConfig(projectDir, config);

    const context = await loadSeatDownSwapContext(
      { modelCache: undefined, signal: undefined, projectDir, seat: 'build', runner, config },
      undefined,
    );
    const candidate = switchSeatOffer(context)?.candidates[0];
    const picker = deriveCliStatus(CLI_TOOL_CATALOG.opencode, {
      cliTools: [detection],
      providers: [],
      cliCatalog: (tool) => (tool === 'opencode' ? { models } : undefined),
    });

    expect(picker.state).toBe('ready');
    expect(candidate?.readiness).toBe('ready');
    expect(candidate && formatSwapCandidateLabel(candidate)).not.toContain('Needs sign-in');
  });
});
