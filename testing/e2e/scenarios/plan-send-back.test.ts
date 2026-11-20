import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { ensureSessionDir } from '../../../src/core/sessions/spec-files.js';
import { groupEventsIntoSections } from '../../../src/core/sections/group.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { createJsonlSink } from '../../../src/engine/events/sinks/jsonl.js';
import { createApiPlanner } from '../../../src/engine/planners/api.js';
import { runPlanningPhase } from '../../../src/engine/orchestrator/planning/run.js';
import { rowText } from '../../../src/features/workflow/conversation-rows/row-format/rows.js';
import { InputFooter } from '../../../src/features/workflow/components/input-footer.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { configStore } from '../../../src/stores/project/config.js';
import { createCassetteReplayer, loadCassette } from '#testing/helpers/cassette/replayer.js';
import { buildConversationRows } from '#testing/helpers/event-rows.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { renderFeature } from '#testing/helpers/ink.js';
import {
  makeBusRecorder,
  makeCallbacks,
  TEST_METADATA,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { makeE2eScenarioConfig } from '../helpers/config.js';

it('shows a repaired plan passing its checks after one send-back, including after replay', async () => {
  const config = makeE2eScenarioConfig({
    workflow: { approve: 'none' },
  });
  const replayer = createCassetteReplayer(
    loadCassette(join(import.meta.dirname, '../cassettes/plan-send-back.json')),
  );
  resetAllStores();
  replayer.install();
  try {
    await withTempDir('e2e-plan-send-back', async (projectDir) => {
      const sessionId = 'plan-send-back';
      const ref = { projectDir, sessionId };
      configStore.__testReset({ config, projectDir });
      ensureSessionDir(projectDir, sessionId);
      writeFileSync(join(projectDir, 'README'), '# SPLITBRIEF\n\nA small fixture project.\n');
      const { bus, events: liveEvents } = makeBusRecorder();
      bus.subscribe(createJsonlSink(ref));
      const dispatched = Promise.withResolvers<void>();
      const streaming = Promise.withResolvers<void>();
      const firstChunk = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      let repairing = false;
      bus.subscribe((event) => {
        addEvent(event);
        if (event.type === 'planner_status' && event.turn === 'repair') repairing = true;
        if (!repairing || event.type !== 'runner_call_runtime_status') return;
        if (event.runtimeStatus.phase === 'waiting-first-response') dispatched.resolve();
        if (event.runtimeStatus.phase === 'streaming') streaming.resolve();
      });
      const replayFetch = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const response = await replayFetch(...args);
        if (!repairing) return response;
        const body = await response.text();
        const firstEventEnd = body.indexOf('\n\n') + 2;
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(controller) {
              await firstChunk.promise;
              controller.enqueue(encoder.encode(body.slice(0, firstEventEnd)));
              await finish.promise;
              controller.enqueue(encoder.encode(body.slice(firstEventEnd)));
              controller.close();
            },
          }),
          { status: response.status, headers: response.headers },
        );
      };
      const feature = 'fix typo in README';
      const run = runPlanningPhase({
        wctx: {
          ...ref,
          config,
          bus,
          callbacks: makeCallbacks().callbacks,
          metadata: TEST_METADATA,
          sinks: TEST_SINKS,
        },
        state: createInitialState(feature),
        feature,
        planner: createApiPlanner(config),
      });
      const footer = () => {
        const ui = renderFeature(createElement(InputFooter, { width: 100 }));
        const frame = ui.lastFrame();
        ui.unmount();
        return frame;
      };
      try {
        await Promise.race([dispatched.promise, run]);
        expect(footer()).toContain('Repairing the plan…');
        firstChunk.resolve();
        await Promise.race([streaming.promise, run]);
        expect(footer()).toContain('Repairing the plan…');
      } finally {
        firstChunk.resolve();
        finish.resolve();
        await run;
      }
      const result = await run;
      replayer.assertReplayComplete();
      expect(
        result.disposition,
        JSON.stringify(
          liveEvents.filter((event) => event.type === 'error' || event.type === 'warning'),
        ),
      ).toBe('ready-for-tasks');
      expect(result.state.tasks[0]?.checks).toHaveLength(1);
      expect(
        liveEvents.filter(
          (event) => event.type === 'runner_call_started' && event.phase === 'planning',
        ),
      ).toHaveLength(2);
      expect(liveEvents.filter((event) => event.type === 'warning')).toEqual([]);

      const { events } = await readRunEvents(ref);
      for (const transcriptEvents of [liveEvents, events]) {
        expect(transcriptEvents.filter((event) => event.type === 'info')).toEqual([
          expect.objectContaining({ message: 'The revised plan passes its checks.' }),
        ]);
        const { rows } = buildConversationRows({
          sections: groupEventsIntoSections(transcriptEvents),
          expandedDiffs: new Set(),
          expandedActivityBatches: new Set(),
          cols: 120,
          viewportHeight: 100,
          streaming: { taskId: null, lines: [], active: false },
        });
        const text = rows.map(rowText).join('\n');
        const pass = 'The revised plan passes its checks.';
        expect(text.split(pass)).toHaveLength(2);
        expect(text).toContain(`SPLITBRIEF  ${pass}`);
        expect(text).not.toContain('It goes back to the planner once to fix');
      }
    });
  } finally {
    replayer.uninstall();
    resetAllStores();
  }
});
