import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { seedReadyRun } from '../helpers/applying-run.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { DEFAULT_REDACTION_MARKER } from '../../../src/utils/redact/secrets.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { PlanAnswer } from '../../../src/core/schemas/plan.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const viewport = { cols: 120, rows: 40 };
const wait = { timeout: 15_000 };
const question = 'Which outputs should the helper produce?';
const requests = ['Add a total helper.', 'Include a unit test.'] as const;
const answers = ['Include the subtotal.', 'Include the final total.'] as const;
const questions = {
  kind: 'questions',
  questions: [
    { id: 'outputs', text: question, choices: null, default: 'Include only the final total.' },
  ],
} satisfies Extract<PlanAnswer['result'], { kind: 'questions' }>;

it('keeps a blank line in the request and answers a planner question in two lines', async () => {
  const target = createStopContinueFixture(() => '');
  const home = useTrustHome('multiline-submit-keys');
  try {
    const captured = [
      join(target.tmpDir, 'request.txt'),
      join(target.tmpDir, 'answer.txt'),
    ] as const;
    const planner = join(target.tmpDir, 'planner.mjs');
    const clock = join(target.tmpDir, 'clock.mjs');
    const advanceClock = join(target.tmpDir, 'advance-clock');
    writeFileSync(
      clock,
      `import { existsSync } from 'node:fs';
const now = Date.now;
Date.now = () => now() + (existsSync(${JSON.stringify(advanceClock)}) ? ${PROMPT_TYPEAHEAD_GRACE_MS} : 0);
`,
    );
    writeFileSync(
      planner,
      `import { existsSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const [first, second] = ${JSON.stringify(captured)};
const next = existsSync(first) ? second : first;
writeFileSync(next, Buffer.concat(chunks));
process.stdout.write(JSON.stringify({ result: ${JSON.stringify(questions)} }));
`,
    );
    const config = loadConfig(target.projectDir).config;
    if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
      throw new Error('Expected a shell planner and an agent implementer.');
    }
    const replayConfig = {
      ...config,
      planner: { ...config.planner, args: [planner] },
      implementer: { ...config.implementer, args: ['--version'] },
    };
    writeConfig(target.projectDir, replayConfig);
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(home.home),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: replayConfig,
      pathEnv: env.PATH ?? '',
    });

    await runWithPtyChild(
      {
        requirement: 'required',
        argv: ['--import', clock, 'dist/cli.js', '--project', target.projectDir],
        spawnOptions: {
          name: 'xterm-256color',
          ...viewport,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let exited = false;
        const display = ptyScreen(child, viewport);
        const { screen } = display;
        const replies = forwardTerminalReplies(display.terminal, child);
        const end = child.onExit((event) => {
          exited = true;
          exit.resolve(event);
        });
        try {
          const [first, second] = captured;
          await display.until(() => expect(screen()).toContain('Describe your feature'), wait);
          const request = requests.join('');
          child.write(request);
          await display.until(() => expect(screen()).toContain(request), wait);
          const requestRows = () => {
            const frame = screen();
            const rows = frame.split('\n');
            const prefix = rows.findIndex((line) => line.includes(requests[0]));
            const suffix = rows.findIndex((line) => line.includes(requests[1]));
            return {
              breaks: prefix >= 0 && suffix >= 0 ? suffix - prefix : null,
              pasteMarker: frame.match(/\[Pasted #[^\]]+\]/u)?.[0] ?? null,
            };
          };
          child.write('\x1b[D'.repeat(requests[1].length));
          child.write('\n\n\n');
          await display.until(
            () => expect(requestRows()).toEqual({ breaks: 3, pasteMarker: null }),
            wait,
          );
          child.write('\x7f');
          await display.until(
            () => expect(requestRows()).toEqual({ breaks: 2, pasteMarker: null }),
            wait,
          );
          expect(existsSync(first)).toBe(false);
          child.write('\r');

          await display.until(() => {
            const frame = screen();
            expect(frame).toContain(question);
            expect(frame).toContain('tab write');
          }, wait);
          expect(readFileSync(first, 'utf8')).toContain(requests.join('\n\n'));
          writeFileSync(advanceClock, '');
          child.write('\t');
          await display.until(() => expect(screen()).toContain('↑/tab menu'), wait);
          child.write(answers[0]);
          await display.until(() => expect(screen()).toContain(answers[0]), wait);
          child.write('\x1b\r');
          child.write(answers[1]);
          await display.until(() => expect(screen()).toContain(answers[1]), wait);
          expect(existsSync(second)).toBe(false);
          child.write('\r');

          await expect
            .poll(() => existsSync(second) && readFileSync(second, 'utf8'), wait)
            .toContain(answers.join('\n'));
        } finally {
          if (!exited) await terminatePtyProcessGroup(child, exit.promise);
          end.dispose();
          replies.dispose();
          display.dispose();
        }
      },
    );
  } finally {
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});

it.each([
  [80, 'Copy the connection details to the support request for the test: password:'],
  [
    160,
    'Copy the connection details to the support request so the account owner can review the database test: password:',
  ],
] as const)(
  'masks a multiline opening request in both transcript views at %i columns',
  async (cols, label) => {
    const target = createStopContinueFixture(() => '', {
      isolation: 'none',
      consult: () => `() => ${JSON.stringify(JSON.stringify({ result: questions }))}`,
    });
    const home = useTrustHome('multiline-transcript');
    const request = `${label} example\nNext step`;
    try {
      const env: Readonly<Record<string, string>> = {
        ...safeChildEnvironment(home.home),
        XDG_STATE_HOME: target.stateHome,
      };
      await trustDeclaredRunners({
        projectDir: target.projectDir,
        config: loadConfig(target.projectDir).config,
        pathEnv: env.PATH ?? '',
      });
      const terminal = {
        viewport: { cols, rows: 50 },
        requirement: 'required' as const,
        env,
      };
      for (const view of ['live', 'reopened'] as const) {
        const sessionId = readActive(target.projectDir);
        if (view === 'reopened' && !sessionId) throw new Error('Missing opening request run');
        const args = view === 'live' ? ['start', request] : ['continue', String(sessionId)];
        await withBuiltCliTerminal(
          {
            ...terminal,
            argv: ['dist/cli.js', ...args, '--project', target.projectDir, '--allow-repo-runners'],
          },
          async (_child, screen, _buffer, until) => {
            await until(() => expect(screen()).toContain(question), wait);
            const lines = screen().split('\n');
            const start = lines.findIndex((line) => line.includes('❯ Copy the connection details'));
            const column = lines[start]?.indexOf('❯ Copy') ?? 0;
            expect.soft(start, view).toBeGreaterThanOrEqual(0);
            expect
              .soft(
                lines.slice(start, start + 3).map((line) => line.slice(column).trim()),
                view,
              )
              .toEqual([`❯ ${label}`, DEFAULT_REDACTION_MARKER, 'Next step']);
          },
        );
      }
    } finally {
      home.restore();
      cleanupTempDir(target.tmpDir);
    }
  },
);

it.each([80, 160])('displays a planner reply live and reopened at %i columns', async (cols) => {
  const target = createStopContinueFixture();
  try {
    const { ref } = await seedReadyRun(target);
    const reply = {
      type: 'planner_text',
      role: 'planner',
      phase: 'researching',
      content: 'markdown',
      ts: 1000,
      text: [
        '```pem',
        '-----BEGIN PRIVATE KEY-----',
        'SYNTHETIC-KEY-BODY',
        '-----END PRIVATE KEY-----',
        '```',
        'Keep this instruction.',
        '',
        'Password: required',
        'Ask your administrator to set it.',
        '',
        '```text',
        'DB_PASSWORD=required',
        '```',
        'A password is required.',
      ].join('\n'),
    } as const;
    for (const view of ['live', 'reopened'] as const) {
      await withBuiltCliTerminal(
        {
          viewport: { cols, rows: 50 },
          requirement: 'required',
          argv: ['dist/cli.js', 'continue', ref.sessionId, '--project', ref.projectDir],
          env: { ...safeChildEnvironment(target.tmpDir), XDG_STATE_HOME: target.stateHome },
        },
        async (_child, screen, _buffer, until) => {
          await until(() => expect(screen()).toContain('Ready to apply'), wait);
          if (view === 'live') appendEngineEvent(ref, reply);
          await until(() => expect(screen()).toContain('A password is required.'), wait);
          const frame = screen();
          const lines = frame.split('\n');
          const begin = lines.findIndex((line) => line.includes('-----BEGIN PRIVATE KEY-----'));
          expect.soft(begin, view).toBeGreaterThanOrEqual(0);
          expect.soft(lines[begin + 1], view).toContain(DEFAULT_REDACTION_MARKER);
          expect.soft(lines[begin + 2], view).toContain('-----END PRIVATE KEY-----');
          expect.soft(frame, view).not.toContain('SYNTHETIC-KEY-BODY');
          expect.soft(lines.slice(begin + 3).join('\n'), view).toContain('Keep this instruction.');
          expect.soft(frame, view).toContain('Password: REDACTED');
          expect.soft(frame, view).toContain('Ask your administrator to set it.');
          expect.soft(frame, view).toContain('DB_PASSWORD=***REDACTED***');
          expect.soft(frame.match(/\*\*\*REDACTED\*\*\*/gu), view).toHaveLength(2);
        },
      );
    }
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
