import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { App } from '../../../src/app/root.js';
import { loadConfig, writeConfig } from '../../../src/core/config/load/io.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { toEngineEventEntry } from '../../../src/core/sessions/log/writer.js';
import { groupEventsIntoSections } from '../../../src/core/sections/group.js';
import { seatLineText } from '../../../src/core/crew/seat-line/collapse.js';
import { readHeaderSeatLines } from '../../../src/features/workflow/hooks/use-header-seat-lines.js';
import { InputFooter } from '../../../src/features/workflow/components/input-footer.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { rowText } from '../../../src/features/workflow/conversation-rows/row-format/rows.js';
import { MAX_EVENTS } from '../../../src/stores/workflow/events/merge.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { configStore } from '../../../src/stores/project/config.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { buildConversationRows } from '#testing/helpers/event-rows.js';
import {
  makeRunnerCallActivity,
  makeRunnerCallCompleted,
  makeRunnerCallStarted,
} from '#testing/helpers/events/runner-call.js';
import { openHaltedRun, settleOpenedRuns } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  escapingImplementerScript,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const VIEWPORT = { cols: 160, rows: 45 };
const MODEL = 'claude-fable-5-1';
const MODEL_LABEL = 'Fable 5.1';

function wideTerminal(): void {
  terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
}

function readCrew(screen: ReturnType<typeof renderFeature>) {
  const lines = stripAnsiStyles(screen.lastFrame()).split('\n');
  return {
    header: lines[0],
    snapshot: seatLineText(readHeaderSeatLines().model),
    sidebar: lines
      .map((line) => line.trimStart())
      .filter((line) => /^[│|] (?:PLAN|BUILD|REVIEW) {2,}/u.test(line))
      .map((line) => line.slice(0, line.indexOf(line.charAt(0), 1) + 1))
      .join('\n'),
  };
}

it.each(['none', 'worktree'] as const)(
  'reads the same observed model across header, sidebar and reopen (%s)',
  async (isolation) => {
    const target = createStopContinueFixture(escapingImplementerScript, { isolation });
    const restorePath = activateSafeCliShimPath(target.tmpDir);
    try {
      const planner = join(target.tmpDir, 'planner.mjs');
      writeFileSync(
        planner,
        `for await (const chunk of process.stdin) void chunk;
const session_id = 'resolved-plan-session';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id, model: ${JSON.stringify(MODEL)} }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id, result: ${JSON.stringify(JSON.stringify(PLAN_ANSWER))} }));
`,
      );
      const config = loadConfig(target.projectDir).config;
      if (config.planner.kind !== 'shell') throw new Error('Expected the shell planner fixture');
      writeConfig(target.projectDir, {
        ...config,
        planner: { ...config.planner, args: [planner], model: 'auto', outputFormat: 'stream-json' },
        reviewer: 'none',
      });

      const halted = await cli(target, ['start', 'smoke']);
      expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
      const local = await openHaltedRun(target, {
        heading: 'Needs you',
        cliOutput: halted,
        viewport: VIEWPORT,
      });
      let current: ReturnType<typeof readCrew>;
      try {
        current = await vi.waitFor(() => {
          const crew = readCrew(local.screen);
          expect(crew.sidebar).toContain(MODEL_LABEL);
          return crew;
        });
        const older = makeRunnerCallStarted({
          callId: 'older-plan',
          role: 'planner',
          runnerName: config.planner.command,
          backendKind: 'shell',
          model: 'auto',
          phase: 'planning',
          ts: 1,
        });
        const newer = { ...older, callId: 'newer-plan', ts: 3 };
        addEvent(older);
        addEvent({
          ...older,
          type: 'runner_call_session_id',
          ts: 2,
          nativeSessionId: 'older',
          resolvedModel: MODEL,
        });
        addEvent(newer);
        addEvent({
          ...newer,
          type: 'runner_call_session_id',
          ts: 4,
          nativeSessionId: 'newer',
          resolvedModel: 'claude-sonnet-4-6',
        });
        const currentHeader = () => stripAnsiStyles(local.screen.lastFrame()).split('\n')[0];
        await vi.waitFor(() => expect(currentHeader()).toContain('PLAN Sonnet 4.6'));
        addEvent(
          makeRunnerCallCompleted({ ...newer, type: 'runner_call_completed', ts: 5, endedAt: 5 }),
        );
        await vi.waitFor(() => {
          const { header, snapshot, sidebar } = readCrew(local.screen);
          expect(header).toContain(`PLAN ${MODEL_LABEL}`);
          expect(snapshot).toContain(`PLAN ${MODEL_LABEL}`);
          expect(sidebar).toContain(MODEL_LABEL);
          expect(sidebar).not.toContain('Sonnet 4.6');
        });
      } finally {
        local.screen.unmount();
        await settleOpenedRuns();
      }

      resetAllStores();
      const compaction = makeRunnerCallStarted({
        callId: 'compaction-replay',
        role: 'compaction',
        runnerName: 'claude',
        model: 'auto',
        phase: 'implementing',
        ts: Date.now(),
      });
      const compactionActivity = (index: number) =>
        makeRunnerCallActivity({
          ...compaction,
          type: 'runner_call_activity',
          sequence: index + 2,
          activityId: `compaction:${index}`,
          kind: 'read',
          label: 'reading the transcript',
        });
      const diagnostic = {
        type: 'debug',
        ts: compaction.ts,
        phase: compaction.phase,
        message: 'reading the transcript',
      };
      const compactionLog = [
        compaction,
        {
          ...compaction,
          type: 'runner_call_session_id',
          nativeSessionId: 'compaction-session',
          resolvedModel: 'claude-sonnet-4-6',
        },
        compactionActivity(0),
        ...Array<typeof diagnostic>(MAX_EVENTS + 1).fill(diagnostic),
        compactionActivity(1),
      ];
      appendFileSync(
        join(sessionDir(local.ref.projectDir, local.ref.sessionId), SESSION_LOG_FILE),
        `${compactionLog.map((event) => JSON.stringify(toEngineEventEntry(event))).join('\n')}\n`,
      );
      const record = readRunRecord(local.ref, false);
      configStore.load(record.ref.projectDir);
      wideTerminal();
      await hydrateRun(record);
      routerStore.init({ screen: 'workflow', run: record, execution: { kind: 'at-rest' } });
      const reopened = renderFeature(createElement(App, {}), VIEWPORT);
      try {
        const replay = await vi.waitFor(() => {
          const crew = readCrew(reopened);
          expect(crew.sidebar).toContain(MODEL_LABEL);
          return crew;
        });
        const { rows } = buildConversationRows({
          sections: groupEventsIntoSections(eventsStore.get().events),
          expandedDiffs: new Set(),
          expandedActivityBatches: new Set(),
          cols: VIEWPORT.cols,
          viewportHeight: VIEWPORT.rows,
          streaming: { taskId: null, lines: [], active: false },
        });
        const compactionRows = rows.filter((row) => row.kind === 'activity').map(rowText);
        expect(compactionRows).toContainEqual(
          expect.stringContaining('[Claude Code CLI · Sonnet 4.6]'),
        );
        for (const { header, snapshot, sidebar } of [current, replay]) {
          expect(header).toContain(`PLAN ${MODEL_LABEL}`);
          expect(snapshot).toContain(`PLAN ${MODEL_LABEL}`);
          expect(sidebar).toContain(MODEL_LABEL);
          expect([header, snapshot, sidebar].join('\n')).not.toContain(MODEL);
        }

        writeConfig(record.ref.projectDir, {
          ...config,
          planner: { kind: 'cli', tool: 'claude-code', model: 'opus' },
          reviewer: { kind: 'shell', command: 'node', model: 'sonnet' },
        });
        configStore.load(record.ref.projectDir);
        const frame = () => stripAnsiStyles(reopened.lastFrame());
        await vi.waitFor(() => expect(frame()).toContain('Custom Shell · Sonnet'));
        const header = frame().split('\n')[0];
        expect(header).toContain('PLAN Opus 5.5');
        expect(header).toContain('REVIEW Sonnet');
      } finally {
        reopened.unmount();
      }

      const review = makeRunnerCallStarted({
        callId: 'older-review',
        role: 'review',
        phase: 'final-review',
        backendKind: 'shell',
        runnerName: 'node',
        model: 'sonnet',
        ts: 11,
      });
      const newerReview = { ...review, callId: 'newer-review', ts: 13 };
      loadEvents([
        { type: 'workflow_started', phase: review.phase, ts: 10, feature: 'smoke' },
        review,
        {
          ...review,
          type: 'runner_call_session_id',
          ts: 12,
          nativeSessionId: review.callId,
          resolvedModel: MODEL,
        },
        newerReview,
        {
          ...newerReview,
          type: 'runner_call_session_id',
          ts: 14,
          nativeSessionId: newerReview.callId,
          resolvedModel: 'claude-sonnet-4-6',
        },
        makeRunnerCallCompleted({
          ...newerReview,
          type: 'runner_call_completed',
          ts: 15,
          endedAt: 15,
        }),
      ]);
      const footer = renderFeature(createElement(InputFooter, {}), VIEWPORT);
      try {
        await vi.waitFor(() =>
          expect(stripAnsiStyles(footer.lastFrame())).toContain(
            `Review · Custom Shell · ${MODEL_LABEL} · reviewing changes`,
          ),
        );
      } finally {
        footer.unmount();
      }
    } finally {
      vi.unstubAllEnvs();
      restorePath();
      resetAllStores();
      cleanupTempDir(target.tmpDir);
    }
  },
);
