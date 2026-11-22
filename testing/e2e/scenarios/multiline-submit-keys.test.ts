import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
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
        const terminal = new XtermHeadless.Terminal({
          ...viewport,
          allowProposedApi: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: viewport.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const replies = forwardTerminalReplies(terminal, child);
        const data = child.onData((output) => terminal.write(output));
        const end = child.onExit((event) => {
          exited = true;
          exit.resolve(event);
        });
        try {
          const [first, second] = captured;
          await expect.poll(screen, wait).toContain('Describe your feature');
          const request = requests.join('');
          child.write(request);
          await expect.poll(screen, wait).toContain(request);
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
          await expect.poll(requestRows, wait).toEqual({ breaks: 3, pasteMarker: null });
          child.write('\x7f');
          await expect.poll(requestRows, wait).toEqual({ breaks: 2, pasteMarker: null });
          expect(existsSync(first)).toBe(false);
          child.write('\r');

          await expect.poll(screen, wait).toContain(question);
          expect(readFileSync(first, 'utf8')).toContain(requests.join('\n\n'));
          writeFileSync(advanceClock, '');
          child.write('\t');
          await expect.poll(screen, wait).toContain('↑/tab menu');
          child.write(answers[0]);
          await expect.poll(screen, wait).toContain(answers[0]);
          child.write('\x1b\r');
          child.write(answers[1]);
          await expect.poll(screen, wait).toContain(answers[1]);
          expect(existsSync(second)).toBe(false);
          child.write('\r');

          await expect
            .poll(() => existsSync(second) && readFileSync(second, 'utf8'), wait)
            .toContain(answers.join('\n'));
        } finally {
          if (!exited) await terminatePtyProcessGroup(child, exit.promise);
          end.dispose();
          data.dispose();
          replies.dispose();
          terminal.dispose();
        }
      },
    );
  } finally {
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
});
