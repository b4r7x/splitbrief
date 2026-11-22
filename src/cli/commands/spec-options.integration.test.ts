import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal } from '#testing/helpers/factories/plan.js';
import { typedCallAnswering } from '#testing/helpers/typed-planner.js';
import { loadConfig } from '../../core/config/load/io.js';
import { CONFIG_FILE, SPLITBRIEF_DIR } from '../../core/paths.js';
import type { Config } from '../../core/schemas/config.js';
import type { Planner } from '../../engine/planners/types.js';
import { prepareExecution } from '../../engine/runners/prepare-execution/prepare.js';
import { addWorkflowOptions } from '../options/workflow.js';
import { registerSpecCommand } from './spec.js';

const createPlannerMock = vi.fn<(config: Config) => Promise<Planner>>();

let tmp: string;
let shimDir: string;
let restoreCompatibleCliShim: (() => void) | undefined;
let consoleSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmp = realpathSync(createTempDir('spec-options-test'));
  createTestGitRepo(tmp);
  // The configured planner is injected, but the readiness gate still probes
  // the config's CLI tool. Without a shim these assertions depend on whether
  // the developer's own machine is signed in to Claude Code.
  shimDir = createTempDir('spec-options-shim');
  installCompatibleCliShim({ directory: shimDir, tool: 'codex' });
  restoreCompatibleCliShim = activateCompatibleCliShim(
    installCompatibleCliShim({
      directory: shimDir,
      tool: 'claude-code',
    }),
  );
  consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  createPlannerMock.mockReset();
});

afterEach(() => {
  restoreCompatibleCliShim?.();
  restoreCompatibleCliShim = undefined;
  cleanupTempDir(shimDir);
  if (tmp) cleanupTempDir(tmp);
  consoleSpy.mockRestore();
});

function parseSpec(
  args: string[],
  deps: Parameters<typeof registerSpecCommand>[1] = { createPlanner: createPlannerMock },
): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  registerSpecCommand(program, deps);
  return program.parseAsync([
    'node',
    'splitbrief',
    'spec',
    '--project',
    tmp,
    '--allow-hooks',
    ...args,
  ]);
}

describe('spec options and config notices', () => {
  it('spec --help exposes auth and the consumed runner options', () => {
    const program = new Command();
    registerSpecCommand(program, { createPlanner: createPlannerMock });
    const specCommand = program.commands.find((command) => command.name() === 'spec');
    if (specCommand === undefined) throw new Error('expected the spec command to be registered');
    const help = specCommand.helpInformation();

    const flags = (output: string) =>
      [...output.matchAll(/^ {2}(--[\w-]+)/gm)].map((match) => match[1]);
    const workflowFlags = flags(addWorkflowOptions(new Command('continue')).helpInformation());
    const runnerFlags = workflowFlags.filter((flag) =>
      /^--(?:planner|implementer|reviewer)(?:-|$)/.test(flag ?? ''),
    );
    expect(runnerFlags).toHaveLength(20);
    expect(new Set(flags(help))).toEqual(
      new Set([
        ...runnerFlags,
        '--model',
        '--provider',
        '--project',
        '--allow-hooks',
        '--allow-repo-runners',
        '--allow-unverified-auth',
      ]),
    );
    for (const role of ['planner', 'implementer', 'reviewer']) {
      for (const option of ['command', 'output-format']) {
        const spelling = `--${role}-${option}`;
        expect(specCommand.options.find((entry) => entry.long === spelling)?.hidden).toBe(true);
        expect(flags(help)).not.toContain(spelling);
      }
    }
    expect(help).not.toMatch(/--(?:action|plain|json)\b/);
  });

  it.each(['new', 'configured'])('%s spec forwards parsed runner overrides once', async (kind) => {
    const configured = kind === 'configured';
    const configPath = join(tmp, SPLITBRIEF_DIR, CONFIG_FILE);
    const original = JSON.stringify(
      makeConfig({
        planner: { kind: 'cli', tool: 'claude-code', model: 'original-plan' },
      }),
    );
    if (configured) {
      mkdirSync(join(tmp, SPLITBRIEF_DIR), { recursive: true });
      writeFileSync(configPath, original);
    }
    const feature = 'add a status endpoint';
    const prompts: string[] = [];
    const typedCall = typedCallAnswering((prompt) => {
      prompts.push(prompt);
      return makePlanProposal();
    });
    createPlannerMock.mockResolvedValue(makePlanner({ typedCall }));
    const build = configured ? 'lm-studio' : 'codex';
    const buildApiBase = 'http://127.0.0.1:1235/v1';
    const api = configured
      ? ['--implementer-api-base', buildApiBase, '--implementer-api-key-env', 'SPEC_BUILD_KEY']
      : [];
    const stderrChunks: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      if (configured) vi.stubEnv('SPEC_BUILD_KEY', 'fixture-key');
      await parseSpec(
        [
          '--planner',
          'codex',
          '--planner-model',
          'gpt-5',
          '--planner-effort',
          'high',
          '--planner-args',
          '--first',
          '--planner-args',
          '--second',
          '--planner-context-length',
          '96000',
          '--planner-api-base',
          'https://api.example.com/v1',
          '--provider',
          build,
          '--model',
          'build-model',
          '--implementer-context-length',
          '72000',
          ...api,
          '--reviewer',
          'claude-code',
          '--reviewer-model',
          'sonnet',
          '--reviewer-effort',
          'low',
          feature,
        ],
        {
          createPlanner: async (config, options) => {
            expect(options.gates.map(({ slot }) => slot)).toEqual([{ role: 'planner' }]);
            expect(options.gates[0]).toMatchObject({ tool: 'codex' });
            return createPlannerMock(config);
          },
        },
      );
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(createPlannerMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        planner: expect.objectContaining({
          kind: 'cli',
          tool: 'codex',
          model: 'gpt-5',
          effort: 'high',
          args: ['--first', '--second'],
          contextLength: 96000,
        }),
        implementer: expect.objectContaining({
          model: 'build-model',
          contextLength: 72000,
          ...(configured
            ? {
                kind: 'api',
                provider: 'lm-studio',
                apiBase: buildApiBase,
                apiKey: 'env:SPEC_BUILD_KEY',
              }
            : { kind: 'cli', tool: 'codex' }),
        }),
        reviewer: expect.objectContaining({
          kind: 'cli',
          tool: 'claude-code',
          model: 'sonnet',
          effort: 'low',
        }),
      }),
    );
    expect(typedCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seat: 'planner' }));
    expect(prompts).toEqual([expect.stringContaining('The tasks are built by `build-model`')]);
    if (configured) {
      expect(prompts[0]).toContain('with a context of 72,000 tokens');
      expect(readFileSync(configPath, 'utf8')).toBe(original);
    } else {
      expect(loadConfig(tmp).config.planner).toMatchObject({ kind: 'cli', tool: 'claude-code' });
    }
    expect(
      stderrChunks.filter((chunk) => chunk.includes('--planner-api-base is ignored')),
    ).toHaveLength(1);
  });

  it('rejects an invalid runner context length before admission', async () => {
    const prepare = vi.fn(prepareExecution);
    await expect(
      parseSpec(['--planner-context-length', '1.5', 'plan a feature'], {
        prepareExecution: prepare,
      }),
    ).rejects.toMatchObject({ code: 'commander.invalidArgument' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('prints the retired workflow.mode notice once for a config file that still sets a mode', async () => {
    mkdirSync(join(tmp, SPLITBRIEF_DIR), { recursive: true });
    const config = makeConfig();
    writeFileSync(
      join(tmp, SPLITBRIEF_DIR, CONFIG_FILE),
      JSON.stringify({ ...config, workflow: { ...config.workflow, mode: 'instant' } }, null, 2),
    );
    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    const planner = makePlanner();
    createPlannerMock.mockResolvedValue(planner);
    try {
      await parseSpec(['fix the button']);
    } finally {
      stderrSpy.mockRestore();
    }

    expect(planner.typedCall).toHaveBeenCalledTimes(1);
    expect(
      stderrChunks.filter((chunk) => chunk.includes('workflow.mode was retired')),
    ).toHaveLength(1);
  });
});
