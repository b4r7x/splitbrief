import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir } from '../../core/sessions/spec-files.js';
import { loadConfig } from '../../core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createGitClient } from '../../lib/git/client.js';
import { createWorktree } from '../orchestrator/isolation/worktree/create.js';
import { prepareExecution } from '../runners/prepare-execution/prepare.js';
import { createEventBus } from '../events/bus.js';
import { switchSeatAndPrepareResume } from '../orchestrator/recovery/seat/switch/resume.js';
import { createDetectionService } from './service/create.js';
import { createProductionDetectionDeps } from './deps.js';

const STATE_SOURCE_ENV = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'] as const;

function writeShim(dir: string, name: string, lines: readonly string[]): string {
  const argsLog = join(dir, `${name}.args`);
  const executable = join(dir, name);
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      'args=$(printf \'%s|\' "$@")',
      `printf '%s\\n' "$args" >> ${JSON.stringify(argsLog)}`,
      ...lines,
    ].join('\n'),
    'utf8',
  );
  chmodSync(executable, 0o755);
  return argsLog;
}

function seedSessionState(homeDir: string, relativePath: string): void {
  const target = join(homeDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, '{"session":"stub"}\n', 'utf8');
}

describe.runIf(process.platform !== 'win32')('native catalog discovery scope', () => {
  let shimDir: string;
  let homeDir: string;
  let projectDir: string;
  let savedEnv: readonly (readonly [string, string | undefined])[];

  beforeEach(() => {
    shimDir = createTempDir('catalog-scope-shims');
    homeDir = createTempDir('catalog-scope-home');
    projectDir = createTempDir('catalog-scope-project');
    savedEnv = ['PATH', ...STATE_SOURCE_ENV].map((name) => [name, process.env[name]] as const);
    process.env.PATH = shimDir;
    process.env.HOME = homeDir;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_DATA_HOME;
    seedSessionState(homeDir, '.local/share/opencode/auth.json');
  });

  afterEach(() => {
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    cleanupTempDir(shimDir);
    cleanupTempDir(homeDir);
    cleanupTempDir(projectDir);
  });

  it('discovery cannot authorize a seat switch after the fallback credential changes', async () => {
    const signIn = join(homeDir, 'signed-in');
    writeFileSync(signIn, '');
    const argvLog = writeShim(shimDir, 'opencode', [
      'case "$1" in',
      '  --version) printf "%s\\n" 2.0.14 ;;',
      `  auth) if [ -f ${JSON.stringify(signIn)} ]; then`,
      `    printf '%s\\n' '[{"id":"opencode","name":"OpenCode","connections":[{"type":"credential"}]}]'`,
      "  else printf '%s\\n' '[]'; fi ;;",
      `  api) printf '%s\\n' '{"data":[{"id":"test-model","providerID":"opencode"}]}' ;;`,
      '  *) exit 1 ;;',
      'esac',
    ]);
    const candidate = { tool: 'opencode', model: 'opencode/test-model' } as const;
    const config = makeConfig({
      planner: { kind: 'shell', command: process.execPath },
      implementer: {
        kind: 'shell',
        command: process.execPath,
        model: 'shell-model',
        fallback: candidate,
      },
    });
    createTestGitRepo(projectDir, { '.gitignore': '.splitbrief/\n' });
    process.env.PATH = [shimDir, '/usr/bin', '/bin'].join(delimiter);
    writeConfig(projectDir, config);
    const worktree = await createWorktree({
      projectDir,
      slug: 'seat-switch',
      git: createGitClient(projectDir),
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'));
    const service = createDetectionService();
    try {
      const result = await service.loadDetection({
        deps: createProductionDetectionDeps({ config, projectDir }),
        projectDir,
      });
      expect(
        detectionPresentation(result.cliTools.find((row) => row.tool === 'opencode'))?.diagnostic
          .state,
      ).toBe('ready');
      expect(
        result.cliModels.find((attempt) => attempt.connection.tool === 'opencode'),
      ).toMatchObject({
        namesProject: true,
        outcome: { kind: 'success', value: [{ id: candidate.model }] },
      });
      await service.getPendingSave();
      rmSync(signIn);
      writeFileSync(argvLog, '');

      const sessionId = 'seat-switch';
      ensureSessionDir(worktree, sessionId);
      const task = makeTask({ id: 'T001' });
      const state = makeImplState([task], {
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          taskId: task.id,
          affectedTaskIds: [task.id],
          availableActions: ['switch-seat', 'end-run'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat: 'build', candidates: [candidate] },
        }),
      });
      saveState({ projectDir: worktree, sessionId }, state);
      const outcome = await switchSeatAndPrepareResume({
        projectDir: worktree,
        sessionId,
        state,
        config,
        candidate,
        bus: createEventBus(),
        policy: {
          purpose: 'resume',
          interaction: 'headless',
          unverifiedAuth: 'denied',
          allowRepoRunners: true,
          allowHooks: false,
        },
        signal: new AbortController().signal,
        prepare: (input) =>
          prepareExecution({
            ...input,
            deps: {
              collectReadiness: async () => ({
                config: input.effectiveConfig,
                report: {
                  projectDir: worktree,
                  generatedAt: '2026-11-20T00:00:00.000Z',
                  status: 'ready',
                  sections: [],
                  counts: { ok: 0, info: 0, warning: 0, blocker: 0 },
                  nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
                  metadata: {},
                },
              }),
            },
          }),
      });
      expect(outcome).toMatchObject({ kind: 'unswitched', outcome: 'unadmitted' });
      expect(loadConfig(worktree).config.implementer).toMatchObject({ kind: 'shell' });
      const calls = readFileSync(argvLog, 'utf8').trim().split('\n');
      expect(calls).toContain('--version|');
      expect(calls).toContain('auth|list|--standalone|--format|json|');
      expect(
        calls.every((argv) => argv.startsWith('--version|') || argv.startsWith('auth|list|')),
      ).toBe(true);
    } finally {
      await service.shutdown();
      fetch.mockRestore();
    }
  });

  it('carries manual catalog refresh through the production dependency closure', async () => {
    const argsLog = writeShim(shimDir, 'opencode', [
      'if [ "$1" = "--version" ]; then',
      "  printf '%s\\n' '0.5.0'",
      '  exit 0',
      'fi',
      "printf '%s\\n' 'openai/gpt-5.4'",
    ]);

    const deps = createProductionDetectionDeps({
      config: makeConfig({ planner: { kind: 'cli', tool: 'opencode' } }),
      projectDir,
    });
    const attempts = await deps.discoverAllCliTools({
      mode: 'manual',
      signal: new AbortController().signal,
    });

    const opencodeAttempts = attempts.filter((attempt) => attempt.connection.tool === 'opencode');
    expect(opencodeAttempts).toHaveLength(1);
    expect(opencodeAttempts[0]).toEqual(
      expect.objectContaining({
        outcome: { kind: 'success', value: [{ id: 'openai/gpt-5.4', nativeOrder: 0 }] },
      }),
    );
    expect(existsSync(argsLog)).toBe(true);
    expect(readFileSync(argsLog, 'utf8').trim().split('\n')).toContain(
      'models|--verbose|--refresh|',
    );
    expect(
      readFileSync(argsLog, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line === 'models|--verbose|--refresh|'),
    ).toHaveLength(1);
  });

  it.each([
    {
      name: 'names the project to an OpenCode 2 listing when OpenCode is only a fallback',
      planner: { kind: 'cli', tool: 'codex', fallback: { tool: 'opencode' } },
      named: true,
    },
    {
      name: 'names no project to an OpenCode 2 listing the crew does not use',
      planner: { kind: 'cli', tool: 'codex' },
      named: false,
    },
  ] as const)('$name', async ({ planner, named }) => {
    const argsLog = writeShim(shimDir, 'opencode', [
      'if [ "$1" = "--version" ]; then',
      "  printf '%s\\n' '2.0.14'",
      '  exit 0',
      'fi',
      `printf '%s\\n' '{"data":[]}'`,
    ]);

    const deps = createProductionDetectionDeps({ config: makeConfig({ planner }), projectDir });
    await deps.discoverAllCliTools({ mode: 'automatic', signal: new AbortController().signal });

    const listings = readFileSync(argsLog, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.startsWith('api|'));
    expect(listings).toEqual([
      named
        ? `api|GET|/api/model|--standalone|-H|x-opencode-directory:${encodeURIComponent(projectDir)}|`
        : 'api|GET|/api/model|--standalone|',
    ]);
  });

  it('probes each catalog-capable tool once and keeps every provider variant of a duplicated model', async () => {
    writeShim(shimDir, 'codex', [
      'if [ "$1" = "--version" ]; then',
      "  printf '%s\\n' 'codex-cli 0.146.0'",
      '  exit 0',
      'fi',
      'exit 0',
    ]);
    const opencodeArgsLog = writeShim(shimDir, 'opencode', [
      'if [ "$1" = "--version" ]; then',
      "  printf '%s\\n' '1.18.10'",
      '  exit 0',
      'fi',
      'if [ "$1" = "models" ]; then',
      "  printf '%s\\n' 'ollama-cloud/deepseek-v4-flash'",
      "  printf '%s\\n' 'opencode-go/deepseek-v4-flash'",
      '  exit 0',
      'fi',
      'exit 0',
    ]);

    const deps = createProductionDetectionDeps({
      config: makeConfig({ planner: { kind: 'cli', tool: 'codex' } }),
      projectDir,
    });
    const attempts = await deps.discoverAllCliTools({
      mode: 'automatic',
      signal: new AbortController().signal,
    });
    const forTool = (tool: string) =>
      attempts.filter((attempt) => attempt.connection.tool === tool);

    const opencodeAttempts = forTool('opencode');
    expect(opencodeAttempts).toHaveLength(1);
    expect(opencodeAttempts[0]?.outcome).toEqual({
      kind: 'success',
      value: [
        { id: 'ollama-cloud/deepseek-v4-flash', nativeOrder: 0 },
        { id: 'opencode-go/deepseek-v4-flash', nativeOrder: 1 },
      ],
    });
    expect(existsSync(opencodeArgsLog)).toBe(true);
    expect(
      readFileSync(opencodeArgsLog, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line === 'models|--verbose|'),
    ).toHaveLength(1);

    expect(forTool('codex')).toHaveLength(1);
    expect(forTool('kilo-code').map((attempt) => attempt.outcome.kind)).toEqual(['not-run']);
    expect(existsSync(join(shimDir, 'kilo-code.args'))).toBe(false);
    // Copilot is unlisted, and this config does not name it.
    expect(forTool('copilot')).toEqual([]);
    expect(existsSync(join(shimDir, 'copilot.args'))).toBe(false);
    expect(forTool('claude-code')).toEqual([]);
  });

  it('issues one version probe and at most one catalog probe per installed tool', async () => {
    const versionShim = (name: string, version: string, catalogLines: readonly string[]) =>
      writeShim(shimDir, name, [
        'if [ "$1" = "--version" ]; then',
        `  printf '%s\\n' '${version}'`,
        '  exit 0',
        'fi',
        ...catalogLines,
        'exit 0',
      ]);
    const logs = {
      codex: versionShim('codex', 'codex-cli 0.146.0', []),
      opencode: versionShim('opencode', '1.18.10', ["printf '%s\\n' 'openai/gpt-5.4'"]),
      kilo: versionShim('kilo', '7.0.49', ["printf '%s\\n' 'kilo/openrouter/free'"]),
      cmd: versionShim('cmd', '1.53.0', ["printf '%s\\n' 'deepseek/deepseek-v4-pro   fast'"]),
      'cursor-agent': versionShim('cursor-agent', '2026.09.01-abc1234', [
        "printf '%s\\n' 'gpt-5.4'",
      ]),
      agy: versionShim('agy', '1.2.2', ["printf '%s\\t%s\\n' 'gemini-3-pro' 'Gemini 3 Pro'"]),
    } as const;
    const copilotLog = versionShim('copilot', 'GitHub Copilot CLI 1.0.77.', [
      "printf '%s\\n' 'model: gpt-5.4'",
    ]);

    const deps = createProductionDetectionDeps({
      config: makeConfig({ planner: { kind: 'cli', tool: 'codex' } }),
      projectDir,
    });
    const attempts = await deps.discoverAllCliTools({
      mode: 'automatic',
      signal: new AbortController().signal,
    });

    expect(attempts).toHaveLength(6);
    expect(attempts.map((attempt) => attempt.connection.tool).toSorted()).toEqual([
      'antigravity',
      'codex',
      'command-code',
      'cursor',
      'kilo-code',
      'opencode',
    ]);
    for (const [name, log] of Object.entries(logs)) {
      const lines = readFileSync(log, 'utf8').trim().split('\n');
      expect(
        lines.filter((line) => line.startsWith('--version|')),
        name,
      ).toHaveLength(1);
      const catalogLines = lines.filter(
        (line) =>
          line.startsWith('models|') || line === '--list-models|' || line === 'help|config|',
      );
      expect(catalogLines.length, name).toBeLessThanOrEqual(1);
    }
    expect(existsSync(copilotLog)).toBe(false);
  });
});
