import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { PLAN_FILE, SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { isRunAccountingEvent } from '../../../src/core/phases/of-event.js';
import { PlanProposalSchema, PlanSchema } from '../../../src/core/schemas/plan.js';
import { writePlanJson } from '../../../src/core/sessions/plan-file.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { formatPlanMarkdown } from '../../../src/engine/spec/plan/markdown.js';
import { taskFromSpec } from '../../../src/engine/spec/plan/tasks.js';
import { factSpans, runRows } from '../../../src/features/workflow/closed/copy/rows.js';
import { phaseTimes } from '../../../src/features/workflow/closed/copy/stage-facts.js';
import { deriveSummaryView } from '../../../src/features/workflow/closed/view-model.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

it('shows Build time from the first workspace snapshot after continuing an older plan', async () => {
  const target = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation: 'none' },
  );
  const { projectDir } = target;
  const sessionId = 'older-plan';
  const ref = { projectDir, sessionId };
  const dir = sessionDir(projectDir, sessionId);
  try {
    const config = loadConfig(projectDir).config;
    writeConfig(projectDir, { ...config, workflow: { ...config.workflow, approve: 'plan' } });
    const started = Date.parse('2026-11-18T10:00:00Z');
    const parked = started + 3_000;
    const proposal = PlanProposalSchema.parse(PLAN_ANSWER.result);
    const state = createInitialState(proposal.summary, new Date(started));
    saveState(ref, {
      ...state,
      phase: 'reviewing-plan',
      approve: 'plan',
      plan: PlanSchema.parse(proposal),
      tasks: proposal.tasks.map((spec) => taskFromSpec(spec, projectDir)),
    });
    writePlanJson(ref, proposal);
    writeFileSync(join(dir, PLAN_FILE), formatPlanMarkdown(proposal, []));
    appendEngineEvent(ref, {
      type: 'workflow_started',
      ts: started,
      phase: 'planning',
      feature: state.feature,
    });
    appendEngineEvent(ref, { type: 'plan_card_opened', ts: parked, phase: 'reviewing-plan' });

    const clock = join(target.tmpDir, 'clock.mjs');
    // Make both timing boundaries visible in the whole-second stage rows.
    writeFileSync(
      clock,
      `import { readFileSync } from 'node:fs';
const now = Date.now;
let snapshotLogged = false;
let reviewReaderLogged = false;
Date.now = () => {
  const log = readFileSync(${JSON.stringify(join(dir, SESSION_LOG_FILE))}, 'utf8');
  snapshotLogged ||= log.includes('"type":"snapshot_created"');
  reviewReaderLogged ||= log
    .split('\\n')
    .some((line) => line.includes('"type":"queue_reader"') && line.includes('"phase":"final-review"'));
  return now() + (snapshotLogged ? 4_000 : 0) + (reviewReaderLogged ? 4_000 : 0);
};
`,
    );
    const result = await spawnCli({
      args: [
        '--import',
        clock,
        'dist/cli.js',
        'continue',
        sessionId,
        '--plain',
        '--allow-repo-runners',
        '--project',
        projectDir,
      ],
      stateHome: target.stateHome,
      timeoutMs: 60_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);

    const { events } = await readRunEvents(ref);
    const resumed = events.find((event) => event.type === 'workflow_resumed');
    const approved = events.find((event) => event.type === 'plan_approved');
    const snapshot = events.find((event) => event.type === 'snapshot_created');
    const briefs = events.find(
      (event) => event.type === 'tasks_planned' && event.phase === 'implementing',
    );
    const review = events.find(
      (event) => event.phase === 'final-review' && isRunAccountingEvent(event),
    );
    const complete = events.find((event) => event.type === 'workflow_complete');
    if (!resumed || !approved || !snapshot || !briefs || !review || !complete) {
      throw new Error('Expected Continue to approve the plan, take a snapshot, and finish the run');
    }
    expect(snapshot.phase).toBe('implementing');
    expect(snapshot.ts).toBeGreaterThanOrEqual(approved.ts);
    expect(briefs.ts - snapshot.ts).toBeGreaterThanOrEqual(4_000);

    const record = readRunRecord(ref, false);
    const summary = deriveSummaryView({ record });
    if (summary === null) throw new Error(`The run did not close: ${record.status.kind}`);
    const planMs = parked - started + snapshot.ts - resumed.ts;
    const buildMs = review.ts - snapshot.ts;
    const reviewMs = complete.ts - review.ts;
    const times = phaseTimes(
      [
        { phase: 'planning', ms: planMs },
        { phase: 'implementing', ms: buildMs },
        { phase: 'review', ms: reviewMs },
      ],
      planMs + buildMs + reviewMs,
    );
    const stages = runRows(summary).filter((row) => row.label === 'Plan' || row.label === 'Build');
    expect(stages.map((row) => [row.label, row.segments.flatMap(factSpans).at(-1)?.text])).toEqual([
      ['Plan', times.get('planning')],
      ['Build', times.get('implementing')],
    ]);
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
