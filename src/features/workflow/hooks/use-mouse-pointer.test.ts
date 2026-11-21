import { renderToString } from 'ink';
import { FIRST_RAIL_BRIEF, unevenRailHistory } from '#testing/helpers/events/rail-stage-click.js';
import { configStore } from '../../../stores/project/config.js';
import type { RailStage } from '../../../core/phases/rail.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import {
  _resetHoverThrottle,
  handleWorkflowMouseMove,
  handleWorkflowMousePress,
} from './use-mouse-pointer.js';
import type { MouseEvent } from '../../../lib/terminal/filtered-stdin/types.js';
import { diffEventKey } from '../../../core/sections/events.js';
import { routeRunRef, routerStore } from '../../../stores/navigation/router.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { hoverStore } from '../../../stores/ui/hover.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { resetWorkflow } from '../../../stores/workflow/actions/reset.js';
import { inputHeightStore } from '../../../stores/ui/input-height.js';
import { _resetMouseZones, registerMouseZone } from '../../../lib/terminal/mouse-zones.js';
import { readConversationScrollSnapshot, readRailSnapshot } from '../layout/snapshot.js';
import { REVIEW_MIN_ROWS } from '../layout/rect.js';
import { computeConversationRowScroll } from '../conversation-rows/scroll.js';
import { activityBatchKey } from '../conversation-rows/activity/batch-key.js';
import { rowText, segmentedRow } from '../conversation-rows/row-format/rows.js';
import { publishTranscriptTail, readTranscriptTail } from '../conversation-rows/transcript-tail.js';
import type { ConversationRowBlock } from '../conversation-rows/types.js';
import { getSections } from '../../../stores/workflow/actions/sections.js';
import { streamingOutputStore } from '../../../stores/workflow/streaming-output.js';
import type { EngineEventOf } from '../../../engine/events/types.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { pointerEvent } from '#testing/helpers/mouse-zones.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { makePlannerText } from '#testing/helpers/events/planner.js';

const WORKFLOW_ROUTE = {
  screen: 'workflow',
  run: makeRunRecord(),
  execution: {
    kind: 'local',
    prepared: makePreparedExecution({
      projectDir: '/tmp/mouse-pointer-test',
      sessionId: 'mouse-pointer-session',
      feature: 'feat',
      config: makeConfig(),
      gates: () => [],
    }),
  },
} as const;

function seedTallTranscript(): void {
  eventsStore.__testReset({
    events: [
      makePlannerText({ text: Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') }),
    ],
  });
}

function activityEvent(
  activityId: string,
  label: string,
  sequence: number,
): EngineEventOf<'runner_call_activity'> {
  return {
    type: 'runner_call_activity',
    ts: 0,
    phase: 'researching',
    callId: 'call-1',
    role: 'planner',
    backendKind: 'cli',
    runnerName: 'codex',
    sequence,
    activityId,
    stage: 'updated',
    kind: 'read',
    label,
    redacted: false,
  };
}

function seedActivityBatch(): string {
  eventsStore.__testReset({
    events: [
      activityEvent('a', 'reading a.ts', 1),
      activityEvent('b', 'reading b.ts', 2),
      activityEvent('c', 'reading c.ts', 3),
      activityEvent('d', 'reading d.ts', 4),
    ],
  });
  return activityBatchKey(0, 'call-1');
}

function seedDiff(): void {
  eventsStore.__testReset({
    events: [makeImplementerGenerate({ status: 'done', diff: '+ changed' })],
  });
}

function seedLiveDisclosureTranscript(): void {
  eventsStore.__testReset({
    events: [
      makePlannerText({ text: Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n') }),
      activityEvent('a', 'reading a.ts', 1),
      activityEvent('b', 'reading b.ts', 2),
      activityEvent('c', 'reading c.ts', 3),
      activityEvent('d', 'reading d.ts', 4),
      makePlannerText({ text: 'wrapping up' }),
    ],
  });
}

function transcriptViewportRows() {
  const snapshot = readConversationScrollSnapshot();
  const scroll = conversationScrollStore.get();
  return computeConversationRowScroll({
    runRef: routeRunRef(routerStore.get()),
    sections: getSections(),
    expandedDiffs: scroll.expandedDiffs,
    expandedActivityBatches: scroll.expandedActivityBatches,
    cols: snapshot.conversationWidth,
    viewportHeight: snapshot.transcriptViewportHeight,
    rawScrollOffset: scroll.scrollOffset,
    renderableCountAtScroll: scroll.renderableCountAtScroll,
    heightAtScroll: scroll.heightAtScroll,
    streaming: streamingOutputStore.get(),
  }).rows;
}

function transcriptRows() {
  const snapshot = readConversationScrollSnapshot();
  const scroll = conversationScrollStore.get();
  return computeConversationRowScroll({
    runRef: routeRunRef(routerStore.get()),
    sections: getSections(),
    expandedDiffs: scroll.expandedDiffs,
    expandedActivityBatches: scroll.expandedActivityBatches,
    cols: snapshot.conversationWidth,
    viewportHeight: snapshot.contentRect.height,
    rawScrollOffset: scroll.scrollOffset,
    renderableCountAtScroll: scroll.renderableCountAtScroll,
    heightAtScroll: scroll.heightAtScroll,
    streaming: streamingOutputStore.get(),
  }).rows;
}

const TAIL_KEY = 'closed-block:mouse-pointer-session';

type FoldedRowCounts = Readonly<{ collapsed: number; expanded: number }>;

function foldedTailBlock(counts: FoldedRowCounts): ConversationRowBlock {
  const expanded = conversationScrollStore.get().expandedActivityBatches.has(TAIL_KEY);
  const count = expanded ? counts.expanded : counts.collapsed;
  const rows = Array.from({ length: count }, (_, index) => {
    if (index === 0)
      return segmentedRow(
        `${TAIL_KEY}:outcome`,
        [{ text: 'Complete', tone: 'success' }],
        'activity',
      );
    if (index === 1)
      return segmentedRow(
        `${TAIL_KEY}-hidden`,
        [{ text: expanded ? 'collapse' : 'more', tone: 'textDim' }],
        'activity-more',
      );
    return segmentedRow(
      `${TAIL_KEY}:${index}`,
      [{ text: `row ${index}`, tone: 'textDim' }],
      index === count - 1 ? 'activity-child-last' : 'activity-child',
    );
  });
  return {
    key: TAIL_KEY,
    rowCount: count,
    renderableUnits: 0,
    foldRowKey: `${TAIL_KEY}-hidden`,
    toggledRowCount: expanded ? counts.collapsed : counts.expanded,
    createRows: (windowStart, windowEnd) => rows.slice(windowStart, windowEnd),
  };
}

/** What the screen does after every toggle: it builds the block again and publishes it. */
function publishFoldedTail(counts: FoldedRowCounts): void {
  publishTranscriptTail([foldedTailBlock(counts)]);
}

function windowRowsWithTail() {
  const snapshot = readConversationScrollSnapshot();
  const scroll = conversationScrollStore.get();
  return computeConversationRowScroll({
    sections: getSections(),
    expandedDiffs: scroll.expandedDiffs,
    expandedActivityBatches: scroll.expandedActivityBatches,
    cols: snapshot.conversationWidth,
    viewportHeight: snapshot.transcriptViewportHeight,
    rawScrollOffset: scroll.scrollOffset,
    renderableCountAtScroll: scroll.renderableCountAtScroll,
    heightAtScroll: scroll.heightAtScroll,
    streaming: streamingOutputStore.get(),
    tail: readTranscriptTail(),
  }).rows;
}

function pressRow(key: string): void {
  const snapshot = readConversationScrollSnapshot();
  const windowIndex = windowRowsWithTail().findIndex((row) => row.key === key);
  expect(windowIndex).toBeGreaterThanOrEqual(0);
  dispatchWorkflowPointer(
    pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
  );
}

function dispatchWorkflowPointer(event: MouseEvent): void {
  if (event.type === 'move') {
    handleWorkflowMouseMove(event);
    return;
  }
  if (event.type === 'press') handleWorkflowMousePress(event)?.();
}

function firstVisibleTranscriptRow(): string {
  const row = windowRowsWithTail()[0];
  if (row === undefined) throw new Error('Expected a visible transcript row');
  const node = typeof row.node === 'function' ? row.node() : row.node;
  return node === undefined ? rowText(row) : renderToString(node);
}

function railPress(stage: RailStage): MouseEvent {
  const zone = readRailSnapshot().zones.find((zone) => zone.stage === stage);
  if (!zone) throw new Error(`Expected a rail zone for ${stage}`);
  return pointerEvent('press', zone.left, zone.top);
}

function openPlanCard(rows: number): void {
  routerStore.init(WORKFLOW_ROUTE);
  terminalSizeStore.__testReset({ cols: 120, rows });
  runViewStore.__testReset({ phase: 'reviewing-plan' });
  lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
  eventsStore.__testReset({ events: unevenRailHistory('build').slice(0, 2) });
  controlsStore.setInputMode('review');
  reviewStore.setReviewFile('plan.md', 12);
}

describe('workflow pointer handling', () => {
  beforeEach(() => {
    routerStore.reset();
    overlayStore.reset();
    controlsStore.reset();
    reviewStore.reset();
    hoverStore.clear();
    completionStore.reset();
    terminalSizeStore.__testReset({ rows: 30, cols: 80 });
    conversationScrollStore.reset();
    resetWorkflow();
    inputHeightStore.reset();
    lifecycleStore.__testReset();
    _resetMouseZones();
    _resetHoverThrottle();
    publishTranscriptTail([]);
  });

  it('ignores a click outside any zone or row', () => {
    routerStore.init(WORKFLOW_ROUTE);
    controlsStore.setInputMode('review');
    reviewStore.setReviewFile('plan.md', 12);
    dispatchWorkflowPointer(pointerEvent('press', 1, 1));

    expect(reviewStore.get().scrollOffset).toBe(0);
  });

  it('ignores wheel events (the scroll handler owns them)', () => {
    routerStore.init(WORKFLOW_ROUTE);
    controlsStore.setInputMode('review');
    reviewStore.setReviewFile('plan.md', 12);
    dispatchWorkflowPointer(pointerEvent('wheel-up', 5, 10));
    dispatchWorkflowPointer(pointerEvent('wheel-down', 5, 10));

    expect(reviewStore.get().scrollOffset).toBe(0);
  });

  it('runs the click action of a registered footer zone', () => {
    routerStore.init(WORKFLOW_ROUTE);
    registerMouseZone({
      id: 'footer',
      left: 60,
      right: 70,
      top: 28,
      bottom: 28,
      z: 10,
      owner: {},
      onClick: () => overlayStore.open('help'),
    });
    dispatchWorkflowPointer(pointerEvent('press', 65, 28));

    expect(overlayStore.get().active).toBe('help');
  });

  it('blocks hover, transcript actions, and row zones behind an open completion menu', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedDiff();
    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => rowText(row).includes('ctrl+d'));
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    const x = snapshot.contentRect.left;
    const y = snapshot.contentRect.top + windowIndex;
    const onClick = vi.fn();
    registerMouseZone({
      id: 'covered',
      left: x,
      right: x,
      top: y,
      bottom: y,
      z: 5,
      owner: {},
      onClick,
    });
    hoverStore.set(windowIndex);
    completionStore.setOpen(true);

    dispatchWorkflowPointer(pointerEvent('move', x, y));
    dispatchWorkflowPointer(pointerEvent('press', x, y));

    expect(hoverStore.get()).toBeNull();
    expect(conversationScrollStore.get().expandedDiffs.size).toBe(0);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('ignores a release event so X10 button-3 releases do not click a zone', () => {
    routerStore.init(WORKFLOW_ROUTE);
    const onClick = vi.fn();
    registerMouseZone({ id: 'z', left: 1, right: 80, top: 5, bottom: 5, z: 5, owner: {}, onClick });
    dispatchWorkflowPointer(pointerEvent('release', 10, 5));

    expect(onClick).not.toHaveBeenCalled();
  });

  it.each([
    { stage: 'plan', firstRow: 'Validate the greeting' },
    { stage: 'build', firstRow: FIRST_RAIL_BRIEF },
    { stage: 'review', firstRow: 'Final review' },
  ] as const)(
    'clicking $stage shows its first rendered section in full rail',
    ({ stage, firstRow }) => {
      routerStore.init(WORKFLOW_ROUTE);
      terminalSizeStore.__testReset({ cols: 120, rows: 24 });
      runViewStore.__testReset({ phase: 'final-review' });
      lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
      eventsStore.__testReset({ events: unevenRailHistory('review') });

      handleWorkflowMousePress(railPress(stage))?.();

      const rows = windowRowsWithTail();
      if (stage === 'plan') {
        expect(conversationScrollStore.get().scrollOffset).toBe(
          readConversationScrollSnapshot().maxOffset,
        );
      }
      expect(firstVisibleTranscriptRow()).toContain(firstRow);
      if (stage === 'review') expect(rows.map(rowText).join(' ')).toContain('First review found');
      expect(hoverStore.get()).toBeNull();
    },
  );

  it('clicking build shows its first rendered section in single-stage rail', () => {
    routerStore.init(WORKFLOW_ROUTE);
    terminalSizeStore.__testReset({ cols: 20, rows: 24 });
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    eventsStore.__testReset({ events: unevenRailHistory('build') });

    expect(readRailSnapshot().zones).toHaveLength(1);
    handleWorkflowMousePress(railPress('build'))?.();

    expect(windowRowsWithTail()[0]?.kind).toBe('task-header');
    expect(conversationScrollStore.get().scrollOffset).toBeGreaterThan(0);
  });

  it.each([
    { stage: 'build', firstRow: FIRST_RAIL_BRIEF },
    { stage: 'review', firstRow: 'no seat reviewed' },
    { stage: 'apply', firstRow: 'Stopped' },
  ] as const)(
    'clicking $stage shows its first rendered section in short rail',
    ({ stage, firstRow }) => {
      configStore.__testReset({
        projectDir: '/tmp/p',
        config: makeConfig({
          implementer: { kind: 'cli', tool: 'antigravity', model: 'gemini-3.8-flash-high' },
        }),
      });
      try {
        terminalSizeStore.__testReset({ cols: 80, rows: 18 });
        routerStore.init({
          screen: 'workflow',
          run: makeRunRecord({
            status: {
              kind: 'open',
              stop: { kind: 'stopped', on: { kind: 'interrupted' } },
              resumeAt: { kind: 'apply' },
            },
            hydration: {
              kind: 'loaded',
              state: makeWorkflowState({ phase: 'complete', reviewStatus: 'none' }),
            },
          }),
          execution: { kind: 'at-rest' },
        });
        runViewStore.__testReset({ phase: 'complete' });
        const events = unevenRailHistory('review-none');
        events.push(
          { type: 'apply_started', ts: 1_700_000_001_000 },
          {
            type: 'turn_interrupted',
            ts: 1_700_000_001_001,
            phase: 'complete',
            step: { kind: 'apply' },
            at: 'mid-step',
          },
          ...Array.from({ length: 15 }, (_, index) => ({
            type: 'user_message' as const,
            phase: 'complete' as const,
            ts: 1_700_000_001_002 + index,
            text: `Apply note ${index + 1}`,
          })),
        );
        eventsStore.__testReset({ events });

        const press = railPress(stage);
        const zone = readRailSnapshot().zones.find((zone) => zone.stage === stage);
        expect(zone && zone.right - zone.left + 1).toBe(5);
        handleWorkflowMousePress(press)?.();

        expect(firstVisibleTranscriptRow()).toContain(firstRow);
      } finally {
        configStore.reset();
      }
    },
  );

  it.each(['build', 'review'] as const)(
    'keeps the scroll position for a %s stage without a row',
    (stage) => {
      routerStore.init(WORKFLOW_ROUTE);
      terminalSizeStore.__testReset({ cols: 120, rows: 24 });
      runViewStore.__testReset({ phase: 'implementing' });
      lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
      const planOnly = makePlannerText({ phase: 'planning', text: 'Plan details\n'.repeat(50) });
      eventsStore.__testReset({ events: [planOnly] });
      const snapshot = readConversationScrollSnapshot();
      conversationScrollStore.scrollUp({ ...snapshot, step: 5 });
      const before = conversationScrollStore.get();

      handleWorkflowMousePress(railPress(stage))?.();

      expect(conversationScrollStore.get()).toEqual(before);
    },
  );

  it('keeps the captured stage when a resize changes the rail before dispatch', () => {
    routerStore.init(WORKFLOW_ROUTE);
    terminalSizeStore.__testReset({ cols: 120, rows: 24 });
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    eventsStore.__testReset({ events: unevenRailHistory('build') });
    const press = railPress('build');
    const action = handleWorkflowMousePress(press);
    expect(action).toBeDefined();

    terminalSizeStore.__testReset({ cols: 20, rows: 20 });
    expect(readRailSnapshot().zones).toHaveLength(1);
    expect(readRailSnapshot().zones[0]?.right).toBeLessThan(press.x);
    action?.();

    expect(windowRowsWithTail()[0]?.kind).toBe('task-header');
  });

  it('clicks Plan while a short plan card leaves transcript rows on screen', () => {
    openPlanCard(14);
    const { contentRect, transcriptViewportHeight } = readConversationScrollSnapshot();
    expect(contentRect.height).toBeLessThan(REVIEW_MIN_ROWS);
    expect(transcriptViewportHeight).toBeGreaterThan(0);
    expect(firstVisibleTranscriptRow()).not.toBe('Plan item 1');

    dispatchWorkflowPointer(railPress('plan'));

    expect(firstVisibleTranscriptRow()).toBe('Plan item 1');
  });

  it('leaves a visible plan document alone at press and when it gains room before dispatch', () => {
    openPlanCard(24);
    expect(readConversationScrollSnapshot().contentRect.height).toBeGreaterThanOrEqual(
      REVIEW_MIN_ROWS,
    );
    expect(handleWorkflowMousePress(railPress('plan'))).toBeUndefined();

    terminalSizeStore.__testReset({ cols: 120, rows: 14 });
    const action = handleWorkflowMousePress(railPress('plan'));
    expect(action).toBeDefined();

    terminalSizeStore.__testReset({ cols: 120, rows: 24 });
    const before = conversationScrollStore.get();
    action?.();

    expect(conversationScrollStore.get()).toEqual(before);
  });

  it('leaves scroll alone when the short plan card loses all transcript rows before dispatch', () => {
    openPlanCard(14);
    const action = handleWorkflowMousePress(railPress('plan'));
    expect(action).toBeDefined();

    terminalSizeStore.__testReset({ cols: 120, rows: 11 });
    expect(readConversationScrollSnapshot().contentRect.height).toBe(0);
    expect(handleWorkflowMousePress(railPress('plan'))).toBeUndefined();
    const before = conversationScrollStore.get();
    action?.();

    expect(conversationScrollStore.get()).toEqual(before);
  });

  it.each(['another run', 'overlay', 'completion menu'] as const)(
    'leaves %s alone when it opens before a rail click runs',
    (destination) => {
      routerStore.init(WORKFLOW_ROUTE);
      terminalSizeStore.__testReset({ cols: 120, rows: 24 });
      runViewStore.__testReset({ phase: 'final-review' });
      lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
      eventsStore.__testReset({ events: unevenRailHistory('review') });
      const action = handleWorkflowMousePress(railPress('build'));
      expect(action).toBeDefined();

      if (destination === 'another run') {
        routerStore.navigate({
          to: 'workflow',
          run: makeRunRecord({ ref: { ...WORKFLOW_ROUTE.run.ref, sessionId: 'another' } }),
          execution: WORKFLOW_ROUTE.execution,
        });
      } else if (destination === 'overlay') {
        overlayStore.open('help');
      } else {
        completionStore.setOpen(true);
      }
      const before = conversationScrollStore.get();
      action?.();

      expect(conversationScrollStore.get()).toEqual(before);
    },
  );

  it('clears hover on a move over the click-only rail', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const railZone = readRailSnapshot().zones[0];
    if (!railZone) throw new Error('expected a rail zone');
    hoverStore.set(5);
    dispatchWorkflowPointer(pointerEvent('move', railZone.left, railZone.top));

    expect(hoverStore.get()).toBeNull();
  });

  it('clears hover on a move over empty space', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    hoverStore.set(3);
    dispatchWorkflowPointer(pointerEvent('move', 1, 1));

    expect(hoverStore.get()).toBeNull();
  });

  it('sets a conversation hover on a move over the transcript', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const snapshot = readConversationScrollSnapshot();
    dispatchWorkflowPointer(
      pointerEvent('move', snapshot.contentRect.left, snapshot.contentRect.top),
    );

    expect(hoverStore.get()).toBe(0);
  });

  it('clears stale transcript hover and blocks transcript actions when review owns the body without a file', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedDiff();
    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => rowText(row).includes('ctrl+d'));
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    const x = snapshot.contentRect.left;
    const y = snapshot.contentRect.top + windowIndex;
    hoverStore.set(windowIndex);

    controlsStore.setInputMode('review');
    expect(reviewStore.get().filePath).toBeNull();
    dispatchWorkflowPointer(pointerEvent('move', x, y));
    dispatchWorkflowPointer(pointerEvent('press', x, y));

    expect(hoverStore.get()).toBeNull();
    expect(conversationScrollStore.get().expandedDiffs.size).toBe(0);
  });

  it('routes hover and press to the visible transcript in normal mode despite stale brief review state', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'reviewing-briefs' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    reviewStore.setReviewFile('briefs.md', 12);
    controlsStore.setInputMode('normal');
    seedDiff();
    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => rowText(row).includes('ctrl+d'));
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    const x = snapshot.contentRect.left;
    const y = snapshot.contentRect.top + windowIndex;

    dispatchWorkflowPointer(pointerEvent('move', x, y));
    dispatchWorkflowPointer(pointerEvent('press', x, y));

    expect(hoverStore.get()).toBe(windowIndex);
    expect(conversationScrollStore.get().expandedDiffs).toEqual(
      new Set([diffEventKey({ type: 'implementer_generate_done' }, 0, WORKFLOW_ROUTE.run.ref)]),
    );
  });

  it('clears hover on an invalid move even inside the throttle window', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const snapshot = readConversationScrollSnapshot();
    const { left, top } = snapshot.contentRect;
    dispatchWorkflowPointer(pointerEvent('move', left, top));
    expect(hoverStore.get()).toBe(0);

    dispatchWorkflowPointer(pointerEvent('move', left, top - 1));
    expect(hoverStore.get()).toBeNull();
  });

  it('click on a +N more activity row expands the batch', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const batchKey = seedActivityBatch();
    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => row.kind === 'activity-more');
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(false);

    dispatchWorkflowPointer(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
    );

    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(true);
  });

  it('click on the collapse activity row collapses the expanded batch', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const batchKey = seedActivityBatch();
    conversationScrollStore.toggleActivityBatch(batchKey);
    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(true);

    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => row.kind === 'activity-more');
    expect(windowIndex).toBeGreaterThanOrEqual(0);

    dispatchWorkflowPointer(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
    );

    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(false);
  });

  it('click on a collapsed diff hint row expands the diff', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedDiff();
    const snapshot = readConversationScrollSnapshot();
    const windowIndex = transcriptRows().findIndex((row) => rowText(row).includes('ctrl+d'));
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    expect(conversationScrollStore.get().expandedDiffs.size).toBe(0);

    dispatchWorkflowPointer(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
    );

    expect(conversationScrollStore.get().expandedDiffs).toEqual(
      new Set([diffEventKey({ type: 'implementer_generate_done' }, 0, WORKFLOW_ROUTE.run.ref)]),
    );
  });

  it('resolves an activity disclosure click while a stage is live and the transcript is scrolled to the bottom', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    const snapshot = readConversationScrollSnapshot();
    expect(snapshot.maxOffset).toBeGreaterThan(0);

    // The render (flow.tsx) and hit-test snapshot share the transcript-viewport projection, so the
    // disclosure the user actually sees lives in the same window the click path resolves against.
    const liveRows = transcriptViewportRows();
    const windowIndex = liveRows.findIndex((row) => row.kind === 'activity-more');
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    const batchKey = (liveRows[windowIndex]?.key ?? '').replace(/-hidden$/, '');
    expect(batchKey).toMatch(/^activity-batch:/);
    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(false);

    dispatchWorkflowPointer(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
    );

    expect(conversationScrollStore.get().expandedActivityBatches.has(batchKey)).toBe(true);
  });

  it('expands the batch that the frame showed under a press when a scroll runs before its action', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    const snapshot = readConversationScrollSnapshot();
    const drawnRows = transcriptViewportRows();
    const windowIndex = drawnRows.findIndex((row) => row.kind === 'activity-more');
    expect(windowIndex).toBeGreaterThanOrEqual(0);
    const batchKey = (drawnRows[windowIndex]?.key ?? '').replace(/-hidden$/, '');

    const action = handleWorkflowMousePress(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + windowIndex),
    );
    conversationScrollStore.scrollUp({
      renderableCount: snapshot.renderableCount,
      totalHeight: snapshot.totalHeight,
      step: 3,
      maxOffset: snapshot.maxOffset,
    });
    expect(transcriptViewportRows()[windowIndex]?.key).not.toBe(drawnRows[windowIndex]?.key);
    action?.();

    expect([...conversationScrollStore.get().expandedActivityBatches]).toEqual([batchKey]);
  });

  it('click on a plain transcript row sets no focus and toggles nothing', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedTallTranscript();
    const snapshot = readConversationScrollSnapshot();

    dispatchWorkflowPointer(
      pointerEvent('press', snapshot.contentRect.left, snapshot.contentRect.top + 1),
    );

    expect(conversationScrollStore.get().expandedDiffs.size).toBe(0);
    expect(conversationScrollStore.get().expandedActivityBatches.size).toBe(0);
  });

  it('throttles a redundant valid hover update arriving within the window', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const snapshot = readConversationScrollSnapshot();
    const { left, top } = snapshot.contentRect;
    dispatchWorkflowPointer(pointerEvent('move', left, top));
    expect(hoverStore.get()).toBe(0);

    dispatchWorkflowPointer(pointerEvent('move', left, top + 1));
    expect(hoverStore.get()).toBe(0);
  });

  it('click on a batch row above a folded tail block toggles the batch and nothing else', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    publishFoldedTail({ collapsed: 6, expanded: 12 });
    expect(readConversationScrollSnapshot().maxOffset).toBeGreaterThan(0);
    const batchRow = windowRowsWithTail().find(
      (row) => row.kind === 'activity-more' && !row.key.startsWith(TAIL_KEY),
    );
    if (batchRow === undefined) throw new Error('expected the batch fold row in the window');

    pressRow(batchRow.key);

    expect([...conversationScrollStore.get().expandedActivityBatches]).toEqual([
      batchRow.key.replace(/-hidden$/u, ''),
    ]);
  });

  it('click on the fold row of a check group above an activity batch toggles the group and nothing else', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'final-review' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    const checks = ['V1', 'V2', 'V3', 'V4'].map(
      (id): EngineEventOf<'full_suite'> => ({
        type: 'full_suite',
        ts: 0,
        phase: 'final-review',
        status: 'done',
        id,
        command: `npm test -- ${id}`,
        moment: 'pre-review',
        passed: true,
      }),
    );
    const reads = [
      activityEvent('a', 'reading a.ts', 1),
      activityEvent('b', 'reading b.ts', 2),
      activityEvent('c', 'reading c.ts', 3),
      activityEvent('d', 'reading d.ts', 4),
    ].map((event) => ({ ...event, phase: 'final-review' as const, role: 'review' as const }));
    eventsStore.__testReset({ events: [...checks, ...reads] });
    const batchFold = `${activityBatchKey(checks.length, 'call-1')}-hidden`;
    expect(windowRowsWithTail().some((row) => row.key === batchFold)).toBe(true);

    pressRow('checks:0-hidden');

    expect([...conversationScrollStore.get().expandedActivityBatches]).toEqual(['checks:0']);
  });

  it('click on the fold row of a tail block toggles that block and nothing else', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    publishFoldedTail({ collapsed: 6, expanded: 12 });

    pressRow(`${TAIL_KEY}-hidden`);

    expect([...conversationScrollStore.get().expandedActivityBatches]).toEqual([TAIL_KEY]);
  });

  it('puts the header of a tail block on the first row when its rows open past the view', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    const counts = { collapsed: 6, expanded: 60 };
    publishFoldedTail(counts);

    pressRow(`${TAIL_KEY}-hidden`);
    publishFoldedTail(counts);

    expect(windowRowsWithTail()[0]?.key).toBe(`${TAIL_KEY}:outcome`);

    pressRow(`${TAIL_KEY}-hidden`);
    publishFoldedTail(counts);

    expect(conversationScrollStore.get().scrollOffset).toBe(0);
    expect(windowRowsWithTail().at(-1)?.key).toBe(`${TAIL_KEY}:5`);
  });

  it('puts the header of a tail block on the first row when another tail block sits below it', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    const counts = { collapsed: 6, expanded: 60 };
    const belowRows = ['a', 'b', 'c'].map((name) =>
      segmentedRow(`tail-below:${name}`, [{ text: name, tone: 'text' }], 'activity-child'),
    );
    const below: ConversationRowBlock = {
      key: 'tail-below',
      rowCount: belowRows.length,
      renderableUnits: 0,
      createRows: (windowStart, windowEnd) => belowRows.slice(windowStart, windowEnd),
    };
    publishTranscriptTail([foldedTailBlock(counts), below]);

    pressRow(`${TAIL_KEY}-hidden`);
    publishTranscriptTail([foldedTailBlock(counts), below]);

    expect(windowRowsWithTail()[0]?.key).toBe(`${TAIL_KEY}:outcome`);
  });

  it('stays on the last row when the opened rows of a tail block fit the view', () => {
    routerStore.init(WORKFLOW_ROUTE);
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running', startedAt: 0 });
    seedLiveDisclosureTranscript();
    const counts = { collapsed: 4, expanded: 8 };
    publishFoldedTail(counts);

    pressRow(`${TAIL_KEY}-hidden`);
    publishFoldedTail(counts);

    expect(conversationScrollStore.get().scrollOffset).toBe(0);
    expect(windowRowsWithTail().at(-1)?.key).toBe(`${TAIL_KEY}:7`);
  });
});
