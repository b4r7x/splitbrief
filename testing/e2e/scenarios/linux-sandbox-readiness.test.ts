import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { SPLITBRIEF_IDENTITY } from '../../../src/core/identity.js';
import { ISOLATION_TREES_DIR } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { resolveBareCommandOnPath } from '../../../src/lib/process/command-path.js';
import { CLI_HELP_FIXTURES } from '#testing/helpers/arg-vector-help.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const ONE_SHOT_REVIEW = {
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

const FINAL_REVIEW = passingVerdict({
  kind: 'final',
  taskIds: PLAN_ANSWER.result.tasks.map(({ id }) => id),
  criterionIds: PLAN_ANSWER.result.criteria.map(({ id }) => id),
});

const SANDBOX_WARNING = 'Claude Code sandbox cannot start: bwrap and socat are not on PATH.';
const INSTALL = 'sudo apt-get install bubblewrap socat';

const ReadinessRecordSchema = z.object({
  type: z.literal('readiness_report'),
  report: z.object({
    status: z.string(),
    checks: z.array(
      z.object({
        id: z.string(),
        severity: z.string(),
        summary: z.string(),
        remediation: z.string().nullable(),
        nextAction: z.string().optional(),
      }),
    ),
  }),
});

let tmpDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (tmpDir !== undefined) cleanupTempDir(tmpDir);
  tmpDir = undefined;
});

function createFixture(
  isolation: 'none' | 'worktree',
  { refusal, oneShotReview = false }: { refusal?: string; oneShotReview?: boolean } = {},
) {
  tmpDir = createTempDir('linux-sandbox-readiness');
  const projectDir = join(tmpDir, 'project');
  const stateHome = join(tmpDir, 'state');
  const home = join(tmpDir, 'home');
  mkdirSync(projectDir);
  mkdirSync(stateHome);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), '{"fixture":true}\n');
  createTestGitRepo(projectDir, { 'README.md': '# Greeting\n' });
  writeFileSync(join(projectDir, 'README.md'), '# Greeting project\n');

  const bin = join(tmpDir, 'bin');
  mkdirSync(bin);
  const git = resolveBareCommandOnPath('git', projectDir);
  if (git === null) throw new Error('git is not on PATH');
  symlinkSync(git, join(bin, 'git'));
  symlinkSync(process.execPath, join(bin, 'node'));

  const provider = CLI_TOOL_CATALOG['claude-code'];
  const help = readFileSync(join(CLI_HELP_FIXTURES, 'claude-help.txt'), 'utf8');
  const buildCwd = join(tmpDir, 'build-cwd');
  writeFakeNodeCli(
    bin,
    'claude',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('claude ${provider.compatibility.testedVersion}'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
if (args.includes('--help')) { console.log(${JSON.stringify(help)}); process.exit(0); }
const emit = (entry) => console.log(JSON.stringify({ session_id: 'sandbox-replay', ...entry }));
const reply = (prompt) => {
  if (args[args.indexOf('--permission-mode') + 1] === 'plan') {
    const typed = ${oneShotReview}
      ? ${JSON.stringify(ONE_SHOT_REVIEW)}
      : /^# Final Implementation Review$/m.test(prompt)
        ? ${JSON.stringify(FINAL_REVIEW)}
        : ${JSON.stringify(PLAN_ANSWER)};
    emit({ type: 'result', subtype: 'success', result: JSON.stringify(typed), structured_output: typed });
    return;
  }
  fs.writeFileSync(${JSON.stringify(buildCwd)}, process.cwd());
  const refusal = ${JSON.stringify(refusal ?? null)};
  if (refusal !== null) { console.error(refusal); process.exitCode = 1; return; }
  console.error('⚠ Sandbox disabled: sandbox is enabled but dependencies are missing: bwrap, socat');
  fs.mkdirSync('src', { recursive: true });
  fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  emit({ type: 'result', subtype: 'success', result: 'Done.' });
};
if (args.includes('--input-format')) {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.once('line', (line) => {
    reply(JSON.parse(line).message.content);
    lines.close();
    process.stdin.destroy();
  });
} else {
  reply(fs.readFileSync(0, 'utf8'));
}
`,
  );

  const preload = join(tmpDir, 'preload.mjs');
  const sandboxLookups = join(tmpDir, 'sandbox-lookups');
  writeFileSync(sandboxLookups, '');
  writeFileSync(
    preload,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
Object.defineProperty(process, 'platform', { value: 'linux' });
globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };
if (${oneShotReview}) {
  const programs = ${JSON.stringify(['bwrap', 'socat'].map((program) => join(bin, program)))};
  const statSync = fs.statSync;
  fs.statSync = (path, ...options) => {
    if (programs.includes(path)) fs.appendFileSync(${JSON.stringify(sandboxLookups)}, path + '\\n');
    return statSync(path, ...options);
  };
  syncBuiltinESMExports();
}
`,
  );

  const claude = {
    kind: 'cli',
    tool: 'claude-code',
    model: 'sonnet',
    contextLength: 200_000,
  } as const;
  writeConfig(
    projectDir,
    makeConfig({
      planner: claude,
      implementer: claude,
      validation: { endChecks: false, testCommand: 'node --version' },
      workflow: { approve: 'none', isolation },
    }),
  );
  vi.stubEnv('PATH', bin);
  vi.stubEnv('HOME', home);
  return { projectDir, stateHome, preload, buildCwd, sandboxLookups };
}

function runCli(
  fixture: ReturnType<typeof createFixture>,
  args: readonly string[],
): ReturnType<typeof spawnCli> {
  return spawnCli({
    args: ['--import', fixture.preload, 'dist/cli.js', ...args, '--project', fixture.projectDir],
    stateHome: fixture.stateHome,
    timeoutMs: 30_000,
    reapProjectDir: fixture.projectDir,
  });
}

function jsonRecords(stdout: string): unknown[] {
  return stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function expectSandboxWarning(records: unknown[]): void {
  const { report } = ReadinessRecordSchema.parse(records[0]);
  const check = report.checks.find(({ id }) => id === 'runners.sandbox.claude-code');
  expect(check).toMatchObject({
    severity: 'warning',
    summary: SANDBOX_WARNING,
    remediation: expect.stringContaining(INSTALL),
  });
  expect(check?.nextAction).toBeUndefined();
  expect(report.status, JSON.stringify(report.checks)).toBe('ready-with-warnings');
}

describe('e2e: Claude Code sandbox readiness on Linux without bwrap and socat', () => {
  it('reviews, because a one-shot review calls no implementer', async () => {
    const fixture = createFixture('none', { oneShotReview: true });

    const review = await runCli(fixture, ['review']);

    expect(review.exitCode, `${review.stdout}\n${review.stderr}`).toBe(0);
    expect(`${review.stdout}${review.stderr}`).not.toContain(SANDBOX_WARNING);
    expect(review.stdout).toContain('pass_with_notes');
    expect(readFileSync(fixture.sandboxLookups, 'utf8')).toBe('');
  });

  it.each([
    { isolation: 'none', workspace: 'checkout', format: '--plain' },
    { isolation: 'worktree', workspace: 'worktree', format: '--plain' },
    { isolation: 'none', workspace: 'checkout', format: '--json' },
    { isolation: 'worktree', workspace: 'worktree', format: '--json' },
  ] as const)(
    'doctor warns and start reaches BUILD without the sandbox programs ($workspace $format)',
    async ({ isolation, format }) => {
      const fixture = createFixture(isolation);

      const doctor = await runCli(fixture, format === '--json' ? ['doctor', '--json'] : ['doctor']);
      const start = await runCli(fixture, ['start', 'add a greeting helper', format]);

      if (format === '--json') {
        expectSandboxWarning(jsonRecords(doctor.stdout));
        expectSandboxWarning(jsonRecords(start.stdout));
      } else {
        expect(doctor.stdout).toContain(`warning  ${SANDBOX_WARNING}`);
        expect(doctor.stdout).toContain(INSTALL);
        expect(`${start.stdout}${start.stderr}`).toContain(SANDBOX_WARNING);
      }
      expect(doctor.exitCode, `${doctor.stdout}\n${doctor.stderr}`).toBe(0);
      expect(start.exitCode, `${start.stdout}\n${start.stderr}`).toBe(0);

      const cwd = readFileSync(fixture.buildCwd, 'utf8');
      if (isolation === 'none') {
        expect(cwd).toBe(realpathSync(fixture.projectDir));
      } else {
        const trees = join(fixture.stateHome, SPLITBRIEF_IDENTITY.slug, ISOLATION_TREES_DIR);
        const relativeCwd = relative(realpathSync(trees), cwd);
        expect(relativeCwd).not.toMatch(/^(?:$|\.\.)/);
      }
    },
  );

  it.each([
    'Error: Bash blocked by permissions',
    'Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: bwrap, socat',
  ])(
    'a real BUILD permission refusal is reported after advisory admission (%s)',
    async (refusal) => {
      const fixture = createFixture('none', { refusal });

      const start = await runCli(fixture, ['start', 'add a greeting helper', '--json']);

      expect(start.exitCode, `${start.stdout}\n${start.stderr}`).toBe(1);
      const records = jsonRecords(start.stdout);
      expectSandboxWarning(records);
      expect(readFileSync(fixture.buildCwd, 'utf8')).toBe(realpathSync(fixture.projectDir));
      expect(records).toContainEqual(
        expect.objectContaining({
          type: 'recovery_required',
          reason: 'implementer-recipe-invalid',
          message: 'Claude Code CLI rejected the command SPLITBRIEF built for it',
        }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          type: 'event',
          data: expect.objectContaining({
            type: 'recovery_prompted',
            headline: 'Tool recipe rejected by Claude Code CLI',
            issue: expect.objectContaining({
              details: expect.arrayContaining([`Claude Code CLI reported: ${refusal}`]),
            }),
          }),
        }),
      );
    },
  );
});
