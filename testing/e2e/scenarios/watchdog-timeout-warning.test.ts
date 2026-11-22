import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { prepareStartOutcome } from '../../../src/cli/commands/start/prepare.js';
import { panelModel } from '../../../src/components/preparation-problem.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { flattenReadinessChecks } from '../../../src/core/readiness/status.js';
import { listSessions } from '../../../src/core/sessions/io.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const ID = 'runners.planner.timeout-disables-watchdog';
const SUMMARY =
  'PLAN Custom Shell · auto reaches its total time limit (30.0s) before its idle limit (5m 0s).';
const FIX = 'Raise or remove the timeout for PLAN Custom Shell · auto.';
const BLOCKER = {
  id: 'repo.in-progress-git-op',
  severity: 'blocker',
  summary: 'A git merge is in progress.',
  remediation:
    'Finish or abort the in-progress merge (e.g. `git merge --abort`) before starting a workflow.',
};

it('reads the same timeout explanation in doctor and preparation', async ({ signal }) => {
  const fixture = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});`,
    { isolation: 'none', builtCli: true },
  );
  const restorePath = activateSafeCliShimPath(fixture.tmpDir);
  onTestFinished(() => {
    restorePath();
    cleanupTempDir(fixture.tmpDir);
  });

  const { projectDir } = fixture;
  const { config } = loadConfig(projectDir);
  const planner = config.planner;
  if (planner.kind !== 'shell') throw new Error('Expected a shell PLAN fixture');
  const limits = { timeout: 30_000, idleKillMs: 300_000 };
  const equalLimits = { timeout: 300_000, idleKillMs: 300_000 };
  const roundedCollision = { timeout: 300_001, idleKillMs: 300_002 };
  writeConfig(projectDir, {
    ...config,
    planner: { ...planner, ...limits },
    implementer: { ...config.implementer, ...roundedCollision },
    reviewer: { ...planner, ...equalLimits },
  });
  const mergeHead = join(projectDir, '.git', 'MERGE_HEAD');
  writeFileSync(mergeHead, 'a'.repeat(40));

  const human = await cli(fixture, ['doctor']);
  expect(human.exitCode, human.stderr).toBe(1);
  expect.soft(human.stdout).toContain(`warning  ${SUMMARY}\n           Fix: ${FIX}`);
  expect(human.stdout).toContain(
    `blocker  ${BLOCKER.summary}\n           Fix: ${BLOCKER.remediation}`,
  );

  const jsonWarnings = [
    { id: ID, severity: 'warning', summary: SUMMARY, remediation: FIX, ...limits },
    {
      id: 'runners.implementer.timeout-disables-watchdog',
      severity: 'warning',
      ...roundedCollision,
    },
    {
      id: 'runners.reviewer.timeout-disables-watchdog',
      severity: 'warning',
      ...equalLimits,
    },
  ].map((warning) => expect.objectContaining(warning));
  const doctor = await cli(fixture, ['doctor', '--json']);
  expect(doctor.exitCode, doctor.stderr).toBe(1);
  const doctorRecord: unknown = JSON.parse(doctor.stdout);
  expect.soft(doctorRecord).toMatchObject({
    type: 'readiness_report',
    report: { checks: expect.arrayContaining(jsonWarnings) },
  });
  expect(doctorRecord).toMatchObject({
    report: { checks: expect.arrayContaining([expect.objectContaining(BLOCKER)]) },
  });

  const feature = 'Add a greeting helper';
  const preparation = await prepareStartOutcome({
    projectDir,
    feature,
    opts: { allowRepoRunners: true },
    transport: 'headless',
    emitReadiness: () => undefined,
    signal,
  });
  if (preparation.kind !== 'blocked')
    throw new Error(`Expected a blocker, got ${preparation.kind}`);
  const checks = flattenReadinessChecks(preparation.report.sections);
  expect(checks.find((check) => check.id === ID)?.metadata).toEqual(limits);
  const panel = panelModel(preparation);
  expect(panel).toMatchObject({
    cause: BLOCKER.summary,
    action: BLOCKER.remediation,
  });
  expect.soft(panel?.warnings).toContainEqual({
    id: ID,
    severity: 'warning',
    summary: SUMMARY,
    fix: FIX,
    metadata: limits,
  });
  unlinkSync(mergeHead);

  const start = await cli(fixture, ['start', feature], { json: true, timeoutMs: 60_000 });
  expect(start.exitCode, `${start.stdout}\n${start.stderr}`).toBe(0);
  const records = start.stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  expect.soft(records.find((record) => record.type === 'readiness_report')).toMatchObject({
    report: { checks: expect.arrayContaining(jsonWarnings) },
  });
  const [session] = listSessions(projectDir);
  if (session === undefined) throw new Error('The start did not save a session');
  const replay = await readRunEvents({ projectDir, sessionId: session.id });
  const liveEvents = records.flatMap((record) => (record.type === 'event' ? [record.data] : []));
  for (const events of [liveEvents, replay.events]) {
    const warnings = events.flatMap((event) =>
      event.type === 'warning' && event.message.includes(FIX) ? [event.message] : [],
    );
    expect.soft(warnings).toEqual([`${SUMMARY}\nFix: ${FIX}`]);
  }
});
