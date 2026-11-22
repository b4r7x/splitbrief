import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { saveSummary } from '../../../src/core/sessions/io.js';
import { toEngineEventEntry } from '../../../src/core/sessions/log/writer.js';
import { saveState } from '../../../src/core/state/persistence.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { MAX_EVENTS } from '../../../src/stores/workflow/events/merge.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { makeRunnerActivity } from '#testing/helpers/events/workflow-activity.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { openClosedRun } from '../helpers/closed-run-screen.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const FEATURE = 'Retain a tool fold';
const SESSION = 'long-call-fold-identity';
const AT = '2026-09-14T09:41:00.000Z';
const TS = Date.parse(AT);
const DIFF = 'keep this line visible';
const TICK = 'The long call crossed the log cap';
const WARNING = 'Watch this recorded checkout';

function logText(events: EngineEvent[]): string {
  return events.map((event) => `${JSON.stringify(toEngineEventEntry(event))}\n`).join('');
}

it('keeps the chosen fold open after a long call crosses the log cap', async () => {
  const fixture = createStopContinueFixture(() => '', { isolation: 'none' });
  try {
    const ref = { projectDir: fixture.projectDir, sessionId: SESSION };
    const state = makeWorkflowState({
      feature: FEATURE,
      phase: 'complete',
      startedAt: AT,
      closed: { as: 'ended', at: AT },
    });
    saveState(ref, state);
    saveSummary(ref, {
      id: SESSION,
      feature: FEATURE,
      startedAt: TS,
      completedAt: TS,
      stateVersion: state.stateVersion,
      status: 'complete',
      summary: makeSummary({ feature: FEATURE, totalTasks: 0, completedByLocal: 0 }),
    });
    const log = join(sessionDir(ref.projectDir, ref.sessionId), SESSION_LOG_FILE);
    const completed = makeImplementerGenerate({ ts: TS, file: 'retained.ts', diff: `+ ${DIFF}` });
    const recordedUpdate = (tool: string, target: string, sequence: number) =>
      makeRunnerActivity({
        ts: TS,
        callId: 'recorded-call',
        sequence,
        activityId: `recorded-call:tool:${tool}`,
        stage: 'updated',
        kind: 'read',
        label: `reading ${target}`,
        target,
      });
    const recorded = [
      recordedUpdate('first', 'first-recorded.ts', 1),
      { type: 'warning', ts: TS, phase: 'implementing', message: WARNING } satisfies EngineEvent,
      recordedUpdate('second', 'second-recorded.ts', 2),
      recordedUpdate('third', 'third-recorded.ts', 3),
      recordedUpdate('fourth', 'fourth-recorded.ts', 4),
      recordedUpdate('first', 'latest-recorded.ts', 5),
    ];
    const earlier: EngineEvent[] = [
      { type: 'debug', ts: TS, phase: 'implementing', message: 'first evictable row' },
      { type: 'debug', ts: TS, phase: 'implementing', message: 'second evictable row' },
      { type: 'debug', ts: TS, phase: 'implementing', message: 'third evictable row' },
      { type: 'debug', ts: TS, phase: 'implementing', message: 'fourth evictable row' },
      completed,
      ...Array.from({ length: MAX_EVENTS - 11 }, (_, sequence) =>
        makeRunnerActivity({
          ts: TS,
          sequence,
          activityId: `call-1:tool:${sequence}`,
          kind: 'unknown',
          label: 'Updating invocation',
        }),
      ),
      ...recorded,
    ];
    writeFileSync(log, logText(earlier));
    const home = join(fixture.tmpDir, 'home');
    mkdirSync(home);
    await openClosedRun(
      {
        argv: ['dist/cli.js', '--project', ref.projectDir],
        env: { ...safeChildEnvironment(home), XDG_STATE_HOME: fixture.stateHome },
        viewport: { cols: 160, rows: 45 },
        settledText: 'retained.ts',
      },
      async ({ waitForText, waitForNoText, write, screen }) => {
        await waitForText(WARNING, 'fourth-recorded.ts');
        const recordedRows = () => screen().match(/Watch this recorded checkout|\w+-recorded\.ts/g);
        expect(recordedRows()).toEqual([
          'first-recorded.ts',
          WARNING,
          'third-recorded.ts',
          'fourth-recorded.ts',
          'latest-recorded.ts',
        ]);
        const folded = screen().split('\n');
        const foldLine = folded.findIndex((row) => row.includes('+1 earlier'));
        const foldColumn = folded[foldLine]?.indexOf('+1 earlier') ?? -1;
        expect(foldColumn).toBeGreaterThanOrEqual(0);
        const foldPosition = `${foldColumn + 1};${foldLine + 1}`;
        write(`\u001b[<0;${foldPosition}M\u001b[<0;${foldPosition}m`);
        await waitForText('second-recorded.ts');
        expect(recordedRows()).toEqual([
          'first-recorded.ts',
          WARNING,
          'second-recorded.ts',
          'third-recorded.ts',
          'fourth-recorded.ts',
          'latest-recorded.ts',
        ]);
        write('\u0004');
        await waitForText(DIFF);
        appendFileSync(
          log,
          logText([
            makeRunnerActivity({
              ts: TS + 1,
              sequence: MAX_EVENTS,
              activityId: 'call-1:tool:last',
            }),
            { type: 'warning', ts: TS + 2, phase: 'implementing', message: TICK },
          ]),
        );
        await waitForText(TICK);
        expect(screen()).toContain(DIFF);

        const lines = screen().split('\n');
        const line = lines.findIndex((row) => row.includes('retained.ts'));
        const column = lines[line]?.indexOf('retained.ts') ?? -1;
        expect(column).toBeGreaterThanOrEqual(0);
        const position = `${column + 1};${line + 1}`;
        write(`\u001b[<0;${position}M\u001b[<0;${position}m`);
        await waitForNoText(DIFF);
        write('\u0004');
        await waitForText(DIFF);
      },
    );
  } finally {
    cleanupTempDir(fixture.tmpDir);
  }
});
