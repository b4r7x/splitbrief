import { readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { formatDuration } from '../../../src/utils/format/time.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const VIEWPORT = { cols: 120, rows: 60 };
const RUN = { timeout: 120_000 };
const PAINT = { timeout: 15_000 };
const CTRL_A = '\u0001';
const CTRL_O = '\u000f';
/** The header of the group: six green checks, one of them reused, and the time of the five that ran. */
const HEADER = /● Checks {2}6 passed · 1 reused · \d+\.\ds$/mu;

/** The final review runs the five plan checks and then the brief's check, each its own command. */
const PLAN_CHECKS = [
  { id: 'K1', kind: 'cmd', value: `test -e ${GREET_FILE}` },
  { id: 'K2', kind: 'cmd', value: `test -e ${MARKER_FILE}` },
  { id: 'K3', kind: 'cmd', value: `test -f ${MARKER_FILE}` },
  { id: 'K4', kind: 'cmd', value: 'test -e .gitignore' },
  { id: 'K5', kind: 'cmd', value: 'test -f .gitignore' },
] as const;
const BRIEF_CHECK = { id: 'T001-K1', kind: 'cmd', value: `test -f ${GREET_FILE}` } as const;
/** Each check's id and command, in the order the final review runs them. */
const CHECKS = [...PLAN_CHECKS, BRIEF_CHECK].map(({ id, value }) => [id, value] as const);
const brief = makeTaskSpec({
  id: 'T001',
  title: 'Add a greeting helper',
  intent: 'Add a standalone greeting helper plus the run marker constant beside it.',
  criteria: ['C1'],
  suggestedFiles: [GREET_FILE, MARKER_FILE],
  checks: [BRIEF_CHECK],
});
const plan = makePlanProposal({
  summary: 'Add a greeting helper with the run marker beside it.',
  decisions: [],
  criteria: [
    {
      id: 'C1',
      text: 'greet returns a greeting',
      checkIds: CHECKS.map(([id]) => id),
    },
  ],
  checks: [...PLAN_CHECKS],
  tasks: [brief],
});
const REVIEW_REPLY = JSON.stringify(
  passingVerdict({ kind: 'final', taskIds: [brief.id], criterionIds: ['C1'] }),
);

function waitForRelease(path: string): string {
  return `await new Promise((resolve) => {
  const release = ${JSON.stringify(path)};
  const ready = () => {
    unwatchFile(release);
    resolve();
  };
  watchFile(release, { interval: 50 }, (stat) => {
    if (stat.nlink > 0) ready();
  });
  if (existsSync(release)) ready();
});`;
}

function plannerScript(release: string): string {
  return `import { existsSync, unwatchFile, watchFile } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
if (prompt.includes('# Final Implementation Review')) {
  ${waitForRelease(release)}
  process.stdout.write(JSON.stringify({ type: 'result', result: ${JSON.stringify(REVIEW_REPLY)} }) + '\\n');
} else {
  ${activity('plan')}
  emit({ type: 'result', result: ${JSON.stringify(JSON.stringify({ result: plan }))} });
}
`;
}

function activity(stage: string): string {
  return `const emit = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
for (let index = 0; index < 4; index += 1) {
  const id = 'read-' + index;
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id, name: 'Read', input: { file_path: '${stage}-fixture-' + index + '.ts' } },
  ] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } });
}`;
}

/** The brief writes both declared files at once and finishes. */
function implementerScript(release: string): string {
  return `import { existsSync, mkdirSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
${activity('build')}
${waitForRelease(release)}
emit({ type: 'result', result: 'Implemented the greeting.' });
`;
}

const foldStages = ['live activity', 'review-check group'] as const;
const scenarioName = 'moves the draft caret independently of the last fold: %s';

it.for(foldStages)(scenarioName, async (stage) => {
  const target = createStopContinueFixture(() => '');
  const trustHome = useTrustHome('review-checks-fold');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  const releaseBuild = join(target.tmpDir, 'release-build');
  const releaseReview = join(target.tmpDir, 'release-review');
  writeFileSync(plannerPath, plannerScript(releaseReview));
  writeFileSync(implementerPath, implementerScript(releaseBuild));
  if (stage === 'review-check group') writeFileSync(releaseBuild, '');
  writeFileSync(offlinePath, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent fixture runners');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath], outputFormat: 'stream-json' },
    implementer: {
      ...config.implementer,
      args: [implementerPath],
      outputFormat: 'stream-json',
    },
    workflow: { ...config.workflow, approve: 'none' },
    validation: { ...config.validation, endChecks: false },
  });
  let header: string | undefined;
  try {
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          offlinePath,
          'dist/cli.js',
          'start',
          'greet',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const display = ptyScreen(child, VIEWPORT);
        const { screen } = display;
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        try {
          const review = stage === 'review-check group';
          const pendingLabel = review ? '+6 checks' : '+1 earlier';
          const hiddenLine = review ? 'Plan check K1 ·' : 'build-fixture-0.ts';
          await display.until(
            () =>
              expect(screen()).toContain(review ? 'End-of-run checks · off' : 'build-fixture-3.ts'),
            RUN,
          );
          const earlierRow = () => {
            const lines = screen().split('\n');
            const planActivity = lines.findIndex((line) => line.includes('PLAN activity'));
            expect(planActivity).toBeGreaterThanOrEqual(0);
            expect(lines[planActivity + 1]).toMatch(/\+1 earlier$/u);
            return planActivity + 2;
          };
          earlierRow();
          child.write('draft');
          await display.until(() => expect(screen()).toContain('› draft'), PAINT);
          child.write('\x1b[D\x1b[DX');
          await display.until(() => expect(screen()).toContain('› draX ft'), PAINT);
          child.write(CTRL_A);
          await display.until(() => expect(screen()).toContain('›  draXft'), PAINT);
          expect(screen()).not.toContain(hiddenLine);
          child.write('Y');
          await display.until(() => expect(screen()).toContain('› Y draXft'), PAINT);
          expect(screen()).not.toContain(hiddenLine);
          earlierRow();
          expect(screen()).toContain(`${pendingLabel} · ctrl+o`);
          expect(screen().match(/ctrl\+o/gu)).toHaveLength(1);

          child.write(CTRL_O);
          await display.until(() => {
            expect(screen()).toContain('├ collapse · ctrl+o');
            expect(screen()).toContain(hiddenLine);
            expect(screen()).toContain('› Y draXft');
          }, PAINT);
          earlierRow();
          child.write('Z');
          await display.until(() => expect(screen()).toContain('› YZ draXft'), PAINT);
          if (review) {
            await display.until(() => {
              const lines = screen().split('\n');
              const counts = CHECKS.map(
                ([id, command]) =>
                  lines.filter((line) => line.includes(`Plan check ${id} · ${command} · passed · `))
                    .length,
              );
              expect(counts).toEqual(CHECKS.map(() => 1));
            }, PAINT);
          }

          child.write(CTRL_O);
          await display.until(() => {
            expect(screen()).toContain(`${pendingLabel} · ctrl+o`);
            expect(screen()).not.toContain(hiddenLine);
            expect(screen()).toContain('› YZ draXft');
          }, PAINT);

          const y = earlierRow();
          child.write(`\x1b[<0;8;${y}M\x1b[<0;8;${y}m`);
          await display.until(() => {
            expect(screen()).toContain('plan-fixture-0.ts');
            expect(screen()).toContain(`${pendingLabel} · ctrl+o`);
            expect(screen()).toContain('› YZ draXft');
          }, PAINT);

          child.write('\x05');
          await display.until(() => expect(screen()).toContain('› YZdraXft'), PAINT);
          child.write('\x17');
          await display.until(
            () => expect(screen()).toContain(`│ ›  Message ${review ? 'REVIEW' : 'BUILD'}`),
            PAINT,
          );
          child.write('/activity');
          await display.until(() => expect(screen()).toContain('› /activity'), PAINT);
          child.write(PTY_SUBMIT_INPUT);
          await display.until(() => {
            expect(screen()).toContain(hiddenLine);
            expect(screen()).toContain('├ collapse · ctrl+o');
            expect(screen()).toContain('plan-fixture-0.ts');
          }, PAINT);

          if (review) {
            child.write(CTRL_O);
            await display.until(() => expect(screen()).toContain('└ +6 checks · ctrl+o'), PAINT);
          }
          if (!review) writeFileSync(releaseBuild, '');
          writeFileSync(releaseReview, '');
          await display.until(() => expect(screen()).toContain('● Final review passed'), RUN);
          const finalFrame = await display.until(() => {
            const shown = screen();
            expect(shown).toContain('▌ Apply');
            return shown;
          }, PAINT);
          expect(finalFrame).toMatch(HEADER);
          header = HEADER.exec(finalFrame)?.[0];
          if (review) {
            expect(finalFrame).toContain('└ +6 checks · ctrl+o');
            expect(finalFrame).not.toContain(hiddenLine);

            child.write(CTRL_O);
            await display.until(() => {
              expect(screen()).toContain('├ collapse · ctrl+o');
              expect(screen()).toContain(hiddenLine);
              expect(screen()).toContain('▌ Apply');
            }, PAINT);

            child.write(CTRL_O);
            await display.until(() => {
              expect(screen()).toContain('└ +6 checks · ctrl+o');
              expect(screen()).not.toContain(hiddenLine);
              expect(screen()).toContain('▌ Apply');
            }, PAINT);
          }
          child.write('\x11');
          await expect.poll(() => outcome, { timeout: 10_000 }).toBeDefined();
          expect(outcome?.exitCode, screen()).toBe(0);
        } catch (cause) {
          throw new Error(`Review checks fold E2E failed\n${screen()}`, { cause });
        } finally {
          if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(target.projectDir);
          exitListener.dispose();
          display.dispose();
        }
      },
    );
    const sessionId = readdirSync(sessionsRoot(target.projectDir))[0];
    if (sessionId === undefined) throw new Error('CLI started without a run');
    const { events } = await readRunEvents({ projectDir: target.projectDir, sessionId });
    const checks = events.flatMap((event) =>
      event.type === 'full_suite' && event.status === 'done' ? [event] : [],
    );
    // The header counts the checks of the review, and sums the times of the five that ran their command.
    expect(checks.map((check) => check.id)).toEqual(CHECKS.map(([id]) => id));
    const ran = checks.flatMap((check) =>
      check.reusedAt === undefined && check.duration !== undefined ? [check.duration] : [],
    );
    expect(ran).toHaveLength(5);
    expect(header).toBe(
      `● Checks  6 passed · 1 reused · ${formatDuration(ran.reduce((sum, time) => sum + time, 0))}`,
    );
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});
