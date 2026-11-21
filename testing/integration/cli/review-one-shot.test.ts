import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Command } from 'commander';
import YAML from 'yaml';
import {
  activateCompatibleCliShim,
  activateSafeCliShimPath,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { createDefaultConfig } from '../../../src/core/config/load/defaults.js';
import { toYaml } from '../../../src/core/config/load/transform.js';
import {
  CONFIG_FILE,
  REVIEWS_DIR,
  REVIEW_CHANGE_FILE,
  REVIEW_FILE,
  REVIEW_JSON_FILE,
  SPLITBRIEF_DIR,
} from '../../../src/core/paths.js';
import { AUTOMATIC_MODEL } from '../../../src/core/providers/automatic-model.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import type { ReviewVerdict } from '../../../src/core/schemas/review/verdict.js';
import { registerReviewCommand } from '../../../src/cli/commands/review.js';
import { resolveBareCommandOnPath } from '../../../src/lib/process/command-path.js';

// Runner availability is a live network claim; the shared no-claim mock keeps
// the verdict off whatever daemon this machine happens to be running.
vi.mock('../../../src/engine/runners/probe-availability.js', () => ({
  probeRunnerAvailability: async (
    ...args: Parameters<
      typeof import('../../../src/engine/runners/probe-availability.js').probeRunnerAvailability
    >
  ) => (await import('#testing/helpers/start-command.js')).probeRunnerAvailabilityMock(...args),
}));

// The typed answer the review seat returns; the command renders review.md from it.
const REVIEW_VERDICT: ReviewVerdict = {
  tasks: [],
  criteria: [],
  findings: [
    {
      id: 'F1',
      kind: 'defect',
      severity: 'minor',
      taskId: null,
      file: null,
      line: null,
      text: 'the changed line has no test.',
      acceptance: null,
      checkIds: null,
      criterionId: null,
    },
  ],
};
const REVIEW_TEXT = JSON.stringify(REVIEW_VERDICT);
const BLOCKING_REVIEW_TEXT = JSON.stringify({
  ...REVIEW_VERDICT,
  findings: REVIEW_VERDICT.findings.map((finding) => ({ ...finding, severity: 'blocking' })),
});

const CHANGED_LINE = 'the-line-the-reviewer-must-see';

let tmp: string;
let binDir: string;
let runLogPath: string;
let restoreCliShim: (() => void) | undefined;
let priorApiKey: string | undefined;

function writeConfig(dir: string, overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    join(dir, SPLITBRIEF_DIR, CONFIG_FILE),
    YAML.stringify(
      toYaml({
        ...createDefaultConfig(),
        planner: {
          kind: 'cli',
          tool: 'claude-code',
          model: AUTOMATIC_MODEL,
        },
        implementer: {
          kind: 'cli',
          tool: 'claude-code',
          model: AUTOMATIC_MODEL,
        },
        ...overrides,
      }),
    ),
    'utf-8',
  );
}

/**
 * A `shell` review seat: the whole point is that it needs no CLI tool at all,
 * so this run installs no fake `claude` and would fail if preparation still
 * enumerated the planner or the implementer.
 */
function inlineShellReviewer(answer = REVIEW_TEXT, status = 0): Record<string, unknown> {
  const child = [
    "const fs = require('node:fs');",
    "const prompt = fs.readFileSync(0, 'utf-8');",
    `fs.appendFileSync(${JSON.stringify(runLogPath)}, JSON.stringify({ args: [], prompt }) + '\\n');`,
    `process.stdout.write(${JSON.stringify(answer)});`,
    `process.exitCode = ${status};`,
  ].join('\n');
  return {
    kind: 'shell',
    command: process.execPath,
    args: ['-e', child],
    model: 'local-shell-reviewer',
  };
}

/**
 * The reviewer the session-free custom runtime exists for: an `agent` seat whose
 * execution tuple is declared under `customCommands`, so `createReviewer` takes
 * the configured-custom branch and the review text arrives as a leased declared
 * artifact rather than on stdout. The child records its own cwd so the test can
 * prove the stage — and with it the lease — was disposed.
 */
function configuredAgentReviewer(): Record<string, unknown> {
  const child = [
    "const fs = require('node:fs');",
    "const prompt = fs.readFileSync(0, 'utf-8');",
    `fs.appendFileSync(${JSON.stringify(runLogPath)}, JSON.stringify({ args: [], prompt, cwd: process.cwd() }) + '\\n');`,
    `fs.writeFileSync(process.env.SPLITBRIEF_DECLARED_ARTIFACT_PATH, ${JSON.stringify(REVIEW_TEXT)});`,
  ].join('\n');
  return {
    reviewer: {
      kind: 'agent',
      command: process.execPath,
      args: ['-e', child],
      model: 'configured-agent-reviewer',
    },
    customCommands: {
      'configured-agent-reviewer': {
        label: 'Configured agent reviewer',
        contract: 'direct',
        executable: process.execPath,
        argv: ['-e', child],
      },
    },
  };
}

/**
 * A physical `claude` that answers the admission probes and records every real
 * call, so the test can assert the spawn count and the argument vector the
 * review seat emitted rather than a mocked factory's promise. It replaces the
 * compatible shim's body and keeps its session credential home.
 */
function installFakeClaude(): void {
  const shim = installCompatibleCliShim({
    directory: binDir,
    tool: 'claude-code',
  });
  const version = CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion;
  const script = [
    '#!/usr/bin/env node',
    "const { appendFileSync, readFileSync } = require('node:fs');",
    `const runLogPath = ${JSON.stringify(runLogPath)};`,
    `const reviewText = ${JSON.stringify(REVIEW_TEXT)};`,
    `const version = ${JSON.stringify(version)};`,
    'const args = process.argv.slice(2);',
    'if (args.length === 1 && args[0] === "--version") {',
    '  console.log("claude " + version);',
    '  process.exit(0);',
    '}',
    'if (args.length === 2 && args[0] === "auth" && args[1] === "status") {',
    '  console.log("authenticated");',
    '  process.exit(0);',
    '}',
    // Every other probe (--help among them) answers nothing: a help text with no
    // recognisable flag leaves the arg-vector preflight conservative.
    'if (!args.includes("-p")) process.exit(0);',
    'const prompt = readFileSync(0, "utf-8");',
    'appendFileSync(runLogPath, JSON.stringify({ args, prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "assistant", session_id: "fake-review-session", message: { content: [{ type: "text", text: reviewText }] } }));',
    'console.log(JSON.stringify({ type: "result", result: reviewText, session_id: "fake-review-session", usage: { input_tokens: 40, output_tokens: 20 } }));',
  ].join('\n');
  writeFileSync(shim.path, script + '\n', 'utf-8');
  restoreCliShim = activateCompatibleCliShim(shim);
}

/** A physical `codex` that answers the admission probes and records the review call. */
function installFakeCodex(): void {
  const shim = installCompatibleCliShim({
    directory: binDir,
    tool: 'codex',
  });
  const descriptor = CLI_TOOL_CATALOG.codex;
  const script = [
    '#!/usr/bin/env node',
    "const { appendFileSync, readFileSync } = require('node:fs');",
    `const runLogPath = ${JSON.stringify(runLogPath)};`,
    `const reviewText = ${JSON.stringify(REVIEW_TEXT)};`,
    `const version = ${JSON.stringify(`${descriptor.command} ${descriptor.compatibility.testedVersion}`)};`,
    'const args = process.argv.slice(2);',
    'if (args.length === 1 && args[0] === "--version") {',
    '  console.log(version);',
    '  process.exit(0);',
    '}',
    'if (args.length === 2 && args[0] === "login" && args[1] === "status") {',
    '  console.log("authenticated");',
    '  process.exit(0);',
    '}',
    'if (!args.includes("exec")) process.exit(0);',
    'const prompt = readFileSync(0, "utf-8");',
    'appendFileSync(runLogPath, JSON.stringify({ args, prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "thread.started", thread_id: "fake-review-thread" }));',
    'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reviewText } }));',
    'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 20 } }));',
  ].join('\n');
  writeFileSync(shim.path, script + '\n', 'utf-8');
  restoreCliShim = activateCompatibleCliShim(shim);
}

/** A physical `opencode` that answers the admission probes and records the review call. */
function installFakeOpencode(): void {
  const path = join(binDir, 'opencode');
  const script = [
    '#!/usr/bin/env node',
    "const { appendFileSync, readFileSync } = require('node:fs');",
    `const runLogPath = ${JSON.stringify(runLogPath)};`,
    `const reviewText = ${JSON.stringify(REVIEW_TEXT)};`,
    `const version = ${JSON.stringify(CLI_TOOL_CATALOG.opencode.compatibility.testedVersion)};`,
    'const args = process.argv.slice(2);',
    'if (args.length === 1 && args[0] === "--version") {',
    '  console.log(version);',
    '  process.exit(0);',
    '}',
    'if (args[0] === "auth" && args[1] === "list") {',
    '  console.log(JSON.stringify([{ id: "opencode-go", name: "OpenCode Go", connections: [{ type: "credential" }] }]));',
    '  process.exit(0);',
    '}',
    'if (args[0] !== "run") process.exit(0);',
    'const prompt = readFileSync(0, "utf-8");',
    'appendFileSync(runLogPath, JSON.stringify({ args, prompt }) + "\\n");',
    'console.log(JSON.stringify({ type: "text", part: { type: "text", text: reviewText } }));',
    'console.log(JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens: { input: 40, output: 20 } } }));',
  ].join('\n');
  writeFileSync(path, script + '\n', { encoding: 'utf-8', mode: 0o755 });
  restoreCliShim = activateSafeCliShimPath(binDir);
}

function readRunLog(): Array<{ args: string[]; prompt: string; cwd?: string }> {
  if (!existsSync(runLogPath)) return [];
  return readFileSync(runLogPath, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string; cwd?: string });
}

async function runReview(
  args: string[],
  onLine?: (line: string) => void,
): Promise<{ stdout: string; exitCode: number }> {
  const program = new Command();
  program.name('splitbrief').exitOverride();
  registerReviewCommand(program);
  const chunks: string[] = [];
  program.configureOutput({
    writeOut: (str) => {
      chunks.push(str);
    },
    writeErr: (str) => {
      chunks.push(str);
    },
  });
  const originalLog = console.log;
  const originalWrite = process.stdout.write.bind(process.stdout);
  console.log = (...parts: unknown[]) => {
    const line = parts.map(String).join(' ');
    onLine?.(line);
    chunks.push(line + '\n');
  };
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  let exitCode = 0;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(['node', 'splitbrief', 'review', ...args]);
    exitCode = Number(process.exitCode ?? 0);
  } catch (err) {
    const failure = err as { exitCode?: number; message?: string };
    exitCode = typeof failure.exitCode === 'number' ? failure.exitCode : 1;
    if (failure.message !== undefined) chunks.push(failure.message + '\n');
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    process.exitCode = originalExitCode;
  }
  return { stdout: stripVTControlCharacters(chunks.join('')), exitCode };
}

beforeEach(() => {
  resetAllStores();
  tmp = createTempDir('cli-review-one-shot');
  binDir = createTempDir('cli-review-one-shot-bin');
  runLogPath = join(binDir, 'claude-runs.jsonl');
  createTestGitRepo(tmp);
  mkdirSync(join(tmp, SPLITBRIEF_DIR), { recursive: true });
  priorApiKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-only-review-key';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreCliShim?.();
  restoreCliShim = undefined;
  if (priorApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = priorApiKey;
  cleanupTempDir(binDir);
  cleanupTempDir(tmp);
});

describe('CLI integration: splitbrief review', () => {
  it('lists the seat and base flags in its help', () => {
    const program = new Command();
    program.name('splitbrief').exitOverride();
    registerReviewCommand(program);

    const help = program.commands[0]?.helpInformation().replace(/\s+/g, ' ') ?? '';

    expect(help).toContain('--reviewer <spec>');
    expect(help).toContain('<tool>[:<model>][@<effort>]');
    expect(help).toContain('--base <ref>');
    // A one-shot review runs no hooks, so it offers no hook-trust flag; the
    // auth escape hatch its own remediation names is the one it does offer.
    expect(help).not.toContain('--allow-hooks');
    expect(help).toContain('--allow-unverified-auth');
  });

  it('refuses an option-shaped --base instead of handing it to git', async () => {
    writeConfig(tmp);
    const probe = join(tmp, 'probe.txt');

    const { stdout, exitCode } = await runReview(['--project', tmp, '--base', `--output=${probe}`]);

    expect(exitCode).not.toBe(0);
    expect(stdout).toContain("cannot start with '-'");
    expect(existsSync(probe)).toBe(false);
    expect(readRunLog()).toHaveLength(0);
  });

  it('a clean tree exits 0 without calling REVIEW', async () => {
    writeConfig(tmp, { reviewer: inlineShellReviewer() });

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(exitCode).toBe(0);
    expect(stdout).toContain('nothing to review');
    expect(readRunLog()).toHaveLength(0);
  });

  it.each([
    { diff: 'working tree', base: [] },
    { diff: '--base HEAD', base: ['--base', 'HEAD'] },
  ])('checks the explicit reviewer model only when $diff has changes', async ({ base }) => {
    writeConfig(tmp, { reviewer: { kind: 'cli', tool: 'codex' } });
    const args = ['--project', tmp, '--reviewer', 'llama-cpp', ...base];

    const clean = await runReview(args);
    expect(clean).toEqual({ exitCode: 0, stdout: 'nothing to review\n' });

    writeFileSync(join(tmp, 'init.txt'), CHANGED_LINE);
    const changed = await runReview(args);
    expect(changed.exitCode).toBe(1);
    expect(changed.stdout).toContain('an omitted model cannot be resolved');
    expect(readRunLog()).toHaveLength(0);
  });

  it.each([
    { spec: 'codex@bogus', source: 'inherited CLI', seat: {} },
    { spec: 'ollama@bogus', source: 'inherited CLI', seat: {} },
    { spec: 'shell', source: 'REVIEW None', seat: { reviewer: 'none' } },
    { spec: 'agent', source: 'REVIEW None', seat: { reviewer: 'none' } },
    ...['reviewer', 'planner'].map((role) => ({
      spec: 'private-review@bogus',
      source: role,
      seat: {
        [role]: {
          kind: 'api',
          provider: 'private-review',
          service: 'private-review',
          offering: 'payg',
          model: 'fixture-review',
          apiBase: 'https://review.example.test/v1',
          apiKey: 'fixture-key',
        },
      },
    })),
  ])(
    'accepts the name in $spec on a clean tree without resolving settings ($source)',
    async ({ spec, seat }) => {
      writeConfig(tmp, seat);
      const result = await runReview(['--project', tmp, '--reviewer', spec]);

      expect(result).toEqual({ exitCode: 0, stdout: 'nothing to review\n' });
      expect(readRunLog()).toHaveLength(0);
    },
  );

  it.each([
    { input: 'working tree', args: [], subject: 'the working tree' },
    { input: '--base', args: ['--base', 'HEAD'], subject: 'changes since HEAD' },
  ])(
    'a blocking verdict exits 2 after writing and printing the review ($input)',
    async ({ args, subject }) => {
      writeConfig(tmp, { reviewer: inlineShellReviewer(BLOCKING_REVIEW_TEXT) });
      writeFileSync(join(tmp, 'init.txt'), CHANGED_LINE);

      const { stdout, exitCode } = await runReview([
        '--project',
        tmp,
        '--allow-repo-runners',
        ...args,
      ]);

      expect(stdout).toContain(`Reviewing ${subject}`);
      expect(readRunLog()[0]?.prompt).toContain(CHANGED_LINE);
      expect(stdout).toContain('Verdict: fail');
      expect(stdout).toContain('  critical: the changed line has no test.');
      const reviewsRoot = join(SPLITBRIEF_DIR, REVIEWS_DIR);
      const stamps = readdirSync(join(tmp, reviewsRoot));
      expect(stamps).toHaveLength(1);
      const relativeDir = join(reviewsRoot, stamps[0] ?? '');
      expect(stdout.trimEnd().split('\n').at(-1)).toBe(join(relativeDir, REVIEW_FILE));
      expect(readFileSync(join(tmp, relativeDir, REVIEW_FILE), 'utf8')).toMatch(
        /### Verdict\n\nfail[\s\S]*the changed line has no test\./,
      );
      expect(
        JSON.parse(readFileSync(join(tmp, relativeDir, REVIEW_JSON_FILE), 'utf8')),
      ).toMatchObject({
        outcome: 'fail',
        verdict: JSON.parse(BLOCKING_REVIEW_TEXT),
      });
      expect(exitCode).toBe(2);
    },
  );

  it('pass exits 0 through an explicit REVIEW seat', async () => {
    const answer = JSON.stringify({ ...REVIEW_VERDICT, findings: [] });
    writeConfig(tmp, { reviewer: inlineShellReviewer(answer) });
    writeFileSync(join(tmp, 'init.txt'), CHANGED_LINE);

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(stdout).toMatch(/^Verdict: pass$/m);
    expect(readRunLog()).toHaveLength(1);
    expect(exitCode).toBe(0);
  });

  it.each([
    {
      scenario: 'process fails',
      answer: REVIEW_TEXT,
      status: 7,
      calls: 1,
      error: /exit(?:ed)?(?: with)? code 7|exit 7/i,
    },
    {
      scenario: 'repair is exhausted',
      answer: 'no verdict',
      status: 0,
      calls: 2,
      error: /after 2 attempts/,
    },
  ])(
    'a reviewer call with no usable verdict exits 1 ($scenario)',
    async ({ answer, status, calls, error }) => {
      writeConfig(tmp, { reviewer: inlineShellReviewer(answer, status) });
      writeFileSync(join(tmp, 'init.txt'), CHANGED_LINE);

      const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

      expect(readRunLog()).toHaveLength(calls);
      expect(stdout).toMatch(error);
      expect(stdout).not.toMatch(/Verdict:|### Verdict/);
      expect(existsSync(join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR))).toBe(false);
      expect(exitCode).toBe(1);
    },
  );

  it('failure to write the review record exits 1', async () => {
    writeConfig(tmp, { reviewer: inlineShellReviewer(BLOCKING_REVIEW_TEXT) });
    writeFileSync(join(tmp, 'init.txt'), CHANGED_LINE);
    writeFileSync(join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR), 'a file blocks this directory');

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(readRunLog()).toHaveLength(1);
    expect(stdout).toContain(REVIEWS_DIR);
    expect(stdout).not.toMatch(/Verdict:|### Verdict/);
    expect(exitCode).toBe(1);
  });

  it('refuses under REVIEW None when no --reviewer names a seat', async () => {
    writeConfig(tmp, { reviewer: 'none' });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeClaude();

    const { stdout, exitCode } = await runReview(['--project', tmp]);

    expect(exitCode).toBe(1);
    expect(stdout).toContain(
      'REVIEW is set to None; pass --reviewer to name a seat for this review.',
    );
    expect(readRunLog()).toHaveLength(0);
  });

  it('reviews under REVIEW None through the seat that --reviewer names', async () => {
    writeConfig(tmp, { reviewer: 'none' });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeClaude();

    const { stdout, exitCode } = await runReview(['--project', tmp, '--reviewer', 'claude-code']);

    expect(exitCode).toBe(0);
    expect(readRunLog()).toHaveLength(1);
    expect(stdout).toContain('pass_with_notes');
  });

  it('pass_with_notes exits 0 through inherited PLAN in one read-only call, without a session', async () => {
    writeConfig(tmp);
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeClaude();

    const { stdout, exitCode } = await runReview(['--project', tmp]);

    expect(exitCode).toBe(0);
    const runs = readRunLog();
    expect(runs).toHaveLength(1);
    const call = runs[0];
    expect(call?.args).toContain('--permission-mode');
    expect(call?.args[(call?.args.indexOf('--permission-mode') ?? -1) + 1]).toBe('plan');
    expect(call?.prompt).toContain(
      'none — review for correctness, scope creep, and test coverage of the diff',
    );
    expect(stdout).toContain('pass_with_notes');
    // The rendered review is markdown: its line breaks survive to stdout.
    expect(stdout).toContain('### Verdict\n\npass_with_notes');
    // A minor finding reads as a note, as review.md lists it under **Note**.
    expect(stdout).toContain('  note: the changed line has no test.');
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, 'sessions'))).toBe(false);

    const reviewsRoot = join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR);
    const stamps = readdirSync(reviewsRoot);
    expect(stamps).toHaveLength(1);
    const stampDir = join(reviewsRoot, stamps[0] ?? '');
    const changeFile = join(realpathSync(stampDir), REVIEW_CHANGE_FILE);
    expect(readFileSync(changeFile, 'utf-8')).toContain(CHANGED_LINE);
    expect(call?.prompt).toContain(`The change under review is in \`${changeFile}\``);
    expect(call?.prompt).not.toContain(CHANGED_LINE);
    expect(readFileSync(join(stampDir, REVIEW_FILE), 'utf-8')).toContain(
      '### Verdict\n\npass_with_notes',
    );
    // The typed record is the verdict's home; the markdown beside it is its rendering.
    expect(JSON.parse(readFileSync(join(stampDir, REVIEW_JSON_FILE), 'utf-8'))).toMatchObject({
      outcome: 'pass-with-notes',
      cycle: 0,
    });
  });

  it('hands a Codex reviewer the diff as a file beside its review, not in the prompt', async () => {
    writeConfig(tmp, { reviewer: { kind: 'cli', tool: 'codex', model: AUTOMATIC_MODEL } });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeCodex();

    const { stdout, exitCode } = await runReview(['--project', tmp]);

    expect(exitCode, stdout).toBe(0);
    const runs = readRunLog();
    expect(runs).toHaveLength(1);
    const reviewsRoot = join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR);
    const stamps = readdirSync(reviewsRoot);
    expect(stamps).toHaveLength(1);
    const changeFile = join(realpathSync(join(reviewsRoot, stamps[0] ?? '')), REVIEW_CHANGE_FILE);
    expect(readFileSync(changeFile, 'utf-8')).toContain(CHANGED_LINE);
    const prompt = runs[0]?.prompt ?? '';
    expect(prompt).toContain(`The change under review is in \`${changeFile}\``);
    expect(prompt).not.toContain(CHANGED_LINE);
    // A one-shot review has no tasks, so its prompt speaks of none.
    expect(prompt).not.toContain('tasks that changed it');
    expect(prompt).not.toContain('Changed Files provenance');
    expect(stdout).toContain('pass_with_notes');
  });

  it('keeps the diff in the prompt of an API reviewer and writes no change file', async () => {
    writeConfig(tmp, {
      reviewer: {
        kind: 'api',
        provider: 'custom-endpoint',
        service: 'custom-endpoint',
        offering: 'payg',
        apiBase: 'https://api.example.test/v1',
        apiKey: 'test-key',
        model: 'custom/test-review-model',
        contextLength: 200_000,
      },
    });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    const prompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.includes('/models')) {
          return Response.json({ data: [{ id: 'custom/test-review-model' }] });
        }
        prompts.push(await request.text());
        return makeOpenAiSseResponse([
          { content: REVIEW_TEXT },
          { usage: { prompt_tokens: 40, completion_tokens: 20 } },
        ]);
      }),
    );

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(exitCode, stdout).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(CHANGED_LINE);
    const reviewsRoot = join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR);
    const stamps = readdirSync(reviewsRoot);
    expect(existsSync(join(reviewsRoot, stamps[0] ?? '', REVIEW_CHANGE_FILE))).toBe(false);
  });

  it('retries a 503 from an API reviewer once and prints the review', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    writeConfig(tmp, {
      reviewer: {
        kind: 'api',
        provider: 'custom-endpoint',
        service: 'custom-endpoint',
        offering: 'payg',
        apiBase: 'https://api.example.test/v1',
        apiKey: 'test-key',
        model: 'custom/test-review-model',
        contextLength: 200_000,
      },
    });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    const prompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.includes('/models')) {
          return Response.json({ data: [{ id: 'custom/test-review-model' }] });
        }
        prompts.push(await request.text());
        if (prompts.length === 1) return new Response('upstream unavailable', { status: 503 });
        return makeOpenAiSseResponse([
          { content: REVIEW_TEXT },
          { usage: { prompt_tokens: 40, completion_tokens: 20 } },
        ]);
      }),
    );

    let markPrinted: () => void = () => {};
    const retryLine = new Promise<void>((resolve) => {
      markPrinted = () => resolve();
    });
    const running = runReview(['--project', tmp, '--allow-repo-runners'], (line) => {
      if (line.includes('retry 1 of 10')) markPrinted();
    });
    await Promise.race([retryLine, running]);
    await vi.advanceTimersByTimeAsync(2_000);
    const { stdout, exitCode } = await running;

    expect(exitCode, stdout).toBe(0);
    expect(stdout).toContain('Network or server failure · retry 1 of 10 in 2s');
    expect(prompts).toHaveLength(2);
    expect(stdout).toContain('pass_with_notes');
  });

  it('reviews through an inline shell reviewer without admitting any other runner', async () => {
    writeConfig(tmp, { reviewer: inlineShellReviewer() });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(exitCode).toBe(0);
    const runs = readRunLog();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).toContain(CHANGED_LINE);
    expect(stdout).toContain('pass_with_notes');
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, 'sessions'))).toBe(false);
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, 'active'))).toBe(false);
  });

  it('tells the effort an inherited REVIEW does not apply once, under the PLAN key that holds it', async () => {
    writeConfig(tmp, { planner: { ...inlineShellReviewer(), effort: 'high' } });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(exitCode, stdout).toBe(0);
    const lines = stderr.join('').split('\n');
    const effort = lines.filter((line) => line.includes('the effort setting is not applied'));
    expect(effort).toHaveLength(1);
    expect(effort[0]).toMatch(/^PLAN: the effort setting is not applied: /);
    expect(lines.filter((line) => line.startsWith('Fix: Delete effort from '))).toEqual([
      'Fix: Delete effort from planner in .splitbrief/config.yaml, or choose a tool that takes an effort in Settings > Crew > PLAN.',
    ]);
    expect(stdout).toContain('pass_with_notes');
  });

  it('gives the @ word of --reviewer to OpenCode as its variant, with no notice', async () => {
    writeConfig(tmp);
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeOpencode();
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    const { stdout, exitCode } = await runReview([
      '--project',
      tmp,
      '--reviewer',
      'opencode:opencode-go/kimi-k3@high',
    ]);

    expect(exitCode, stdout).toBe(0);
    const lines = stderr.join('').split('\n');
    expect(lines.filter((line) => line.includes('is ignored'))).toEqual([]);
    expect(lines.filter((line) => line.startsWith('Fix:'))).toEqual([]);
    const args = readRunLog()[0]?.args ?? [];
    expect(args[args.indexOf('--model') + 1]).toBe('opencode-go/kimi-k3#high');
  });

  it('gives the @effort of --reviewer to a tool that takes an effort flag, with no notice', async () => {
    writeConfig(tmp);
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeClaude();
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    const { stdout, exitCode } = await runReview([
      '--project',
      tmp,
      '--reviewer',
      'claude-code@high',
    ]);

    expect(exitCode, stdout).toBe(0);
    expect(
      stderr
        .join('')
        .split('\n')
        .filter((line) => line.includes('is ignored')),
    ).toEqual([]);
    const args = readRunLog()[0]?.args ?? [];
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });

  it('names the @effort of --reviewer when it is no effort level', async () => {
    writeConfig(tmp);
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    installFakeClaude();

    const { stdout, exitCode } = await runReview([
      '--project',
      tmp,
      '--reviewer',
      'claude-code@bogus',
    ]);

    expect(exitCode).not.toBe(0);
    expect(stdout).toContain('Invalid @bogus in --reviewer: bogus. Must be one of: ');
    expect(stdout).not.toContain('--reviewer-effort');
    expect(readRunLog()).toHaveLength(0);
  });

  it('reviews on Linux without bwrap and socat while claude-code is the default implementer', async () => {
    writeConfig(tmp, { reviewer: inlineShellReviewer() });
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');
    // Only the implementer starts Claude Code's sandbox; the review calls no implementer.
    const gitPath = resolveBareCommandOnPath('git', tmp);
    if (gitPath === null) throw new Error('git is not on PATH');
    symlinkSync(gitPath, join(binDir, 'git'));
    const originalPlatform = process.platform;
    const originalPath = process.env.PATH;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    process.env.PATH = binDir;
    let review: Awaited<ReturnType<typeof runReview>>;
    try {
      review = await runReview(['--project', tmp, '--allow-repo-runners']);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      process.env.PATH = originalPath;
    }

    expect(review.exitCode, review.stdout).toBe(0);
    expect(review.stdout).not.toContain('Claude Code sandbox cannot start');
    expect(readRunLog()).toHaveLength(1);
    expect(review.stdout).toContain('pass_with_notes');
  });

  it('reviews through a configured-custom reviewer seat', { timeout: 60_000 }, async () => {
    writeConfig(tmp, configuredAgentReviewer());
    writeFileSync(join(tmp, 'init.txt'), `init\n${CHANGED_LINE}\n`, 'utf-8');

    const { stdout, exitCode } = await runReview(['--project', tmp, '--allow-repo-runners']);

    expect(exitCode).toBe(0);
    const runs = readRunLog();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.prompt).toContain(CHANGED_LINE);
    // The child wrote nothing to stdout: this verdict came from the leased
    // declared artifact, reviewed and released by the session-free runtime.
    expect(stdout).toContain('pass_with_notes');
    const stageDir = runs[0]?.cwd ?? '';
    expect(stageDir).not.toBe('');
    expect(stageDir).not.toBe(tmp);
    expect(existsSync(stageDir)).toBe(false);
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, 'sessions'))).toBe(false);
    expect(existsSync(join(tmp, SPLITBRIEF_DIR, 'active'))).toBe(false);

    const reviewsRoot = join(tmp, SPLITBRIEF_DIR, REVIEWS_DIR);
    const stamps = readdirSync(reviewsRoot);
    expect(stamps).toHaveLength(1);
    expect(readFileSync(join(reviewsRoot, stamps[0] ?? '', REVIEW_FILE), 'utf-8')).toContain(
      'pass_with_notes',
    );
  });
});
