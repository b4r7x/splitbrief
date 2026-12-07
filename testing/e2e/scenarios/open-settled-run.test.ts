import { tryClaimSession } from '../../../src/core/sessions/lock/ownership.js';
import { pasteCommand } from '../helpers/printed-command.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createInitialState } from '../../../src/core/state/machine.js';
import { RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { seedReadyRun } from '../helpers/applying-run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { cli, createStopContinueFixture, readState } from '../helpers/stop-continue-fixture.js';

it.each([
  ['continue', 'ready', 'Ready to apply'],
  ['resume', 'ready', 'Ready to apply'],
  ['continue', 'ended', 'Ended'],
  ['resume', 'discarded', 'Discarded'],
  ['resume', 'applied', 'Applied to your checkout'],
] as const)('%s opens a %s run for inspection', async (command, status, heading) => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { ref, statePath } = await seedReadyRun(fixture);
    if (status !== 'ready') {
      const state =
        status === 'ended'
          ? createInitialState('Inspect the closed run')
          : readState(fixture, ref.sessionId);
      saveState(ref, { ...state, ...RUN_CREW });
      const action = { ended: 'end-run', applied: 'apply', discarded: 'discard' }[status];
      const closed = await cli(fixture, ['continue', ref.sessionId, '--action', action]);
      expect(closed.exitCode, closed.stderr).toBe(0);
    }
    const before = readFileSync(statePath, 'utf8');
    await withBuiltCliTerminal(
      {
        viewport: { cols: 120, rows: 40 },
        requirement: 'required',
        argv: ['dist/cli.js', command, ref.sessionId, '--project', ref.projectDir],
        env: { ...safeChildEnvironment(fixture.tmpDir), XDG_STATE_HOME: fixture.stateHome },
      },
      async (_child, screen, _buffer, until) => {
        await until(
          () => {
            const frame = screen();
            expect(frame).toContain(heading);
            if (status === 'ready') {
              expect(frame).toMatch(/▌ Apply\s+write/u);
              expect(frame).toMatch(/Show diff\s+open/u);
              expect(frame).toMatch(/Discard\s+close/u);
            } else {
              expect(frame).toContain('Run closed');
            }
          },
          { timeout: 20_000 },
        );
      },
    );
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it('continue --json exits 1 with the Apply and Discard commands for a ready run', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { ref } = await seedReadyRun(fixture);
    const result = await cli(fixture, ['continue', ref.sessionId], {
      json: true,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `Apply with: splitbrief continue ${ref.sessionId} --project ${ref.projectDir} --action apply --json`,
    );
    expect(result.stderr).toContain(
      `Discard with: splitbrief continue ${ref.sessionId} --project ${ref.projectDir} --action discard --json`,
    );
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it('opens the terminal restart printed by an unflagged Discard that loses its claim', async () => {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  try {
    const { ref } = await seedReadyRun(fixture);
    const release = tryClaimSession(ref);
    if (!release) throw new Error('Could not hold the fixture claim');
    let command: string;
    try {
      const result = pasteCommand(
        fixture,
        `splitbrief continue ${ref.sessionId} --project ${ref.projectDir} --action discard`,
      );
      expect(result.exitCode, result.stderr).toBe(1);
      const restart = /then run '(splitbrief continue .+)'\./.exec(result.stderr)?.[1];
      if (!restart) throw new Error(result.stderr);
      command = restart;
    } finally {
      release();
    }
    expect(command).toBe(`splitbrief continue ${ref.sessionId} --project ${ref.projectDir}`);
    await withBuiltCliTerminal(
      {
        executable: '/bin/sh',
        argv: ['-c', 'splitbrief() { exec "$TEST_NODE" dist/cli.js "$@"; }\n' + command],
        env: {
          ...safeChildEnvironment(fixture.tmpDir),
          TEST_NODE: process.execPath,
          XDG_STATE_HOME: fixture.stateHome,
        },
        viewport: { cols: 120, rows: 40 },
        requirement: 'required',
      },
      async (_child, screen, _buffer, until) => {
        await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 20_000 });
      },
    );
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it.each(['quit', 'contested restart'])(
  'reopens the run from a sibling after %s',
  async (source) => {
    const fixture = createStopContinueFixture(undefined, {
      builtCli: true,
      projectName: 'sk-learn-classification-examples',
    });
    const sibling = join(fixture.tmpDir, 'sibling');
    mkdirSync(sibling);
    try {
      const { ref } = await seedReadyRun(fixture);
      const stderrFile = join(fixture.tmpDir, 'quit-stderr');
      const terminal = {
        viewport: { cols: 120, rows: 40 },
        requirement: 'required' as const,
        executable: '/bin/sh',
        env: {
          ...safeChildEnvironment(fixture.tmpDir),
          XDG_STATE_HOME: fixture.stateHome,
          TEST_SIBLING: sibling,
          TEST_NODE: process.execPath,
          TEST_CLI: resolve(import.meta.dirname, '../../../dist/cli.js'),
          TEST_STDERR: stderrFile,
        },
      };
      let command: string;
      if (source === 'quit') {
        await withBuiltCliTerminal(
          {
            ...terminal,
            argv: [
              '-c',
              'exec "$TEST_NODE" "$TEST_CLI" continue "$1" --project "$2" 2>"$TEST_STDERR"',
              'sh',
              ref.sessionId,
              ref.projectDir,
            ],
          },
          async (child, screen, _buffer, until) => {
            const exit = Promise.withResolvers<void>();
            const listener = child.onExit(() => exit.resolve());
            try {
              await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 20_000 });
              child.write('\x03');
              await until(() => expect(screen()).toContain('Press ctrl+c again to quit'), {
                timeout: 1_000,
              });
              child.write('\x03');
              await exit.promise;
            } finally {
              listener.dispose();
            }
          },
        );
        const stderr = readFileSync(stderrFile, 'utf8');
        const match = /^Continue this run with: (.+)$/m.exec(stderr);
        if (!match?.[1]) throw new Error(stderr || 'Quit printed no restart command');
        command = match[1];
      } else {
        const release = tryClaimSession(ref);
        if (!release) throw new Error('Could not hold the fixture claim');
        try {
          const result = pasteCommand(
            fixture,
            `splitbrief continue ${shellQuoteArg(ref.sessionId)} --project ${shellQuoteArg(ref.projectDir)} --action discard`,
          );
          expect(result.exitCode, result.stderr).toBe(1);
          const match = /then run '(splitbrief continue .+)'\./.exec(result.stderr);
          if (!match?.[1]) throw new Error(result.stderr);
          command = match[1];
        } finally {
          release();
        }
      }
      await withBuiltCliTerminal(
        {
          ...terminal,
          argv: [
            '-c',
            'cd "$TEST_SIBLING" || exit 1\nsplitbrief() { exec "$TEST_NODE" "$TEST_CLI" "$@"; }\n' +
              command,
          ],
        },
        async (_child, screen, _buffer, until) => {
          await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 20_000 });
        },
      );
    } finally {
      cleanupTempDir(fixture.tmpDir);
    }
  },
);
