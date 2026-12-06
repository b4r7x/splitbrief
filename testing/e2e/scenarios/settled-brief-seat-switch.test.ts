import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { sessionsRoot } from '../../../src/core/paths.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createStopContinueFixture, PLAN_ANSWER } from '../helpers/stop-continue-fixture.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { steeringPaths } from '../helpers/steer-e2e-shims.js';
import {
  readSteeringCaptures,
  runSteeringCli,
  STEERING_WAIT,
} from '../helpers/steer-e2e-workflow.js';
import { transcriptText } from '../helpers/transcript-text.js';

it('shows the changed BUILD seat under the passed brief and the next running brief', async () => {
  const second = makeTaskSpec({
    id: 'T002',
    title: 'Add a farewell',
    intent: 'Return a farewell for a name',
    suggestedFiles: ['src/farewell.ts'],
    criteria: ['C2'],
    checks: [{ id: 'T002-K1', kind: 'test', value: 'src/farewell.ts' }],
    dependsOn: ['T001'],
    batch: 2,
  });
  const plan = {
    ...PLAN_ANSWER.result,
    tasks: [...PLAN_ANSWER.result.tasks, second],
    criteria: [
      ...PLAN_ANSWER.result.criteria,
      { id: 'C2', text: second.intent, checkIds: ['T002-K1'] },
    ],
  };
  const fixture = createStopContinueFixture(() => '', {
    isolation: 'none',
    consult: () => `() => ${JSON.stringify(JSON.stringify({ result: plan }))}`,
  });
  await runSteeringCli(
    { kind: 'cli', tool: 'opencode', model: 'anthropic/claude-sonnet-4-6', contextLength: 200_000 },
    async ({ target, child }) => {
      const display = ptyScreen(child, { cols: 100, rows: 30 });
      const { screen } = display;
      const write = (keys: string) => child.write(keys);
      const shows = (pattern: RegExp) =>
        display.until(() => expect(screen()).toMatch(pattern), { timeout: 10_000 });
      try {
        await expect
          .poll(() => existsSync(steeringPaths(target.tmpDir, 'opencode').started), STEERING_WAIT)
          .toBe(true);
        await shows(/Message BUILD on T001/);
        write('\x1b');
        await shows(/▌ Stop now/);
        write('\r');
        await shows(/▌ Resume\s+continue this run/);
        write('\t');
        await shows(/Type a correction/);
        write('/crew build');
        await shows(/›\s*\/crew build/);
        write('\r');
        await shows(/BUILD · tool, model, effort/);
        await moveCursorTo(screen, write, '\x1b[A', /▌ Claude Code CLI/);
        write('\r');
        await shows(/▌ auto/);
        await moveCursorTo(screen, write, '\x1b[B', /▌ Sonnet 5\.5/);
        write('\r');
        await shows(/▌ .*effort +auto/);
        write(' ');
        await shows(/▌ .*effort +low/);
        write('\r');
        await shows(/Saved BUILD/);
        write('\t');
        await shows(/⏎ to continue/);
        write('\r');
        const next = steeringPaths(target.tmpDir, 'claude-code');
        await expect.poll(() => existsSync(next.started), STEERING_WAIT).toBe(true);
        writeFileSync(next.release, '');
        await expect
          .poll(
            () =>
              readSteeringCaptures(target.tmpDir).filter(
                (entry) => entry.tool === 'claude-code' && entry.kind === 'call',
              ).length,
            STEERING_WAIT,
          )
          .toBe(2);
        await shows(/Message BUILD on T002/);
        const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
        if (sessionId === undefined) throw new Error('Missing active run');
        const { events } = await readRunEvents({ projectDir: target.projectDir, sessionId });
        const rows = transcriptText(events)
          .split('\n')
          .map((line) => line.trim());
        const heading = rows.findIndex((line) =>
          /\bT001 Add a greeting helper .* · passed\b/.test(line),
        );
        expect(heading, rows.join('\n')).toBeGreaterThanOrEqual(0);
        expect(rows[heading + 1]).toBe('Claude Code CLI · Sonnet 5.5 · low');
        expect(rows.slice(heading + 2)).toContainEqual(
          expect.stringMatching(
            /BUILD activity .*interrupted {2}\[OpenCode CLI · Claude Sonnet 4\.6\b/,
          ),
        );
        const running = rows.findIndex((line) =>
          /\bT002 Add a farewell .*src\/farewell\.ts/.test(line),
        );
        expect(running, rows.join('\n')).toBeGreaterThanOrEqual(0);
        expect(rows[running + 1]).toBe('Claude Code CLI · Sonnet 5.5 · low');
      } finally {
        display.dispose();
      }
    },
    fixture,
  );
});
