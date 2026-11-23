import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { clearReviewerSeat, setReviewNone } from '../../../core/config/accessors/active-runner.js';
import { updateDefaultImplementerConfig } from '../../../core/config/accessors/implementer-profiles.js';
import { configPath } from '../../../core/config/load/document.js';
import { loadConfig } from '../../../core/config/load/io.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import { selectDefaultCrew, selectInitialCrew } from '../../../core/crew/default.js';
import type { Config } from '../../../core/schemas/config.js';
import { SETTINGS_DEFS } from '../../../core/settings/catalog.js';
import { readSeatIdentities } from '../../../core/state/seats/record.js';
import type { WorkflowOpts } from '../../../core/types/config-options.js';
import { getSplitbriefVersion } from '../../../core/version.js';
import type { PrepareExecutionInput } from '../../../engine/runners/prepare-execution/prepare.js';
import type { PickerSlot } from '../../../core/runners/seat-roles.js';
import { seatSaveLine } from '../../../features/runners/picker/seat-identity.js';
import { type ConfigSaveResult, configStore } from '../../../stores/project/config.js';
import { formatConfigSaveFailure } from '../../../stores/project/save-feedback.js';
import { saveSetting } from '../../../stores/project/save-setting.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { resolveRunConfig } from '../../build-overrides.js';
import { addWorkflowOptions } from '../../options/workflow.js';
import { ensureHeadlessConfig } from '../../setup.js';
import { prepareSeatSwitch } from '../continue/actions.js';
import { defaultContinueDeps } from '../continue/command.js';
import { registerContinueCommand } from '../continue/register.js';
import { resumeSavedSession } from '../continue/resume.js';
import { registerDoctorCommand } from '../doctor/register.js';
import { registerResumeCommand } from '../resume.js';
import { defaultStartDeps, registerStartCommand } from './register.js';
import { runHeadlessStart } from './streaming.js';

const detectAll = vi.hoisted(() => vi.fn());
vi.mock('../../../engine/detection/detect.js', async (original) => ({
  ...(await original<typeof import('../../../engine/detection/detect.js')>()),
  detectAll,
}));

afterEach(() => {
  vi.restoreAllMocks();
  configStore.reset();
  feedbackStore.reset();
});

const planShell = { kind: 'shell', command: 'node' } as const;
const planCli = { kind: 'cli', tool: 'claude-code' } as const;
const reviewShell = { kind: 'shell', command: './review.sh' } as const;
const reviewCli = { kind: 'cli', tool: 'codex' } as const;
const shellInherited = makeConfig({ planner: planShell, implementer: planCli });
const shellReviewer: Config = { ...shellInherited, reviewer: reviewShell };
const shellNone: Config = { ...shellInherited, reviewer: 'none' };
const cliInherited = makeConfig({ planner: planCli, implementer: planCli });
const cliShellReviewer: Config = { ...cliInherited, reviewer: reviewShell };
const cliReviewer: Config = { ...cliInherited, reviewer: reviewCli };
const cliNone: Config = { ...cliInherited, reviewer: 'none' };

const jsonl = ['--reviewer-output-format', 'jsonl'];
const text = ['--reviewer-output-format', 'text'];
const budget = ['--reviewer-context-length', '65536'];
const planCommand = ['--planner-command', 'node'];
const reviewCommand = ['--reviewer-command', 'node'];
const reviewArgs = ['--reviewer-args', 'review.mjs'];
const explicitCrew = [...planCommand, '--implementer-command', 'node', '--implementer-model'];
const effort = 'Invalid --reviewer-effort: auto. Must be one of:';
const kindReason = 'The flag only applies to shell and agent runners.';
const noRunner = 'REVIEW has no shell or agent runner of its own.';
const none = 'REVIEW is set to None.';

function refusal(reason: string, format = 'text', role = 'reviewer') {
  return `Invalid --${role}-output-format: ${format}. ${reason} Remove the flag from the command.`;
}

function optsOf(flags: string[]): WorkflowOpts {
  const command = addWorkflowOptions(new Command().exitOverride());
  return command.parse(flags, { from: 'user' }).opts<WorkflowOpts>();
}

function detectionFor(crew: 'D0' | 'D1' | 'D2') {
  return {
    cliTools: [
      ...(crew === 'D2' ? [cliDetectionFor('ready', 'claude-code')] : []),
      ...(crew !== 'D0' ? [cliDetectionFor('ready', 'codex')] : []),
    ],
    providers: [],
  };
}

function snapshot(dir: string) {
  return [configPath(dir), join(dir, '.gitignore')].map((path) =>
    existsSync(path) ? readFileSync(path, 'utf8') : undefined,
  );
}

function withProject(config: Config | undefined, run: (dir: string) => Promise<void>) {
  return withTempDir('reviewer-format', async (dir) => {
    createTestGitRepo(dir);
    writeFileSync(join(dir, '.gitignore'), 'generated/\n');
    if (config !== undefined) writeConfig(dir, config);
    await run(dir);
  });
}

function loadedConfig(): Config {
  const { config } = configStore.get();
  if (config === null) throw new Error('Expected the project to be loaded');
  return config;
}

function checkErrorRecord(stdout: string, message: string) {
  expect(
    stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  ).toEqual([{ type: 'error', message: expect.stringContaining(message) }]);
}

function captureOutput() {
  const output = { stdout: '', stderr: '' };
  const stdout = mockStdoutWrite((chunk) => {
    output.stdout += chunk;
  });
  return { output, restore: () => stdout.mockRestore() };
}

function startRefuses(config: Config | undefined, flags: string[], message: string) {
  return withProject(config, async (projectDir) => {
    const before = snapshot(projectDir);
    const { output, restore } = captureOutput();
    const previousExitCode = process.exitCode;
    const prepareExecution = vi.fn(async () => ({
      kind: 'failed' as const,
      error: new Error('Unexpected preparation'),
    }));
    try {
      await runHeadlessStart({
        projectDir,
        feature: 'Example',
        enrichedFeature: undefined,
        plannerContext: undefined,
        opts: optsOf(['--json', ...flags]),
        mode: 'json',
        deps: { ...defaultStartDeps, prepareExecution },
      });
      expect(process.exitCode).toBe(1);
      checkErrorRecord(output.stdout, message);
    } finally {
      restore();
      process.exitCode = previousExitCode;
      expect.soft(snapshot(projectDir)).toEqual(before);
    }
    expect(prepareExecution).not.toHaveBeenCalled();
  });
}

function startAccepts(config: Config, flags: string[], reviewer: Config['reviewer']) {
  return withProject(config, async (projectDir) => {
    const before = snapshot(projectDir);
    expect(resolveRunConfig({ projectDir, opts: optsOf(flags) }).config.reviewer).toEqual(reviewer);
    expect(snapshot(projectDir)).toEqual(before);
  });
}

function loadRefuses(config: Config | undefined, flags: string[], message: string) {
  return withProject(config, async (projectDir) => {
    const before = snapshot(projectDir);
    expect(() => configStore.load(projectDir, workflowOptsToCLIOverrides(optsOf(flags)))).toThrow(
      message,
    );
    expect(snapshot(projectDir)).toEqual(before);
  });
}

async function runCli(args: string[], interactive = false) {
  const { argv, exitCode, stdin, stdout, stderr } = process;
  const wasInputTty = stdin.isTTY;
  const wasOutputTty = stdout.isTTY;
  const listeners = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(
    (signal) => [signal, process.listeners(signal)] as const,
  );
  const { output, restore } = captureOutput();
  const exit = vi.spyOn(process, 'exit').mockImplementation(vi.fn<typeof process.exit>());
  const stderrWrite = vi.spyOn(stderr, 'write').mockImplementation((chunk) => {
    output.stderr += String(chunk);
    return true;
  });
  const consoleError = vi.spyOn(console, 'error').mockImplementation((message) => {
    output.stderr += `${message}\n`;
  });
  vi.stubEnv('NODE_ENV', process.env.NODE_ENV);
  vi.stubEnv('FORCE_COLOR', '0');
  vi.stubEnv('NO_COLOR', '1');
  vi.stubEnv('TERM', 'dumb');
  vi.stubEnv('COLUMNS', '80');
  vi.stubEnv('LINES', '24');
  vi.stubEnv('LC_ALL', 'C');
  try {
    process.argv = [process.execPath, 'splitbrief', ...args];
    process.exitCode = undefined;
    stdin.isTTY = interactive;
    stdout.isTTY = false;
    vi.resetModules();
    const renderApp = vi
      .spyOn(await import('../../render/app.js'), 'renderApp')
      .mockResolvedValue(undefined);
    await import('../../../cli.js');
    const status = await vi.waitFor(() => {
      const code = exit.mock.lastCall?.[0] ?? process.exitCode;
      expect(code).toBeDefined();
      return code;
    });
    return { ...output, status, mounts: renderApp.mock.calls.length };
  } finally {
    for (const [signal, before] of listeners) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.off(signal, listener);
      }
    }
    const { terminalSizeStore } = await import('../../../stores/ui/terminal-size.js');
    terminalSizeStore.reset();
    process.argv = argv;
    process.exitCode = exitCode;
    stdin.isTTY = wasInputTty;
    stdout.isTTY = wasOutputTty;
    vi.unstubAllEnvs();
    consoleError.mockRestore();
    stderrWrite.mockRestore();
    exit.mockRestore();
    restore();
  }
}

type SavedCrew = Pick<Config, 'planner' | 'implementer' | 'implementerProfiles' | 'reviewer'>;

async function firstStart(
  flags: string[],
  crew: 'D0' | 'D1' | 'D2',
  expected: {
    effective: Pick<Config, 'reviewer'> & Partial<Pick<Config, 'planner'>>;
    savedCrew: Pick<SavedCrew, 'reviewer'> & Partial<SavedCrew>;
    paths: readonly ('FH' | 'FS')[];
  },
) {
  const detection = detectionFor(crew);
  const detected = selectDefaultCrew(detection);
  detectAll.mockResolvedValue(detection);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const path of expected.paths) {
    // The two paths must start with separate, unused config files.
    await withProject(undefined, async (projectDir) => {
      const overrides = workflowOptsToCLIOverrides(optsOf(flags));
      let effective: Config | undefined;
      if (path === 'FH') {
        effective = (await ensureHeadlessConfig({ projectDir, overrides }))?.config;
      } else {
        configStore.load(projectDir, overrides);
        if (detected !== null) configStore.setInitialCrew(detected);
        effective = loadedConfig();
        expect(await configStore.save(effective)).toMatchObject({ kind: 'saved' });
      }
      expect.soft(effective?.reviewer, path).toEqual(expected.effective.reviewer);
      if (expected.effective.planner !== undefined)
        expect.soft(effective?.planner, path).toEqual(expected.effective.planner);
      const saved = loadConfig(projectDir).config;
      for (const seat of ['planner', 'implementer', 'implementerProfiles', 'reviewer'] as const) {
        if (seat in expected.savedCrew) {
          expect.soft(saved[seat], `${path} saved ${seat}`).toStrictEqual(expected.savedCrew[seat]);
        }
      }
      expect.soft(snapshot(projectDir)[1], path).toContain('.splitbrief/');
      if (detected !== null) expect.soft(saved, path).toEqual(detected);
    });
  }
}

function detectedRefusal(flags: string[], message: string, stage: 'load' | 'detection') {
  const detection = detectionFor('D2');
  detectAll.mockResolvedValue(detection);
  return withProject(undefined, async (projectDir) => {
    const before = snapshot(projectDir);
    const overrides = workflowOptsToCLIOverrides(optsOf(flags));
    await expect.soft(ensureHeadlessConfig({ projectDir, overrides })).rejects.toThrow(message);
    const detected = selectDefaultCrew(detection);
    if (detected === null) throw new Error('Expected a detected crew');
    if (stage === 'load') {
      expect.soft(() => configStore.load(projectDir, overrides)).toThrow(message);
    } else {
      configStore.load(projectDir, overrides);
      expect.soft(() => configStore.setInitialCrew(detected)).toThrow(message);
    }
    expect(snapshot(projectDir)).toEqual(before);
  });
}

function parseCli(args: string[]) {
  const { output, restore } = captureOutput();
  const program = new Command('splitbrief').exitOverride().version(getSplitbriefVersion());
  program.configureOutput({
    writeOut: (chunk) => {
      output.stdout += chunk;
    },
    writeErr: (chunk) => {
      output.stderr += chunk;
    },
  });
  registerStartCommand(program);
  registerContinueCommand(program);
  registerResumeCommand(program);
  registerDoctorCommand(program);
  try {
    program.parse(args, { from: 'user' });
    throw new Error('Expected Commander to exit');
  } catch (error) {
    expect(error).toHaveProperty('exitCode');
    return { ...output, error };
  } finally {
    restore();
  }
}

function parseJsonError(args: string[], flag: string, reason: string) {
  const { stdout, stderr, error } = parseCli(args);
  expect(error).toMatchObject({ exitCode: 1 });
  checkErrorRecord(stdout, `${flag} <format>`);
  expect(stdout).toContain(reason);
  expect(stderr).toBe('');
}

function parseTextError(value: 'json' | '--json') {
  const { error, stdout, stderr } = parseCli(['start', 'x', '--reviewer-output-format', value]);
  expect(error).toMatchObject({ exitCode: 1 });
  expect(stdout).toBe('');
  expect(stderr).toBe(
    `error: option '--reviewer-output-format <format>' argument '${value}' is invalid. '${value}' is not a valid output format. Must be one of: stream-json, jsonl, text, opencode.\n`,
  );
}

function saveRefuses(
  config: Config | undefined,
  flags: string[],
  edit: (config: Config) => Config,
  message: string,
) {
  return withProject(config, async (dir) => {
    configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
    const before = snapshot(dir);
    const session = loadedConfig();
    const result = await configStore.save(edit(session));
    expect.soft(result.kind).toBe('failure');
    if (result.kind === 'failure')
      expect
        .soft(formatConfigSaveFailure(result.error))
        .toContain(`Failed to save config: ${message}`);
    expect.soft(snapshot(dir)).toEqual(before);
    expect(loadedConfig()).toEqual(session);
  });
}

function saveAndReload(
  config: Config | undefined,
  flags: string[],
  edit: (config: Config) => Config,
  expectedDisk: Pick<Config, 'reviewer'> & Partial<Pick<Config, 'planner'>>,
  reviewer: Config['reviewer'],
) {
  return withProject(config, async (dir) => {
    configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
    expect(loadedConfig().reviewer).toEqual(reviewer);
    expect(await configStore.save(edit(loadedConfig()))).toMatchObject({
      kind: 'saved',
      ignoreRuleAdded: config === undefined,
    });
    const saved = loadConfig(dir).config;
    expect(saved.reviewer).toEqual(expectedDisk.reviewer);
    if (expectedDisk.planner !== undefined) expect(saved.planner).toEqual(expectedDisk.planner);
    const path = configPath(dir);
    writeFileSync(path, `${readFileSync(path, 'utf8')}# hand edit\n`);
    configStore.reloadIfChanged();
    expect(loadedConfig().reviewer).toEqual(reviewer);
  });
}

function continueRun(config: Config, message?: string) {
  return withProject(config, async (projectDir) => {
    const before = snapshot(projectDir);
    const ref = { projectDir, sessionId: 'halted-run' };
    const state = makeWorkflowState({
      ...RUN_CREW,
      pendingRecovery: makeRecoveryIssue({
        switchSeat: { seat: 'build', candidates: [{ tool: 'codex' }] },
      }),
    });
    saveState(ref, state);
    const opts = { ...optsOf(['--plain', ...(message === undefined ? text : jsonl)]), projectDir };
    const prepareExecution = vi.fn(async (_input: PrepareExecutionInput) => ({
      kind: 'failed' as const,
      error: new Error('Reached resume preparation'),
    }));
    const resumed = resumeSavedSession({
      ...ref,
      opts,
      state,
      deps: { ...defaultContinueDeps, prepareExecution },
    });
    if (message === undefined) {
      await expect(resumed).rejects.toThrow('Reached resume preparation');
      expect(prepareExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          effectiveConfig: {
            ...loadConfig(projectDir).config,
            reviewer: { ...reviewShell, outputFormat: 'text' },
          },
        }),
      );
    } else {
      await expect.soft(resumed).rejects.toThrow(message);
      const switched = prepareSeatSwitch({
        ...ref,
        opts,
        state,
        candidate: { tool: 'codex' },
        prepare: prepareExecution,
      });
      await expect.soft(switched.prepare(new AbortController().signal)).rejects.toThrow(message);
      expect(prepareExecution).not.toHaveBeenCalled();
    }
    expect.soft(snapshot(projectDir)).toEqual(before);
    expect(readSeatIdentities(ref)).toBeNull();
  });
}

const parseSeats = [
  '--planner-output-format',
  '--implementer-output-format',
  '--reviewer-output-format',
];
const firstBudgetFormat = [...planCommand, ...budget, ...text];
const bothFirstPaths = ['FH', 'FS'] as const;

function reloadAfterFirstSave(
  flags: string[],
  edit: (saved: Config) => Config,
  check: (effective: Config) => void,
) {
  return withProject(undefined, async (dir) => {
    const detected = selectDefaultCrew(detectionFor('D2'));
    if (detected === null) throw new Error('Expected a detected crew');
    configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
    configStore.setInitialCrew(detected);
    expect(await configStore.save(loadedConfig())).toMatchObject({ kind: 'saved' });
    writeConfig(dir, edit(loadConfig(dir).config));
    configStore.reloadIfChanged();
    check(loadedConfig());
  });
}

const shellSeat = { kind: 'shell', command: './seat.sh' } as const;
const plannerTo =
  (planner: Config['planner']) =>
  (config: Config): Config => ({ ...config, planner });
const implementerTo =
  (implementer: Config['implementer']) =>
  (config: Config): Config => ({ ...config, implementer });
const reviewerTo =
  (reviewer: Config['reviewer']) =>
  (config: Config): Config => ({ ...config, reviewer });
const unrelatedEdit = (saved: Config): Config => ({
  ...saved,
  validation: { ...saved.validation, endChecks: !saved.validation.endChecks },
});

async function firstSave(dir: string, flags: string[], crew: 'D1' | 'D2') {
  const detected = selectDefaultCrew(detectionFor(crew));
  if (detected === null) throw new Error('Expected a detected crew');
  configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
  configStore.setInitialCrew(detected);
  expect(await configStore.save(loadedConfig())).toMatchObject({ kind: 'saved' });
  return loadConfig(dir).config;
}

function reloadEdited(dir: string, edit: (saved: Config) => Config) {
  writeConfig(dir, edit(loadConfig(dir).config));
  const notice = vi.spyOn(feedbackStore, 'setError');
  configStore.reloadShownConfig();
  expect.soft(notice).not.toHaveBeenCalled();
  notice.mockRestore();
  return loadedConfig();
}

/** The user moves a seat after the first save, then makes an unrelated hand edit. */
function switchSeat(
  flags: string[],
  where: 'file' | 'picker',
  pick: (config: Config) => Config,
  check: (effective: Config) => void,
  crew: 'D1' | 'D2' = 'D2',
) {
  return withProject(undefined, async (dir) => {
    const saved = await firstSave(dir, flags, crew);
    if (where === 'file') {
      check(reloadEdited(dir, pick));
    } else {
      const picked = pick(loadedConfig());
      expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
      expect(loadConfig(dir).config).toStrictEqual(pick(saved));
      expect(loadedConfig()).toEqual(picked);
    }
    check(reloadEdited(dir, unrelatedEdit));
  });
}

function switchRefused(
  flags: string[],
  where: 'file' | 'picker',
  pick: (config: Config) => Config,
  message: string,
  crew: 'D1' | 'D2',
) {
  return withProject(undefined, async (dir) => {
    await firstSave(dir, flags, crew);
    const session = loadedConfig();
    if (where === 'file') {
      writeConfig(dir, pick(loadConfig(dir).config));
      const edited = snapshot(dir);
      const notice = vi.spyOn(feedbackStore, 'setError');
      configStore.reloadShownConfig();
      configStore.reloadShownConfig();
      expect.soft(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
      expect.soft(snapshot(dir)).toEqual(edited);
    } else {
      const before = snapshot(dir);
      const result = await configStore.save(pick(session));
      expect.soft(result.kind).toBe('failure');
      if (result.kind === 'failure')
        expect.soft(formatConfigSaveFailure(result.error)).toContain(message);
      expect.soft(snapshot(dir)).toEqual(before);
    }
    expect(loadedConfig()).toEqual(session);
  });
}

function ignoredNotice(flag: string) {
  expect(configStore.get().configWarnings).toContainEqual(
    expect.objectContaining({
      kind: 'ignored-flag',
      notice: expect.stringContaining(`${flag} is ignored`),
    }),
  );
}

const plannerModel = ['--planner-model', 'opus'];
const implementerModel = ['--implementer-model', 'sonnet'];
const plannerBudget = ['--planner-context-length', '65536'];
const implementerBudget = ['--implementer-context-length', '65536'];
const reviewerModel = ['--reviewer-model', 'm'];
const reviewerTool = ['--reviewer', 'claude-code'];
const reviewerEffortLow = ['--reviewer-effort', 'low'];
const codexOwn = { ...reviewCli, model: 'gpt-5.5', timeout: 600 };
const codexOwnFile: Config = { ...cliInherited, reviewer: codexOwn };
const sonnet = { ...planCli, model: 'sonnet' };

const reviewerEdit =
  (fields: {
    effort?: 'high';
    model?: string;
    contextLength?: number;
    fallback?: { tool: string };
  }) =>
  (config: Config): Config => {
    if (typeof config.reviewer !== 'object') throw new Error('Expected a REVIEW runner');
    return { ...config, reviewer: { ...config.reviewer, ...fields } };
  };

/** A session on a saved config: the user saves a REVIEW change, then makes an unrelated hand edit. */
function reviewerSave(
  config: Config,
  flags: string[],
  pick: (session: Config) => Config,
  expected: Record<'shown' | 'file' | 'reloaded', Config['reviewer']>,
) {
  return withProject(config, async (dir) => {
    configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
    expect(loadedConfig().reviewer).toEqual(expected.shown);
    const picked = pick(loadedConfig());
    expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
    expect(loadConfig(dir).config.reviewer).toStrictEqual(expected.file);
    expect(loadedConfig()).toEqual(picked);
    expect(reloadEdited(dir, unrelatedEdit).reviewer).toEqual(expected.reloaded);
  });
}

const reviewNoneChange =
  'Failed to save config: REVIEW is None in the config file. Pick a tool for REVIEW to save it.';

/** REVIEW is None in the file and a flag shows a REVIEW tool: a settings change stays in the session. */
function reviewNoneKeepsChange(flags: string[], pick: (session: Config) => Config) {
  return withProject(cliNone, async (dir) => {
    configStore.load(dir, workflowOptsToCLIOverrides(optsOf(flags)));
    const before = snapshot(dir);
    const picked = pick(loadedConfig());
    const result = await configStore.save(picked);
    expect.soft(result.kind).toBe('failure');
    if (result.kind === 'failure')
      expect.soft(formatConfigSaveFailure(result.error)).toBe(reviewNoneChange);
    expect.soft(snapshot(dir)).toEqual(before);
    expect(loadedConfig()).toEqual(picked);
  });
}

/** The line the REVIEW picker shows for a save of the given slot. */
function reviewerSaveLine(slot: PickerSlot, session: Config, result: ConfigSaveResult) {
  if (result.kind !== 'saved') throw new Error(`Expected a saved result, got ${result.kind}`);
  return seatSaveLine({
    roleLabel: 'REVIEW',
    role: 'reviewer',
    slot,
    profile: undefined,
    session,
    saved: result,
  });
}

const sessionKeepsClaude = 'this session keeps Claude Code CLI from the command line';

const rows: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'A1 shell PLAN inherits REVIEW on start',
    () => startRefuses(shellInherited, jsonl, refusal(noRunner, 'jsonl')),
  ],
  [
    'A2 agent PLAN inherits REVIEW on start',
    () =>
      startRefuses(
        { ...shellInherited, planner: { ...planShell, kind: 'agent' } },
        jsonl,
        refusal(noRunner, 'jsonl'),
      ),
  ],
  [
    'A3 interactive start refuses inherited REVIEW before mounting the TUI',
    () =>
      withProject(shellInherited, async (projectDir) => {
        const before = snapshot(projectDir);
        detectAll.mockResolvedValue(detectionFor('D1'));
        const result = await runCli(['start', '--project', projectDir, ...jsonl], true);
        expect.soft(result.status).toBe(1);
        expect.soft(result.stderr).toBe(`Error: ${refusal(noRunner, 'jsonl')}\n`);
        expect.soft(result.mounts).toBe(0);
        expect(snapshot(projectDir)).toEqual(before);
      }),
  ],
  [
    'A4 continue refuses inherited REVIEW before writing a seat',
    () => continueRun(shellInherited, refusal(noRunner, 'jsonl')),
  ],
  [
    'A5 CLI PLAN inherits REVIEW on start',
    () => startRefuses(cliInherited, text, refusal(noRunner)),
  ],
  [
    'A6 headless first start refuses a format alone',
    () => {
      detectAll.mockResolvedValue(detectionFor('D2'));
      return startRefuses(undefined, [...planCommand, ...jsonl], refusal(noRunner, 'jsonl'));
    },
  ],
  [
    'A7 Setup load agrees with headless first start',
    () => loadRefuses(undefined, [...planCommand, ...jsonl], refusal(noRunner, 'jsonl')),
  ],
  [
    'A8 a PLAN command keeps the detected reviewer',
    () =>
      firstStart(planCommand, 'D2', {
        effective: { planner: planShell, reviewer: reviewCli },
        savedCrew: { reviewer: reviewCli },
        paths: bothFirstPaths,
      }),
  ],
  [
    'A9 first start checks the detected Codex reviewer',
    () => detectedRefusal(firstBudgetFormat, refusal(kindReason), 'detection'),
  ],
  [
    'A10 first start uses budget and format on an inherited detected reviewer',
    () =>
      firstStart(firstBudgetFormat, 'D1', {
        effective: {
          planner: planShell,
          reviewer: { ...planShell, contextLength: 65_536, outputFormat: 'text' },
        },
        savedCrew: { reviewer: undefined },
        paths: bothFirstPaths,
      }),
  ],
  [
    'A11 first start refuses a format on the CLI planner',
    () =>
      detectedRefusal(
        ['--planner-output-format', 'text'],
        refusal(kindReason, 'text', 'planner'),
        'load',
      ),
  ],
  [
    'A12 invalid formats give a JSON parse error for every seat',
    () => {
      for (const flag of parseSeats)
        parseJsonError(['start', 'x', '--json', flag, 'json'], flag, 'not a valid output format');
    },
  ],
  [
    'A13 missing formats give a JSON parse error for every seat',
    () => {
      for (const flag of parseSeats)
        parseJsonError(['start', 'x', '--json', flag], flag, 'argument missing');
    },
  ],
  [
    'A14 --json works after the invalid value',
    () =>
      parseJsonError(
        ['start', 'x', '--reviewer-output-format', 'json', '--json'],
        '--reviewer-output-format',
        'not a valid output format',
      ),
  ],
  ['A15 --json consumed as a value gives a text parse error', () => parseTextError('--json')],
  ['A16 a parse error without --json keeps its stderr text', () => parseTextError('json')],
  [
    'A17 continue and resume give JSON parse errors',
    () => {
      parseJsonError(
        ['continue', '--json', '--reviewer-output-format', 'json'],
        '--reviewer-output-format',
        'not a valid output format',
      );
      parseJsonError(
        ['resume', '--json', '--planner-output-format'],
        '--planner-output-format',
        'argument missing',
      );
    },
  ],
  [
    'A18 help, version, and doctor retain their output and exit codes',
    async () => {
      const version = parseCli(['--version']);
      expect(version).toMatchObject({
        stdout: `${getSplitbriefVersion()}\n`,
        stderr: '',
        error: { exitCode: 0 },
      });
      expect(await runCli(['--help'])).toMatchObject({
        stdout: readFileSync('testing/fixtures/cli-help/splitbrief-root-help.txt', 'utf8'),
        stderr: '',
        status: 0,
      });
      expect(parseCli(['doctor', '--bogus'])).toMatchObject({
        stdout: '',
        stderr: "error: unknown option '--bogus'\n",
        error: { exitCode: 1 },
      });
    },
  ],
  [
    'A19 args give None a shell reviewer that accepts a format',
    () =>
      startAccepts(shellNone, [...reviewArgs, ...jsonl], {
        ...planShell,
        args: ['review.mjs'],
        outputFormat: 'jsonl',
      }),
  ],
  [
    'A20 args alone give None a shell reviewer',
    () => startAccepts(shellNone, reviewArgs, { ...planShell, args: ['review.mjs'] }),
  ],
  [
    'A21 a format alone is refused on None',
    () => startRefuses(shellNone, jsonl, refusal(none, 'jsonl')),
  ],
  [
    'A22 args give None a CLI reviewer that refuses a format',
    () => startRefuses(cliNone, ['--reviewer-args', 'r', ...jsonl], refusal(kindReason, 'jsonl')),
  ],
  [
    'A23 first start without tools saves the crew without the budget or format',
    () =>
      firstStart(
        [
          ...explicitCrew,
          'fixture',
          '--planner-args=--version',
          ...budget,
          ...text,
          '--allow-repo-runners',
        ],
        'D0',
        {
          effective: {
            reviewer: {
              ...planShell,
              args: ['--version'],
              contextLength: 65_536,
              outputFormat: 'text',
            },
          },
          savedCrew: {
            planner: { ...planShell, args: ['--version'] },
            implementer: { ...planShell, model: 'fixture' },
            implementerProfiles: undefined,
            reviewer: undefined,
          },
          paths: ['FH'],
        },
      ),
  ],
  [
    'A24 budget and format apply to a new shell reviewer',
    () =>
      startAccepts(shellInherited, [...budget, ...text], {
        ...planShell,
        contextLength: 65_536,
        outputFormat: 'text',
      }),
  ],
  [
    'A25 a budget alone gives inherited REVIEW its own runner',
    () => startAccepts(shellInherited, budget, { ...planShell, contextLength: 65_536 }),
  ],
  [
    'A26 a format alone refuses before Settings opens',
    () => loadRefuses(undefined, jsonl, refusal(noRunner, 'jsonl')),
  ],
  [
    'A27 the picker cannot inherit a shell PLAN with a format flag',
    () => saveRefuses(shellReviewer, text, clearReviewerSeat, refusal(noRunner)),
  ],
  [
    'A28 the picker cannot inherit a CLI PLAN with a format flag',
    () => saveRefuses(cliShellReviewer, text, clearReviewerSeat, refusal(noRunner)),
  ],
  [
    'A29 the picker cannot set a CLI reviewer with a format flag',
    () =>
      saveRefuses(
        shellReviewer,
        text,
        (config) => ({ ...config, reviewer: reviewCli }),
        refusal(kindReason),
      ),
  ],
  [
    'A30 the picker cannot set None with a format flag',
    () => saveRefuses(shellReviewer, text, setReviewNone, refusal(none)),
  ],
  [
    'A31 the picker cannot change PLAN to a CLI under a budget and a format',
    () =>
      saveRefuses(
        shellInherited,
        [...budget, ...text],
        (config) => ({ ...config, planner: planCli }),
        refusal(kindReason),
      ),
  ],
  [
    'A32 the picker cannot change PLAN to a CLI under reviewer args and format',
    () =>
      saveRefuses(
        shellInherited,
        [...reviewArgs, ...jsonl],
        (config) => ({ ...config, planner: planCli }),
        refusal(kindReason, 'jsonl'),
      ),
  ],
  [
    'A33 Settings saves only End-of-run checks',
    () =>
      withProject(shellReviewer, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(text)));
        const before = loadConfig(dir).config;
        const ignore = snapshot(dir)[1];
        const setting = SETTINGS_DEFS.find(({ id }) => id === 'validation.endChecks');
        if (setting === undefined) throw new Error('Expected the End-of-run checks setting');
        expect(await saveSetting(setting, () => ({ value: false }))).toMatchObject({
          kind: 'saved',
        });
        expect(loadConfig(dir).config).toEqual({
          ...before,
          validation: { ...before.validation, endChecks: false },
        });
        expect(loadedConfig().reviewer).toEqual({ ...reviewShell, outputFormat: 'text' });
        expect(snapshot(dir)[1]).toEqual(ignore);
      }),
  ],
  [
    'A34 invalid effort refuses before Settings opens',
    () => loadRefuses(undefined, [...firstBudgetFormat, '--reviewer-effort', 'auto'], effort),
  ],
  [
    'A35 a picker save and reload keep the flagged reviewer command and format',
    () =>
      saveAndReload(
        cliInherited,
        [...reviewCommand, ...text],
        clearReviewerSeat,
        { reviewer: undefined },
        { ...planShell, outputFormat: 'text' },
      ),
  ],
  [
    'A36 a PLAN model edit and reload keep the flagged reviewer model',
    () => {
      const planner = { ...planCli, model: 'opus' };
      return saveAndReload(
        cliInherited,
        ['--reviewer', 'codex', '--reviewer-model', 'gpt-5-codex'],
        (config) => ({ ...config, planner }),
        { planner, reviewer: undefined },
        { ...reviewCli, model: 'gpt-5-codex' },
      );
    },
  ],
  [
    'A37 the first picker save writes Codex and reload keeps the flagged reviewer',
    () =>
      saveAndReload(
        undefined,
        [...reviewCommand, ...jsonl],
        (config) => ({ ...config, reviewer: reviewCli }),
        { reviewer: reviewCli },
        { ...planShell, outputFormat: 'jsonl' },
      ),
  ],
  [
    'A38 a format applies to a configured shell reviewer',
    () => startAccepts(shellReviewer, text, { ...reviewShell, outputFormat: 'text' }),
  ],
  [
    'A39 a configured CLI reviewer refuses a format',
    () => startRefuses(cliReviewer, text, refusal(kindReason)),
  ],
  [
    'A40 a command replaces a CLI reviewer and takes its format',
    () =>
      startAccepts(cliReviewer, [...reviewCommand, ...jsonl], {
        ...planShell,
        outputFormat: 'jsonl',
      }),
  ],
  [
    'A41 a CLI reviewer chosen by flag refuses a format',
    () => startRefuses(cliInherited, ['--reviewer', 'codex', ...text], refusal(kindReason)),
  ],
  [
    'A42 an ignored API key flag does not choose a reviewer',
    () => startRefuses(shellInherited, ['--reviewer-api-key-env', 'K', ...text], refusal(noRunner)),
  ],
  [
    'A43 a flagged reviewer command and format apply over a detected crew',
    () =>
      firstStart([...reviewCommand, ...jsonl], 'D2', {
        effective: { reviewer: { ...planShell, outputFormat: 'jsonl' } },
        savedCrew: { reviewer: reviewCli },
        paths: ['FH'],
      }),
  ],
  [
    'A44 a flagged reviewer command and format are saved without detected tools',
    () =>
      firstStart([...explicitCrew, 'f', ...reviewCommand, ...jsonl], 'D0', {
        effective: { reviewer: { ...planShell, outputFormat: 'jsonl' } },
        savedCrew: { reviewer: { ...planShell, outputFormat: 'jsonl' } },
        paths: ['FH'],
      }),
  ],
  ['A45 Setup and headless agree for every single-seat flag subset', firstStartParity],
  [
    'A46 a refused hand edit keeps the earlier config and reports the reason once',
    () =>
      withProject(shellInherited, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf([...budget, ...text])));
        const config = loadedConfig();
        const notice = vi.spyOn(feedbackStore, 'setError');
        writeConfig(dir, cliInherited);
        const edited = snapshot(dir);
        configStore.reloadShownConfig();
        configStore.reloadShownConfig();
        expect(loadedConfig()).toEqual(config);
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(refusal(kindReason)),
        );
        expect(snapshot(dir)).toEqual(edited);
      }),
  ],
  ['A47 continue applies a format to the saved shell reviewer', () => continueRun(shellReviewer)],
  [
    'A48 a budget does not let None take a format',
    () => startRefuses(shellNone, [...budget, ...jsonl], refusal(none, 'jsonl')),
  ],
  [
    'A49 the picker cannot inherit PLAN with a reviewer effort flag',
    () =>
      saveRefuses(
        cliReviewer,
        ['--reviewer-effort', 'high'],
        clearReviewerSeat,
        'Invalid --reviewer-effort: high. The review seat inherits the planner',
      ),
  ],
  [
    'A50 a model gives None a shell reviewer that accepts a format',
    () =>
      startAccepts(shellNone, ['--reviewer-model', 'm', ...jsonl], {
        ...planShell,
        model: 'm',
        outputFormat: 'jsonl',
      }),
  ],
  [
    'A51 a hand edit after first save keeps the reviewer selected by args and format',
    () =>
      withProject(undefined, async (dir) => {
        const detected = selectDefaultCrew(detectionFor('D2'));
        if (detected === null) throw new Error('Expected a detected crew');
        const overrides = workflowOptsToCLIOverrides(
          optsOf([...planCommand, ...reviewArgs, ...jsonl]),
        );
        configStore.load(dir, overrides);
        configStore.setInitialCrew(detected);
        expect(await configStore.save(loadedConfig())).toMatchObject({ kind: 'saved' });
        const saved = loadConfig(dir).config;
        expect(saved).toEqual(detected);
        const edited = { ...saved, validation: { ...saved.validation, endChecks: false } };
        writeConfig(dir, edited);

        const notice = vi.spyOn(feedbackStore, 'setError');
        configStore.reloadShownConfig();
        expect.soft(notice).not.toHaveBeenCalled();
        expect.soft(loadedConfig().validation.endChecks).toBe(false);
        expect(loadedConfig().reviewer).toEqual({
          ...planShell,
          args: ['review.mjs'],
          outputFormat: 'jsonl',
        });
      }),
  ],
  [
    'A52 reviewer effort applies to the separate detected reviewer',
    () =>
      firstStart(['--reviewer-effort', 'high'], 'D2', {
        effective: { reviewer: { ...reviewCli, effort: 'high' } },
        savedCrew: { reviewer: reviewCli },
        paths: bothFirstPaths,
      }),
  ],
  [
    'A53 planner effort keeps the detected planner on first start',
    () =>
      firstStart(['--planner-effort', 'high'], 'D1', {
        effective: { planner: { ...reviewCli, effort: 'high' }, reviewer: undefined },
        savedCrew: { planner: reviewCli, reviewer: undefined },
        paths: bothFirstPaths,
      }),
  ],
  [
    'A54 a first save refuses a crew edit that conflicts with the invocation format',
    () =>
      saveRefuses(
        undefined,
        firstBudgetFormat,
        (config) => ({ ...config, reviewer: reviewCli }),
        refusal(kindReason),
      ),
  ],
  [
    'A55 PLAN args retain the compatible saved model, prompt budget and watchdog',
    () => {
      const planner = {
        ...planCli,
        model: 'sonnet',
        contextLength: 8192,
        idleWarnMs: 90_000,
        args: ['--debug'],
      };
      return reloadAfterFirstSave(
        ['--planner-args=--verbose'],
        (saved) => ({ ...saved, planner }),
        (effective) => expect(effective.planner).toEqual({ ...planner, args: ['--verbose'] }),
      );
    },
  ],
  [
    'A56 a BUILD model flag retains the compatible saved args, prompt budget and timeout',
    () => {
      const implementer = {
        ...planCli,
        args: ['--verbose'],
        contextLength: 8192,
        timeout: 240_000,
      };
      return reloadAfterFirstSave(
        ['--implementer-model', 'sonnet'],
        (saved) => ({ ...saved, implementer }),
        (effective) => expect(effective.implementer).toEqual({ ...implementer, model: 'sonnet' }),
      );
    },
  ],
  [
    'A57 REVIEW args retain the compatible saved format, model and prompt budget',
    () => {
      const reviewer = {
        ...planShell,
        model: 'saved-reviewer',
        contextLength: 8192,
        outputFormat: 'text' as const,
      };
      return reloadAfterFirstSave(
        [...planCommand, ...reviewArgs],
        (saved) => ({ ...saved, reviewer }),
        (effective) => expect(effective.reviewer).toEqual({ ...reviewer, args: ['review.mjs'] }),
      );
    },
  ],
  [
    'A58 BUILD args update the saved default profile and keep its settings and metadata',
    () => {
      const fast = {
        ...planCli,
        label: 'Fast build',
        capabilities: { writesFiles: 'direct' as const },
        contextLength: 8192,
        args: ['--debug'],
      };
      const other = { ...reviewCli, label: 'Other build', contextLength: 65_536 };
      return reloadAfterFirstSave(
        ['--implementer-args=--verbose'],
        (saved) => ({
          ...saved,
          implementer: reviewCli,
          implementerProfiles: { default: 'fast', profiles: { fast, other } },
        }),
        (effective) => {
          expect(effective.implementer).toEqual({
            ...planCli,
            contextLength: 8192,
            args: ['--verbose'],
          });
          expect(effective.implementerProfiles).toEqual({
            default: 'fast',
            profiles: { fast: { ...fast, args: ['--verbose'] }, other },
          });
        },
      );
    },
  ],
  [
    'A59 the first-start REVIEW target keeps the saved timeout across a runner change',
    () =>
      reloadAfterFirstSave(
        [...planCommand, ...reviewArgs, ...jsonl],
        (saved) => ({
          ...saved,
          reviewer: { ...reviewCli, timeout: 240_000, contextLength: 8192 },
        }),
        (effective) =>
          expect(effective.reviewer).toEqual({
            ...planShell,
            timeout: 240_000,
            args: ['review.mjs'],
            outputFormat: 'jsonl',
          }),
      ),
  ],
  [
    'A60 a PLAN model flag applies to the CLI tool the user wrote',
    () =>
      switchSeat(plannerModel, 'file', plannerTo(reviewCli), (effective) =>
        expect(effective.planner).toEqual({ ...reviewCli, model: 'opus' }),
      ),
  ],
  [
    'A61 a PLAN model flag applies to the shell command the user wrote',
    () =>
      switchSeat(plannerModel, 'file', plannerTo(shellSeat), (effective) =>
        expect(effective.planner).toEqual({ ...shellSeat, model: 'opus' }),
      ),
  ],
  [
    'A62 a BUILD model flag applies to the CLI tool the user picked',
    () =>
      switchSeat(implementerModel, 'picker', implementerTo(reviewCli), (effective) =>
        expect(effective.implementer).toEqual({ ...reviewCli, model: 'sonnet' }),
      ),
  ],
  [
    'A63 a planner effort flag applies to the CLI tool the user wrote',
    () =>
      switchSeat(['--planner-effort', 'high'], 'file', plannerTo(reviewCli), (effective) =>
        expect(effective.planner).toEqual({ ...reviewCli, effort: 'high' }),
      ),
  ],
  [
    'A64 a planner effort flag is ignored on the shell command the user wrote',
    () =>
      switchSeat(['--planner-effort', 'high'], 'file', plannerTo(shellSeat), (effective) => {
        expect(effective.planner).toEqual(shellSeat);
        ignoredNotice('--planner-effort');
      }),
  ],
  [
    'A65 a reviewer effort flag applies to the CLI tool the user picked',
    () =>
      switchSeat(
        ['--reviewer-effort', 'high'],
        'picker',
        reviewerTo({ kind: 'cli', tool: 'command-code' }),
        (effective) =>
          expect(effective.reviewer).toEqual({ kind: 'cli', tool: 'command-code', effort: 'high' }),
      ),
  ],
  [
    'A66 a reviewer effort flag is ignored on a picked CLI tool with no effort flag',
    () =>
      switchSeat(
        ['--reviewer-effort', 'high'],
        'picker',
        reviewerTo({ kind: 'cli', tool: 'cursor' }),
        (effective) => {
          expect(effective.reviewer).toEqual({ kind: 'cli', tool: 'cursor' });
          ignoredNotice('--reviewer-effort');
        },
      ),
  ],
  [
    'A67 a BUILD budget flag applies to the CLI tool the user wrote',
    () =>
      switchSeat(implementerBudget, 'file', implementerTo(reviewCli), (effective) =>
        expect(effective.implementer).toEqual({ ...reviewCli, contextLength: 65_536 }),
      ),
  ],
  [
    'A68 a BUILD budget flag applies to the shell command the user wrote',
    () =>
      switchSeat(
        implementerBudget,
        'file',
        implementerTo({ ...shellSeat, model: 'local' }),
        (effective) =>
          expect(effective.implementer).toEqual({
            ...shellSeat,
            model: 'local',
            contextLength: 65_536,
          }),
      ),
  ],
  [
    'A69 a PLAN budget flag applies to the CLI tool the user picked',
    () =>
      switchSeat(plannerBudget, 'picker', plannerTo(reviewCli), (effective) =>
        expect(effective.planner).toEqual({ ...reviewCli, contextLength: 65_536 }),
      ),
  ],
  [
    'A70 a reviewer format flag refuses the CLI tool the user wrote',
    () => switchRefused(firstBudgetFormat, 'file', reviewerTo(planCli), refusal(kindReason), 'D1'),
  ],
  [
    'A71 a reviewer format flag applies to the shell command the user wrote',
    () =>
      switchSeat(
        firstBudgetFormat,
        'file',
        reviewerTo(shellSeat),
        (effective) =>
          expect(effective.reviewer).toEqual({
            ...shellSeat,
            contextLength: 65_536,
            outputFormat: 'text',
          }),
        'D1',
      ),
  ],
  [
    'A72 a reviewer format flag refuses the CLI tool the user picks before the write',
    () =>
      switchRefused(firstBudgetFormat, 'picker', reviewerTo(planCli), refusal(kindReason), 'D1'),
  ],
  [
    'A73 an unrelated hand edit keeps the REVIEW tool a model flag chose over the detected one',
    () =>
      withProject(undefined, async (dir) => {
        await firstSave(dir, reviewerModel, 'D2');
        const session = loadedConfig();
        expect(session.reviewer).toEqual({ ...planCli, model: 'm' });
        expect(loadConfig(dir).config.reviewer).toEqual(reviewCli);
        const reloaded = reloadEdited(dir, unrelatedEdit);
        expect(reloaded).toEqual({ ...session, validation: reloaded.validation });
      }),
  ],
  [
    'A74 a reviewer model flag applies to the detected tool the user picks back',
    () =>
      switchSeat(reviewerModel, 'picker', reviewerTo(reviewCli), (effective) =>
        expect(effective.reviewer).toEqual({ ...reviewCli, model: 'm' }),
      ),
  ],
  [
    'A75 a planner API key flag is ignored on the shell command the user wrote',
    () =>
      switchSeat(['--planner-api-key-env', 'K'], 'file', plannerTo(shellSeat), (effective) => {
        expect(effective.planner).toEqual(shellSeat);
        ignoredNotice('--planner-api-key-env');
      }),
  ],
  [
    'A76 a reviewer model flag applies to the planner command the user picks with = PLAN',
    () =>
      switchSeat([...planCommand, ...reviewerModel], 'picker', clearReviewerSeat, (effective) => {
        expect(effective.planner).toEqual(planShell);
        expect(effective.reviewer).toEqual({ ...planShell, model: 'm' });
      }),
  ],
  [
    'A77 a reviewer model flag applies to the effort a hand edit writes on the saved REVIEW runner',
    () =>
      switchSeat(reviewerModel, 'file', reviewerTo({ ...reviewCli, effort: 'high' }), (effective) =>
        expect(effective.reviewer).toEqual({ ...reviewCli, effort: 'high', model: 'm' }),
      ),
  ],
  [
    'A78 a reviewer model flag applies to the Prompt budget a hand edit writes on the saved REVIEW runner',
    () =>
      switchSeat(
        reviewerModel,
        'file',
        reviewerTo({ ...reviewCli, contextLength: 8192 }),
        (effective) =>
          expect(effective.reviewer).toEqual({ ...reviewCli, contextLength: 8192, model: 'm' }),
      ),
  ],
  [
    'A79 a reviewer model flag lets the picker save another CLI tool for a REVIEW that follows PLAN',
    () =>
      withProject(cliInherited, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(reviewerModel)));
        expect(loadedConfig().reviewer).toEqual({ ...planCli, model: 'm' });
        expect(await configStore.save(reviewerTo(reviewCli)(loadedConfig()))).toMatchObject({
          kind: 'saved',
        });
        expect(loadConfig(dir).config.reviewer).toStrictEqual(reviewCli);
        expect(reloadEdited(dir, unrelatedEdit).reviewer).toEqual({ ...reviewCli, model: 'm' });
      }),
  ],
  [
    'A80 a reviewer model flag writes the Claude Code runner the user picks over the detected Codex',
    () =>
      switchSeat(
        reviewerModel,
        'picker',
        reviewerTo({ ...planCli, model: 'sonnet' }),
        (effective) => expect(effective.reviewer).toEqual({ ...planCli, model: 'm' }),
      ),
  ],
  [
    'A81 a BUILD model flag keeps the model the user picks with another tool on a BUILD profile',
    () => {
      const fast = { ...planCli, model: 'opus', label: 'Fast build' };
      const config: Config = {
        ...makeConfig({ planner: planCli, implementer: { ...planCli, model: 'opus' } }),
        implementerProfiles: { default: 'fast', profiles: { fast } },
      };
      const pick = { ...reviewCli, model: 'gpt-5.5' };
      return withProject(config, async (dir) => {
        configStore.load(
          dir,
          workflowOptsToCLIOverrides(optsOf(['--implementer-model', 'gpt-5.5'])),
        );
        const picked = updateDefaultImplementerConfig(loadedConfig(), () => pick);
        expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
        const saved = loadConfig(dir).config;
        expect(saved.implementer).toStrictEqual(pick);
        expect(saved.implementerProfiles?.profiles.fast).toMatchObject({
          ...pick,
          label: 'Fast build',
        });
        expect(reloadEdited(dir, unrelatedEdit).implementer).toEqual(pick);
      });
    },
  ],
  [
    'A82 an unrelated hand edit after a picked PLAN effort keeps the REVIEW tool a model flag chose',
    () =>
      withProject(undefined, async (dir) => {
        await firstSave(dir, [...reviewerModel, ...plannerBudget], 'D1');
        const session = loadedConfig();
        expect(session.reviewer).toEqual({ ...planCli, model: 'm' });
        const picked = { ...session, planner: { ...session.planner, effort: 'high' as const } };
        expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
        expect(loadConfig(dir).config.planner).toStrictEqual({ ...reviewCli, effort: 'high' });
        expect(reloadEdited(dir, unrelatedEdit).reviewer).toEqual({ ...planCli, model: 'm' });
      }),
  ],
  [
    'A83 a reviewer tool flag stays out of the file when the user changes only the REVIEW effort',
    () =>
      reviewerSave(codexOwnFile, reviewerTool, reviewerEdit({ effort: 'high' }), {
        shown: { ...planCli, timeout: 600 },
        file: { ...codexOwn, effort: 'high' },
        reloaded: { ...planCli, timeout: 600 },
      }),
  ],
  [
    'A84 a reviewer tool flag lets the picker save another tool for REVIEW',
    () =>
      reviewerSave(codexOwnFile, reviewerTool, reviewerTo({ kind: 'cli', tool: 'copilot' }), {
        shown: { ...planCli, timeout: 600 },
        file: { kind: 'cli', tool: 'copilot' },
        reloaded: planCli,
      }),
  ],
  [
    'A85 a reviewer model flag stays out of the file when the user changes only the REVIEW effort',
    () =>
      reviewerSave(codexOwnFile, reviewerModel, reviewerEdit({ effort: 'high' }), {
        shown: { ...codexOwn, model: 'm' },
        file: { ...codexOwn, effort: 'high' },
        reloaded: { ...codexOwn, model: 'm', effort: 'high' },
      }),
  ],
  [
    'A86 a reviewer model flag lets the picker save another tool and model for REVIEW',
    () =>
      reviewerSave(codexOwnFile, reviewerModel, reviewerTo(sonnet), {
        shown: { ...codexOwn, model: 'm' },
        file: sonnet,
        reloaded: { ...planCli, model: 'm' },
      }),
  ],
  [
    'A87 a reviewer effort flag stays out of the file when the user changes only the REVIEW model',
    () =>
      reviewerSave(codexOwnFile, reviewerEffortLow, reviewerEdit({ model: 'gpt-5.4' }), {
        shown: { ...codexOwn, effort: 'low' },
        file: { ...codexOwn, model: 'gpt-5.4' },
        reloaded: { ...codexOwn, model: 'gpt-5.4', effort: 'low' },
      }),
  ],
  [
    'A88 a reviewer effort flag lets the picker save another tool and model for REVIEW',
    () =>
      reviewerSave(codexOwnFile, reviewerEffortLow, reviewerTo(sonnet), {
        shown: { ...codexOwn, effort: 'low' },
        file: sonnet,
        reloaded: { ...sonnet, effort: 'low' },
      }),
  ],
  [
    'A89 a reviewer budget flag stays out of the file when the user changes only the REVIEW effort',
    () =>
      reviewerSave(codexOwnFile, budget, reviewerEdit({ effort: 'high' }), {
        shown: { ...codexOwn, contextLength: 65_536 },
        file: { ...codexOwn, effort: 'high' },
        reloaded: { ...codexOwn, effort: 'high', contextLength: 65_536 },
      }),
  ],
  [
    'A90 a reviewer budget flag lets the picker save another tool and model for REVIEW',
    () =>
      reviewerSave(codexOwnFile, budget, reviewerTo(sonnet), {
        shown: { ...codexOwn, contextLength: 65_536 },
        file: sonnet,
        reloaded: { ...sonnet, contextLength: 65_536 },
      }),
  ],
  [
    'A91 a reviewer command flag stays out of the file when the user changes only the REVIEW Prompt budget',
    () =>
      reviewerSave(codexOwnFile, reviewCommand, reviewerEdit({ contextLength: 8192 }), {
        shown: { kind: 'shell', command: 'node', timeout: 600 },
        file: { ...codexOwn, contextLength: 8192 },
        reloaded: { kind: 'shell', command: 'node', timeout: 600 },
      }),
  ],
  [
    'A92 a reviewer command flag lets the picker save another tool for REVIEW',
    () =>
      reviewerSave(codexOwnFile, reviewCommand, reviewerTo(planCli), {
        shown: { kind: 'shell', command: 'node', timeout: 600 },
        file: planCli,
        reloaded: { kind: 'shell', command: 'node' },
      }),
  ],
  [
    'A93 reviewer tool and effort flags stay out of the file when the user changes the REVIEW effort',
    () =>
      reviewerSave(
        codexOwnFile,
        [...reviewerTool, ...reviewerEffortLow],
        reviewerEdit({ effort: 'high' }),
        {
          shown: { ...planCli, timeout: 600, effort: 'low' },
          file: { ...codexOwn, effort: 'high' },
          reloaded: { ...planCli, timeout: 600, effort: 'low' },
        },
      ),
  ],
  [
    'A94 a reviewer tool flag writes the tool with the model the user picks for it',
    () =>
      reviewerSave(codexOwnFile, reviewerTool, reviewerEdit({ model: 'sonnet' }), {
        shown: { ...planCli, timeout: 600 },
        file: { ...sonnet, timeout: 600 },
        reloaded: { ...sonnet, timeout: 600 },
      }),
  ],
  [
    'A95 a reviewer model flag stays out of the file when the user changes the effort of a REVIEW that follows PLAN',
    () => {
      const opus = { ...planCli, model: 'opus' };
      return reviewerSave(
        makeConfig({ planner: opus, implementer: planCli }),
        reviewerModel,
        reviewerEdit({ effort: 'high' }),
        {
          shown: { ...planCli, model: 'm' },
          file: { ...opus, effort: 'high' },
          reloaded: { ...planCli, model: 'm', effort: 'high' },
        },
      );
    },
  ],
  [
    'A96 a first-start reviewer model flag stays out of the file when the user changes only the REVIEW effort',
    () =>
      withProject(undefined, async (dir) => {
        await firstSave(dir, reviewerModel, 'D2');
        const session = loadedConfig();
        expect(session.reviewer).toEqual({ ...planCli, model: 'm' });
        const picked = reviewerEdit({ effort: 'high' })(session);
        expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
        expect(loadConfig(dir).config.reviewer).toStrictEqual({ ...reviewCli, effort: 'high' });
        expect(loadedConfig()).toEqual(picked);
        expect(reloadEdited(dir, unrelatedEdit).reviewer).toEqual({ ...planCli, model: 'm' });
      }),
  ],
  [
    'A97 a reviewer tool flag stays out of the file when the user confirms the automatic model',
    () =>
      reviewerSave(codexOwnFile, reviewerTool, reviewerEdit({ model: 'auto' }), {
        shown: { ...planCli, timeout: 600 },
        file: { ...codexOwn, model: 'auto' },
        reloaded: { ...planCli, timeout: 600 },
      }),
  ],
  [
    'A98 a reviewer tool flag lets the picker save the saved REVIEW tool with another model whole',
    () =>
      reviewerSave(
        { ...cliInherited, reviewer: { ...codexOwn, effort: 'medium' } },
        reviewerTool,
        reviewerTo({ ...reviewCli, model: 'gpt-5.4', timeout: 600 }),
        {
          shown: { ...planCli, timeout: 600 },
          file: { ...reviewCli, model: 'gpt-5.4', timeout: 600 },
          reloaded: { ...planCli, timeout: 600 },
        },
      ),
  ],
  [
    'A99 reviewer tool and model flags stay out of the file when the user picks the automatic model',
    () =>
      reviewerSave(
        codexOwnFile,
        [...reviewerTool, '--reviewer-model', 'sonnet'],
        reviewerEdit({ model: 'auto' }),
        {
          shown: { ...sonnet, timeout: 600 },
          file: { ...codexOwn, model: 'auto' },
          reloaded: { ...sonnet, timeout: 600 },
        },
      ),
  ],
  [
    'A100 a BUILD tool flag stays out of the BUILD profile when the user changes only the BUILD effort',
    () => {
      const codexBuild = { ...reviewCli, model: 'gpt-5.5' };
      const config: Config = {
        ...makeConfig({ planner: planCli, implementer: codexBuild }),
        implementerProfiles: {
          default: 'fast',
          profiles: { fast: { ...codexBuild, label: 'Fast build' } },
        },
      };
      return withProject(config, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(['--implementer', 'claude-code'])));
        expect(loadedConfig().implementer).toEqual(planCli);
        const picked = updateDefaultImplementerConfig(loadedConfig(), (runner) => ({
          ...runner,
          effort: 'high',
        }));
        expect(await configStore.save(picked)).toMatchObject({ kind: 'saved' });
        const saved = loadConfig(dir).config;
        expect(saved.implementer).toStrictEqual({ ...codexBuild, effort: 'high' });
        expect(saved.implementerProfiles?.profiles.fast).toStrictEqual({
          ...codexBuild,
          effort: 'high',
          label: 'Fast build',
        });
        expect(reloadEdited(dir, unrelatedEdit).implementer).toEqual(planCli);
      });
    },
  ],
  [
    'A101 REVIEW None in the file keeps a REVIEW effort change in the session when a reviewer tool flag shows the tool',
    () => reviewNoneKeepsChange(reviewerTool, reviewerEdit({ effort: 'high' })),
  ],
  [
    'A102 REVIEW None in the file keeps a REVIEW effort change in the session when reviewer tool and model flags show the seat',
    () =>
      reviewNoneKeepsChange(
        [...reviewerTool, '--reviewer-model', 'sonnet'],
        reviewerEdit({ effort: 'high' }),
      ),
  ],
  [
    'A103 REVIEW None in the file keeps a REVIEW Prompt budget change in the session when a reviewer tool flag shows the tool',
    () => reviewNoneKeepsChange(reviewerTool, reviewerEdit({ contextLength: 8192 })),
  ],
  [
    'A104 REVIEW None in the file lets the picker save the tool a reviewer tool flag shows with the model the user picks',
    () =>
      reviewerSave(cliNone, reviewerTool, reviewerEdit({ model: 'sonnet' }), {
        shown: planCli,
        file: sonnet,
        reloaded: sonnet,
      }),
  ],
  [
    'A105 REVIEW None in the file stays when the user confirms the automatic model of the tool a reviewer tool flag shows',
    () =>
      reviewerSave(cliNone, reviewerTool, reviewerEdit({ model: 'auto' }), {
        shown: planCli,
        file: 'none',
        reloaded: planCli,
      }),
  ],
  [
    'A106 REVIEW None in the file stays when the user saves another seat while a reviewer tool flag shows a tool',
    () =>
      reviewerSave(cliNone, reviewerTool, unrelatedEdit, {
        shown: planCli,
        file: 'none',
        reloaded: planCli,
      }),
  ],
  [
    'A107 a save with a reviewer tool flag reports the REVIEW runner it wrote to the file',
    () =>
      withProject(codexOwnFile, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(reviewerTool)));
        const result = await configStore.save(reviewerEdit({ effort: 'high' })(loadedConfig()));
        expect(result.kind).toBe('saved');
        if (result.kind === 'saved') {
          expect(result.diskConfig.reviewer).toStrictEqual({ ...codexOwn, effort: 'high' });
          expect(result.diskConfig).toEqual(loadConfig(dir).config);
        }
      }),
  ],
  [
    'A108 a confirm of the Auto row a reviewer tool flag shows leaves the files untouched and names REVIEW None',
    () =>
      withProject(cliNone, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(reviewerTool)));
        const before = snapshot(dir);
        const picked = reviewerEdit({ model: 'auto' })(loadedConfig());
        const result = await configStore.save(picked);
        expect(reviewerSaveLine('seat', picked, result)).toBe(
          `Saved REVIEW None to .splitbrief/config.yaml · ${sessionKeepsClaude}`,
        );
        expect(snapshot(dir)).toEqual(before);
      }),
  ],
  [
    'A109 a REVIEW fallback saved again after the None refusal names only the tool a reviewer tool flag gives',
    () =>
      withProject(cliNone, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(reviewerTool)));
        const before = snapshot(dir);
        const picked = reviewerEdit({ fallback: { tool: 'codex' } })(loadedConfig());
        expect((await configStore.save(picked)).kind).toBe('failure');
        const retry = await configStore.save(picked);
        expect(reviewerSaveLine('fallback', picked, retry)).toBe(
          `Saved REVIEW fallback None to .splitbrief/config.yaml · ${sessionKeepsClaude}`,
        );
        expect(snapshot(dir)).toEqual(before);
      }),
  ],
  [
    'A110 a REVIEW fallback save under a reviewer tool flag names the seat tool the flag gives, not the fallback',
    () =>
      withProject(codexOwnFile, async (dir) => {
        configStore.load(dir, workflowOptsToCLIOverrides(optsOf(reviewerTool)));
        const picked = reviewerEdit({ fallback: { tool: 'codex' } })(loadedConfig());
        const result = await configStore.save(picked);
        expect(loadConfig(dir).config.reviewer).toStrictEqual({
          ...codexOwn,
          fallback: { tool: 'codex' },
        });
        expect(reviewerSaveLine('fallback', picked, result)).toBe(
          `Saved REVIEW fallback · OpenAI Codex CLI · auto to .splitbrief/config.yaml · ${sessionKeepsClaude}`,
        );
      }),
  ],
];

async function firstStartParity() {
  await withProject(undefined, async (projectDir) => {
    const fields = [
      ['', 'codex'],
      ['-model', 'custom-coder'],
      ['-command', 'node'],
      ['-api-base', 'http://127.0.0.1:12434/v1'],
      ['-api-key-env', 'SEAT_TEST_KEY'],
      ['-args', 'seat-argument'],
      ['-output-format', 'text'],
      ['-context-length', '8192'],
    ];
    const resultOf = (read: () => Config) => {
      try {
        return read();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    for (const crew of ['D1', 'D2'] as const) {
      const detected = selectDefaultCrew(detectionFor(crew));
      if (detected === null) throw new Error('Expected a detected crew');
      for (const role of ['planner', 'implementer', 'reviewer']) {
        const roleFields = role === 'implementer' ? fields : [...fields, ['-effort', 'high']];
        for (let mask = 0; mask < 2 ** roleFields.length; mask++) {
          const flags = roleFields.flatMap(([suffix, value], bit) =>
            mask & (1 << bit) ? [`--${role}${suffix}`, String(value)] : [],
          );
          const overrides = workflowOptsToCLIOverrides(optsOf(flags));
          const setup = resultOf(() => {
            configStore.load(projectDir, overrides);
            configStore.setInitialCrew(detected);
            return loadedConfig();
          });
          // The existing parity suite also checks readiness and persistence through ensureHeadlessConfig.
          const headless = resultOf(() => selectInitialCrew({ detected, overrides }).effective);
          expect(setup, `${crew}: ${flags.join(' ')}`).toEqual(headless);
        }
      }
    }
  });
}

it.each(rows)('%s', async (_name, run) => {
  await run();
});
