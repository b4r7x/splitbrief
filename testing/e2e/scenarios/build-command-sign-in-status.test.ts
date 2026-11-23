import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { cannotConsult } from '#testing/helpers/typed-planner.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  findMarker,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

it.each([
  {
    name: 'a sign-in refusal',
    output: 'Error: not logged in\n',
    code: 1,
    consulted: false,
    diagnostic: 'Error: not logged in',
  },
  {
    name: 'a successful sign-in status followed by an ordinary error',
    output: 'Sign in was successful.\nError: workspace index is corrupt.\n',
    code: 23,
    consulted: true,
    diagnostic: 'Error: workspace index is corrupt.',
  },
])('shows the outcome of $name', async (row) => {
  const fixture = createStopContinueFixture(
    () => `
      for await (const chunk of process.stdin) void chunk;
      process.stderr.write(${JSON.stringify(row.output)});
      process.exitCode = ${row.code};
    `,
    {
      isolation: 'none',
      consult: () => `(prompt) => {
        if (!/^# Consult on a failing task$/m.test(prompt)) return undefined;
        return ${JSON.stringify(JSON.stringify(cannotConsult('The workspace needs attention.')))};
      }`,
    },
  );
  onTestFinished(() => cleanupTempDir(fixture.tmpDir));

  const result = await cli(fixture, ['start', 'Add a greeting helper']);
  expect(result.exitCode, result.stderr).toBe(1);
  const sessionId = readActive(fixture.projectDir);
  if (sessionId === null) throw new Error(result.stderr);
  const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
  const errors = events.flatMap((event) =>
    event.type === 'implementer_generate_failed' ? [event.error] : [],
  );
  expect(events.filter((event) => event.type === 'consult_answered')).toHaveLength(
    row.consulted ? 1 : 0,
  );
  expect(result.stderr.includes('Seat down (runner-unauthenticated)')).toBe(!row.consulted);
  expect(errors).toEqual([expect.stringContaining(row.diagnostic)]);
  expect(errors[0]).toContain(`exited with code ${row.code}`);
  if (!row.consulted) {
    const { screen } = await openHaltedRun(fixture, { heading: 'Signed out', cliOutput: result });
    try {
      expect(stripAnsiStyles(screen.lastFrame())).toContain('Error: not logged in');
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  }
});

const refusal = 'Error: not logged in';

describe.each([
  { mode: 'plain', workspace: 'checkout', isolation: 'none', json: false },
  { mode: 'json', workspace: 'worktree', isolation: 'worktree', json: true },
] as const)('late BUILD sign-out in $mode on the $workspace', ({ isolation, json }) => {
  let fixture: ReturnType<typeof createStopContinueFixture>;
  let halted: Awaited<ReturnType<typeof cli>>;
  let sessionId: string;

  beforeAll(async () => {
    fixture = createStopContinueFixture(
      (projectDir) => `
        import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
        for await (const chunk of process.stdin) void chunk;
        appendFileSync(${JSON.stringify(join(dirname(projectDir), 'calls'))}, 'BUILD\\n');
        if (!existsSync(${JSON.stringify(join(dirname(projectDir), 'signed-in'))})) {
          mkdirSync('src', { recursive: true });
          writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
          process.stderr.write('Checking the workspace index.\\n'.repeat(170) + ${JSON.stringify(refusal + '\n')});
          process.exitCode = 1;
        } else {
          const marker = readFileSync(${JSON.stringify(MARKER_FILE)}, 'utf8');
          if (marker !== ${JSON.stringify(MARKER_SOURCE)}) throw new Error('Lost the halted brief files');
          writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
        }
      `,
      {
        isolation,
        builtCli: true,
        consult: () => `(prompt) => /^# Consult on a failing task$/m.test(prompt)
          ? ${JSON.stringify(JSON.stringify(cannotConsult('The command needs attention.')))}
          : undefined`,
      },
    );
    halted = await cli(fixture, ['start', 'Add a greeting helper'], { timeoutMs: 60_000, json });
    const active = readActive(fixture.projectDir);
    if (active === null) throw new Error(halted.stderr);
    sessionId = active;
  }, 90_000);

  afterAll(() => {
    if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  });

  it('shows the late BUILD sign-out live and when reopened', async () => {
    expect(halted.exitCode, halted.stderr).toBe(1);
    expect(halted.stderr).toContain('Seat down (runner-unauthenticated)');
    expect(readState(fixture, sessionId).pendingRecovery).toMatchObject({
      reason: 'runner-unauthenticated',
      seat: 'build',
      facts: { providerMessage: refusal },
    });
    const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
    const buildErrors = events.flatMap((event) =>
      event.type === 'implementer_generate_failed' ? [event.error] : [],
    );
    expect(buildErrors).toEqual([expect.stringContaining(`exited with code 1: ${refusal}`)]);
    expect(events.map((event) => event.type)).not.toContain('task_escalating');
    expect(events.filter((event) => event.type === 'consult_answered')).toHaveLength(0);
    expect(readFileSync(join(fixture.tmpDir, 'calls'), 'utf8')).toBe('BUILD\n');
    if (json) {
      const records = halted.stdout
        .trim()
        .split('\n')
        .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
      expect(records.filter((record) => record.type === 'recovery_required')).toEqual([
        expect.objectContaining({
          halt: 'seat-down',
          reason: 'runner-unauthenticated',
          providerMessage: refusal,
        }),
      ]);
    }

    const { screen } = await openHaltedRun(fixture, { heading: 'Signed out', cliOutput: halted });
    try {
      const frame = stripAnsiStyles(screen.lastFrame());
      expect(frame).toContain(refusal);
      expect(frame).toContain('Seat down');
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  });

  it('continues the signed-in seat from its saved halt and keeps the brief files', async () => {
    expect(readState(fixture, sessionId).pendingRecovery?.reason).toBe('runner-unauthenticated');
    const workspace = isolation === 'worktree' ? fixture.isolationTreesDir : fixture.projectDir;
    const marker = findMarker(workspace);
    if (marker === null) throw new Error('The halted run lost the marker file');
    expect(readFileSync(marker, 'utf8')).toBe(MARKER_SOURCE);

    writeFileSync(join(fixture.tmpDir, 'signed-in'), '');
    const continued = await cli(fixture, ['continue', sessionId, '--action', 'retry'], {
      timeoutMs: 60_000,
      json,
    });

    expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(0);
    expect(readFileSync(marker, 'utf8')).toBe(MARKER_SOURCE);
    const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
    expect(events.filter((event) => event.type === 'task_completed')).toHaveLength(1);
    expect(readFileSync(join(fixture.tmpDir, 'calls'), 'utf8')).toBe('BUILD\nBUILD\n');
  });
});
