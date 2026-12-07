import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import chalk from 'chalk';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { paint } from '../../../src/core/theme/paint.js';
import { resolveTheme } from '../../../src/core/theme/resolve.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import corpus from '../../fixtures/seat-failure/classifier-corpus.json' with { type: 'json' };
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import { cli, createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

isolateCliPathPerTest();

function signedOutPlanner(diagnostic: string) {
  const fixture = createStopContinueFixture(undefined, { builtCli: true });
  const { config } = loadConfig(fixture.projectDir);
  writeConfig(fixture.projectDir, {
    ...config,
    planner: {
      kind: 'shell',
      command: 'node',
      args: [
        '-e',
        'require("fs").readFileSync(0); console.error(process.argv[1]); process.exitCode = 1;',
        diagnostic,
      ],
      outputFormat: 'text',
    },
  });
  return fixture;
}

afterEach(() => vi.unstubAllEnvs());

it('a plain start prints how to continue after a long sign-in diagnostic', async () => {
  const scopes = Array.from({ length: 165 }, (_, i) => `projects/team-${i}/read`).join(', ');
  const fixture = signedOutPlanner(
    `HTTP 401 Unauthorized. Requested scopes: ${scopes}. Ask the organization owner to renew access.`,
  );
  try {
    const result = await cli(fixture, ['start', 'Add a greeting']);
    const halt = result.stderr.slice(result.stderr.lastIndexOf('Error:'));
    expect(halt).toContain('runner-unauthenticated');
    expect(halt.slice(-200)).toContain('Continue with: splitbrief continue');
    expect(halt.split('\n').slice(1, 4)).toEqual([
      expect.stringMatching(/^Custom Shell reported: HTTP 401 Unauthorized.*…$/),
      'Recommended: retry-same-worker',
      `Continue with: splitbrief continue ${readActive(fixture.projectDir)} --project ${fixture.projectDir} --action retry --plain`,
    ]);
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});

it('the 80-column halt panel shows the provider diagnostic after start', async () => {
  const diagnostic = corpus.samples['long-scopes'].message;
  const fixture = signedOutPlanner(diagnostic);
  const colorLevel = chalk.level;
  try {
    const result = await cli(fixture, ['start', 'Add a greeting'], {
      json: true,
      timeoutMs: 60_000,
    });
    const record = result.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((row) => row.type === 'recovery_required');
    expect(record?.providerMessage.trimEnd()).toBe(diagnostic);
    chalk.level = 3;
    vi.stubEnv('COLORFGBG', '15;0');
    const theme = resolveTheme({ variant: 'dark', level: 3, terminalBackground: undefined });
    const { screen } = await openHaltedRun(fixture, {
      heading: 'Seat down',
      cliOutput: result,
      viewport: { cols: 80, rows: 24 },
    });
    try {
      const styledFrame = screen.lastFrame();
      const frame = stripAnsiStyles(styledFrame);
      const panel = frame.slice(frame.lastIndexOf('Seat down'));
      expect(panel).toContain('HTTP 401 Unauthorized');
      expect(styledFrame).toContain(
        paint(theme.textDim, '  Custom Shell reported: HTTP 401 Unauthorized').replace(
          '\u001b[39m',
          '',
        ),
      );
      expect(panel).toMatch(
        /Custom Shell reported: HTTP 401 Unauthorized[^\n]*…[^\n]*\n[\s\S]*Try again +recommended/,
      );
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  } finally {
    chalk.level = colorLevel;
    cleanupTempDir(fixture.tmpDir);
  }
});

it.each([
  [
    'a 165-line sign-in failure',
    'HTTP 401 Unauthorized.\n' +
      Array.from(
        { length: 165 },
        (_, i) => 'Provider requested read permission for workspace ' + i,
      ).join('\n'),
  ],
  ['a one-line sign-in failure', 'HTTP 401 Unauthorized. Sign in again.'],
] as const)('the transcript quotes %s cleanly', async (id, diagnostic) => {
  const fixture = signedOutPlanner(diagnostic);
  try {
    const result = await cli(fixture, ['start', 'Add a greeting'], {
      json: true,
      timeoutMs: 60_000,
    });
    const { ref, screen } = await openHaltedRun(fixture, {
      heading: 'Seat down',
      cliOutput: result,
    });
    try {
      const { events } = await readRunEvents(ref);
      const row = events.find(
        (event) => event.type === 'error' && event.message.includes('Custom Shell reported:'),
      );
      if (row?.type !== 'error') throw new Error('Missing the attributed transcript error');
      if (id === 'a 165-line sign-in failure') {
        expect(row.message.length).toBeLessThan(diagnostic.length);
      } else {
        expect(row.message).toContain('Sign in again.)');
      }
    } finally {
      screen.unmount();
      await settleOpenedRuns();
    }
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
