import { expect, it, onTestFinished } from 'vitest';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { App } from '../../../app/root.js';
import { findVisualScenario } from '#testing/visual/catalog.js';
import { createFixtureSession } from '#testing/visual/gallery/fixture-session.js';
import { viewport } from '#testing/visual/contracts/geometry.js';
import { FIRST_RAIL_BRIEF, unevenRailHistory } from '#testing/helpers/events/rail-stage-click.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { hoverStore } from '../../../stores/ui/hover.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { composerDraftStore } from '../../../stores/ui/composer-draft.js';
import { createDraftDocument } from '../../../core/composer/document.js';
import { preparationStore } from '../../../stores/navigation/preparation.js';
import { approvalPromptStore, closeApprovalPrompt } from '../../../stores/prompts/approval.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { streamingOutputStore } from '../../../stores/workflow/streaming-output.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import {
  handleWorkflowMouseMove,
  handleWorkflowMousePress,
  _resetHoverThrottle,
} from '../hooks/use-mouse-pointer.js';
import { handleWorkflowMouseWheel } from '../hooks/use-mouse-scroll.js';
import { frameMouse, mountFrame, paintedRow } from '#testing/helpers/workflow-frame-parity.js';

const wheelUp = frameMouse('wheel-up', 2, 2);
const wheelDown = frameMouse('wheel-down', 2, 2);

it('input acts on the frame painted for Build, 120x40, stage click', async () => {
  const ui = await mountFrame('workflow-ready-to-apply', 120, 40);
  eventsStore.__testReset({ events: unevenRailHistory('review') });
  await flushEffects();
  const [rail = ''] = ui.lines();
  const col = rail.indexOf('Build') + 1;
  expect(col).toBeGreaterThan(0);
  ui.stdin.write('\x1b[F');
  await flushEffects();
  handleWorkflowMousePress(frameMouse('press', col, 1))?.();
  await flushEffects();
  expect(ui.lines()[paintedRow(ui.lines(), 'lines above')]).toContain(FIRST_RAIL_BRIEF);
});

it('input acts on the frame painted for a result menu, 60x18, wheel burst and keys', async () => {
  const ui = await mountFrame('workflow-review-task-cadence-settled', 60, 18);
  const above = () =>
    Number(
      ui
        .lines()
        .join('\n')
        .match(/(\d+) lines above/u)?.[1],
    );
  const before = above();
  handleWorkflowMouseWheel(wheelUp);
  handleWorkflowMouseWheel(wheelUp);
  await flushEffects();
  expect(above()).toBe(before - 2);
  handleWorkflowMouseWheel(wheelDown);
  handleWorkflowMouseWheel(wheelDown);
  await flushEffects();
  expect(above()).toBe(before);
  ui.stdin.write('\x1b[H');
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('T001 Add validator module');
});

it('input acts on the frame painted for plan review, after resize, End', async () => {
  const ui = await mountFrame('workflow-plan-card', 80, 24);
  terminalSizeStore.__testReset({ cols: 80, rows: 22 });
  await flushEffects();
  ui.stdin.write('\x1b[F');
  await flushEffects();
  expect(reviewStore.get().scrollOffset).toBeGreaterThan(0);
  expect(ui.lines().join('\n')).toContain('End of file');
});

it('input acts on the frame painted for live transcript, 160x45, hover', async () => {
  const ui = await mountFrame('workflow-implementation', 160, 45);
  addEvent({
    type: 'planner_text',
    phase: 'implementing',
    ts: 1_700_000_100_000,
    text: 'Hover parity row\n'.repeat(45).trimEnd(),
  });
  await flushEffects();
  const lines = ui.lines();
  const y = paintedRow(lines, 'Hover parity row');
  const x = (lines[y - 1]?.indexOf('Hover parity row') ?? -1) + 1;
  _resetHoverThrottle();
  handleWorkflowMouseMove(frameMouse('move', x, y));
  expect(hoverStore.get()).toBe(y - paintedRow(lines, 'lines above') - 1);
});

it('input acts on the frame painted for a fold, 80x24, click after run replacement', async () => {
  const ui = await mountFrame('workflow-final-review-checks-fold', 80, 24);
  const lines = ui.lines();
  const y = paintedRow(lines, '+37 checks');
  const x = (lines[y - 1]?.indexOf('+37 checks') ?? -1) + 1;
  const action = handleWorkflowMousePress(frameMouse('press', x, y));
  expect(action).toBeDefined();
  const route = routerStore.get();
  if (route.screen !== 'workflow') throw new Error('Expected workflow route');
  routerStore.init({
    ...route,
    run: makeRunRecord({ ref: { ...route.run.ref, sessionId: 'replacement' } }),
  });
  const before = conversationScrollStore.get().expandedActivityBatches;
  action?.();
  expect(conversationScrollStore.get().expandedActivityBatches).toEqual(before);
});

it('input waits for the first workflow commit and stops after unmount', async () => {
  resetAllStores();
  routerStore.init({ screen: 'workflow', run: makeRunRecord(), execution: { kind: 'at-rest' } });
  addEvent({
    type: 'planner_text',
    phase: 'planning',
    ts: 0,
    text: 'Unpainted row\n'.repeat(80).trimEnd(),
  });
  handleWorkflowMouseWheel(wheelUp);
  expect.soft(conversationScrollStore.get().scrollOffset).toBe(0);
  hoverStore.set(7);
  handleWorkflowMouseMove(frameMouse('move', 2, 1));
  expect.soft(hoverStore.get()).toBe(7);
  hoverStore.clear();

  const ui = await mountFrame('workflow-review-task-cadence-settled', 60, 18);
  const route = routerStore.get();
  await ui.unmount();
  routerStore.init(route);
  addEvent({
    type: 'planner_text',
    phase: 'planning',
    ts: 1_700_000_100_000,
    text: 'Unmounted row\n'.repeat(80).trimEnd(),
  });
  const before = conversationScrollStore.get().scrollOffset;
  handleWorkflowMouseWheel(wheelUp);
  expect(conversationScrollStore.get().scrollOffset).toBe(before);
  resetAllStores();
});

it.each([
  ['workflow-question-input', 'planner question', 80, 24],
  ['workflow-recovery-long-question', 'recovery question', 120, 40],
  ['workflow-stop-sheet-short', 'stop sheet', 80, 15],
] as const)(
  'input acts on the frame painted for %s, %s, %ix%i, wheel and keys',
  async (id, state, cols, rows) => {
    const ui = await mountFrame(id, cols, rows);
    addEvent({
      type: 'planner_text',
      phase: 'planning',
      ts: 1_700_000_100_000,
      text: Array.from({ length: 45 }, (_, index) => `Prompt parity row ${index + 1}`).join('\n'),
    });
    await flushEffects();

    if (state === 'stop sheet') {
      const frame = ui.lines();
      const offset = conversationScrollStore.get().scrollOffset;
      ui.stdin.write('\x1b[H');
      await flushEffects();
      expect(conversationScrollStore.get().scrollOffset).toBe(offset);
      expect(ui.lines()).toEqual(frame);
      return;
    }

    const row = paintedRow(ui.lines(), 'Prompt parity row 43');
    handleWorkflowMouseWheel(wheelUp);
    handleWorkflowMouseWheel(wheelUp);
    await flushEffects();
    expect(paintedRow(ui.lines(), 'Prompt parity row 43')).toBe(row + 2);
  },
);

it('input acts on the frame painted for a composer notice and multiline draft, 80x24, Page Up', async () => {
  const ui = await mountFrame('workflow-implementation', 80, 24);
  addEvent({
    type: 'planner_text',
    phase: 'implementing',
    ts: 1_700_000_100_000,
    text: Array.from({ length: 45 }, (_, index) => `Composer parity row ${index + 1}`).join('\n'),
  });
  await flushEffects();
  const visibleRows = () =>
    ui.lines().filter((line) => line.includes('Composer parity row')).length;
  const before = visibleRows();
  feedbackStore.setWarning('Frame parity notice');
  composerDraftStore.requestDocument(createDraftDocument('One draft line\nAnother draft line'));
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('Another draft line');
  expect(ui.lines().join('\n')).toContain('Frame parity notice');
  const withComposer = visibleRows();
  expect(withComposer).toBeLessThan(before);
  ui.stdin.write('\x1b[5~');
  await flushEffects();
  expect(conversationScrollStore.get().scrollOffset).toBe(withComposer - 1);
});

it('input acts on the frame painted for streaming output, 80x24, hover', async () => {
  const ui = await mountFrame('workflow-implementation', 80, 24);
  const event = makeImplementerGenerate({ status: 'running', ts: 1_700_000_100_000 });
  addEvent(event);
  streamingOutputStore.startStreaming(event.taskId);
  streamingOutputStore.replaceLines(['Streaming frame parity']);
  await flushEffects();
  const lines = ui.lines();
  const y = paintedRow(lines, 'Streaming frame parity');
  const x = (lines[y - 1]?.indexOf('Streaming frame parity') ?? -1) + 1;
  _resetHoverThrottle();
  handleWorkflowMouseMove(frameMouse('move', x, y));
  expect(hoverStore.get()).toBe(y - paintedRow(lines, 'lines above') - 1);
});

it('input acts on the frame painted for a closed run, 120x40, fold and collapse', async () => {
  const ui = await mountFrame('workflow-closed-summary', 120, 40);
  const collapsed = ui.lines();
  const y = paintedRow(collapsed, 'ctrl+o');
  const x = (collapsed[y - 1]?.indexOf('ctrl+o') ?? -1) + 1;
  const press = handleWorkflowMousePress(frameMouse('press', x, y));
  expect(press).toBeDefined();
  press?.();
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('collapse');
  ui.stdin.write('\x0f');
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('ctrl+o');
});

it('input acts on the frame painted for a resized fold, 80x24 to 80x12, captured click', async () => {
  const ui = await mountFrame('workflow-final-review-checks-fold', 80, 24);
  const lines = ui.lines();
  const y = paintedRow(lines, '+37 checks');
  const x = (lines[y - 1]?.indexOf('+37 checks') ?? -1) + 1;
  const action = handleWorkflowMousePress(frameMouse('press', x, y));
  expect(action).toBeDefined();
  terminalSizeStore.__testReset({ cols: 80, rows: 12 });
  await flushEffects();
  expect(ui.lines().join('\n')).not.toContain('+37 checks');
  action?.();
  expect(conversationScrollStore.get().expandedActivityBatches.size).toBe(0);
});

it('input acts on the frame painted after the command palette closes, 80x24, /activity', async () => {
  const scenario = findVisualScenario('workflow-final-review-checks-fold');
  if (scenario === undefined) throw new Error('Missing check fold scenario');
  const size = viewport({ cols: 80, rows: 24 });
  const fixture = await createFixtureSession({ scenario, viewport: size });
  onTestFinished(fixture.dispose);
  const ui = renderFeature(<App workflowDeps={fixture.props.workflowDeps} />, size);
  onTestFinished(ui.unmount);
  await flushEffects();
  expect(ui.lastFrame()).toContain('+37 checks');
  overlayStore.open('command-palette');
  await flushEffects();
  ui.stdin.write('activity');
  await flushEffects();
  expect(ui.lastFrame()).toContain('/activity');
  ui.stdin.write('\r');
  await flushEffects();
  expect(conversationScrollStore.get().expandedActivityBatches.size).toBe(1);
});

it('input leaves the workflow alone while preparation covers it', async () => {
  const ui = await mountFrame('workflow-review-task-cadence-settled', 80, 24);
  const request = preparationStore.submit({
    origin: 'continue',
    stage: 'Checking tools',
    prepare: (signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ kind: 'aborted' }), { once: true });
      }),
    onPrepared: () => {},
  });
  onTestFinished(async () => {
    preparationStore.cancel(request.attempt);
    closeApprovalPrompt();
    await request.promise;
  });
  approvalPromptStore.__testReset({
    status: 'pending',
    request: {
      tier: 'confirm',
      actionClass: 'destructive',
      actionDescription: 'Frame parity preparation',
      phase: 'implementing',
    },
    resolve: () => {},
  });
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('Frame parity preparation');
  expect(ui.lines().join('\n')).not.toContain('Ready to apply');
  const before = conversationScrollStore.get();
  handleWorkflowMouseWheel(wheelUp);
  expect(conversationScrollStore.get()).toBe(before);
  preparationStore.cancel(request.attempt);
  closeApprovalPrompt();
  await flushEffects();
  expect(ui.lines().join('\n')).toContain('Ready to apply');
});
