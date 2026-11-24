import { afterEach, expect, it } from 'vitest';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { recordRows } from '../../../src/features/workflow/closed/copy/rows.js';
import { factSpans } from '../../../src/features/workflow/closed/copy/rows.js';
import { deriveSummaryView } from '../../../src/features/workflow/closed/view-model.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  continueRun,
  createStopContinueFixture,
  endImplementerHold,
  startAndSignal,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture | undefined;

/** The whole seconds a closed row spells, as `formatTime` writes them (`1h 2m 3s`, `2m 10s`, `9s`). */
function shownSeconds(text: string): number {
  const units = { h: 3600, m: 60, s: 1 } as const;
  return [...text.matchAll(/(\d+)([hms])/g)].reduce(
    (sum, [, value, unit]) => sum + Number(value) * units[unit as keyof typeof units],
    0,
  );
}

afterEach(async () => {
  if (fixture !== undefined) {
    await endImplementerHold(fixture);
    cleanupTempDir(fixture.tmpDir);
  }
  fixture = undefined;
});

it('counts planning and the whole brief in the closed stage rows after a stop and a Continue, and their times add up to Ran', {
  timeout: 240_000,
}, async () => {
  fixture = createStopContinueFixture(undefined, { isolation: 'none' });
  const target = fixture;
  const stopped = await startAndSignal(target, 'SIGINT', target.projectDir);
  expect(stopped.exitCode).toBe(130);
  const continued = await continueRun(target);
  expect(continued.exitCode, continued.stderr).toBe(0);

  const ref = { projectDir: target.projectDir, sessionId: stopped.sessionId };
  const record = readRunRecord(ref, false);
  const view = deriveSummaryView({ record });
  if (view === null) throw new Error(`The run did not close: ${record.status.kind}`);
  // Each stage row ends with the time of its stage; the record states the whole time as Ran.
  const lastFact = (label: string) =>
    recordRows(view)
      .flatMap((row) => ('brief' in row ? [] : [row]))
      .find((row) => row.label === label)
      ?.segments.flatMap((fact) => factSpans(fact).map((span) => span.text))
      .at(-1) ?? '';
  expect(lastFact('Plan')).toMatch(/^\d+[hms]/);
  const stages = ['Plan', 'Build', 'Review'].map((label) => shownSeconds(lastFact(label)));
  expect(stages.reduce((sum, value) => sum + value, 0)).toBe(shownSeconds(lastFact('Ran')));

  const { events } = await readRunEvents(ref);
  const readerAt = events.findIndex(
    (event) => event.type === 'queue_reader' && event.phase === 'complete',
  );
  expect(readerAt).toBeGreaterThanOrEqual(0);
  expect(readerAt).toBeLessThan(events.findIndex((event) => event.type === 'workflow_complete'));
  const completed = events.find((event) => event.type === 'task_completed');
  if (completed?.type !== 'task_completed') throw new Error('The brief never completed');
  const timings = record.summary?.phaseTimings ?? {};
  expect(timings.implementing).toBeGreaterThanOrEqual(completed.duration);
  expect(timings.review).toBeGreaterThan(0);
  const phaseSum = Object.values(timings).reduce((sum, ms) => sum + ms, 0);
  expect(phaseSum).toBe(record.summary?.activeTime);
});
