import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { wireAppMouse } from '../../../src/app/mouse.js';
import { createMockFilteredStdin, pointerEvent } from '#testing/helpers/mouse-zones.js';
import { _resetMouseZones, registerMouseZone } from '../../../src/lib/terminal/mouse-zones.js';
import { ROW_ZONE_Z_OVERLAY, ROW_ZONE_Z_SCREEN } from '../../../src/components/pickers/row-zone.js';
import { PROMPT_ZONE_Z } from '../../../src/features/workflow/components/approval-prompt/confirm.js';
import { commitWorkflowInputFrame } from '#testing/helpers/workflow-input-frame.js';
import { _resetHoverThrottle } from '../../../src/features/workflow/hooks/use-mouse-pointer.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { overlayStore } from '../../../src/stores/ui/overlay.js';
import { editorStore } from '../../../src/stores/ui/editor.js';
import { hoverStore } from '../../../src/stores/ui/hover.js';
import { controlsStore } from '../../../src/stores/ui/controls.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { inputHeightStore } from '../../../src/stores/ui/input-height.js';
import { approvalPromptStore } from '../../../src/stores/prompts/approval.js';
import { reviewStore } from '../../../src/stores/workflow/review.js';
import { conversationScrollStore } from '../../../src/stores/workflow/conversation-scroll.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { lifecycleStore } from '../../../src/stores/workflow/lifecycle/state.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import type { TieredApprovalRequest } from '../../../src/core/approval/types.js';
import { prepareWorkflowExecution } from '#testing/helpers/workflow-screen.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';

// A unique directory per run: session preparation allocates the session directory and refuses to
// reallocate one, so a fixed path would fail every run after the first.
const PROJECT_DIR = createTempDir('app-mouse-project');

const WORKFLOW_ROUTE = {
  screen: 'workflow',
  run: makeRunRecord(),
  execution: {
    kind: 'local',
    prepared: prepareWorkflowExecution({
      projectDir: PROJECT_DIR,
      feature: 'feat',
      sessionId: 'app-mouse-session',
    }),
  },
} as const;

afterAll(() => {
  cleanupTempDir(PROJECT_DIR);
});

function makePendingApprovalRequest(): TieredApprovalRequest {
  return {
    tier: 'confirm',
    actionClass: 'destructive',
    actionDescription: 'rm -rf /',
    phase: 'implementing',
  };
}

function seedConversation(): void {
  eventsStore.__testReset({
    events: Array.from({ length: 20 }, (_, ts) => ({
      type: 'planner_text' as const,
      ts,
      phase: 'specifying' as const,
      text: `event-${ts}`,
    })),
  });
}

describe('wireAppMouse', () => {
  beforeEach(() => {
    routerStore.reset();
    overlayStore.reset();
    reviewStore.reset();
    hoverStore.clear();
    terminalSizeStore.__testReset({ rows: 30, cols: 80, isSmall: false });
    conversationScrollStore.reset();
    resetWorkflow();
    inputHeightStore.reset();
    lifecycleStore.__testReset();
    controlsStore.__testReset();
    approvalPromptStore.__testReset();
    _resetMouseZones();
    _resetHoverThrottle();
    editorStore.close();
  });

  it('routes clicks only to overlay-layer zones while an overlay is open', () => {
    routerStore.init(WORKFLOW_ROUTE);
    const screenClick = vi.fn();
    registerMouseZone({
      id: 'screen-row',
      left: 1,
      right: 80,
      top: 5,
      bottom: 5,
      z: ROW_ZONE_Z_SCREEN,
      owner: {},
      onClick: screenClick,
    });
    const overlayClick = vi.fn();
    registerMouseZone({
      id: 'overlay-row',
      left: 1,
      right: 80,
      top: 5,
      bottom: 5,
      z: ROW_ZONE_Z_OVERLAY,
      owner: {},
      onClick: overlayClick,
    });
    overlayStore.open('command-palette');
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('press', 10, 5));

    expect(overlayClick).toHaveBeenCalledOnce();
    expect(screenClick).not.toHaveBeenCalled();
    dispose();
  });

  it('routes clicks on non-workflow screens to registered zones and clears stale workflow hover', () => {
    hoverStore.set(2);
    const click = vi.fn();
    registerMouseZone({
      id: 'home-row',
      left: 1,
      right: 80,
      top: 5,
      bottom: 5,
      z: ROW_ZONE_Z_SCREEN,
      owner: {},
      onClick: click,
    });
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('move', 10, 5));
    mock.emit(pointerEvent('press', 10, 5));

    expect(hoverStore.get()).toBeNull();
    expect(click).toHaveBeenCalledOnce();
    dispose();
  });

  it('routes prompt-owned clicks only to prompt-layer zones', () => {
    routerStore.init(WORKFLOW_ROUTE);
    approvalPromptStore.__testReset({
      status: 'pending',
      request: makePendingApprovalRequest(),
      resolve: () => {},
    });
    const composerClick = vi.fn();
    registerMouseZone({
      id: 'composer-hint',
      left: 1,
      right: 80,
      top: 6,
      bottom: 6,
      z: 5,
      owner: {},
      onClick: composerClick,
    });
    const promptClick = vi.fn();
    registerMouseZone({
      id: 'approval-option-allow',
      left: 1,
      right: 80,
      top: 2,
      bottom: 2,
      z: PROMPT_ZONE_Z,
      owner: {},
      onClick: promptClick,
    });
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('press', 10, 6));
    mock.emit(pointerEvent('press', 10, 2));

    expect(composerClick).not.toHaveBeenCalled();
    expect(promptClick).toHaveBeenCalledOnce();
    dispose();
  });

  it('blocks workflow fallback hit testing while question input owns the prompt', () => {
    routerStore.init(WORKFLOW_ROUTE);
    seedConversation();
    const { left, top } = commitWorkflowInputFrame().contentRect;
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('move', left, top));
    expect(hoverStore.get()).not.toBeNull();

    _resetHoverThrottle();
    controlsStore.setInputMode('question');
    mock.emit(pointerEvent('move', left, top));

    expect(hoverStore.get()).toBeNull();
    dispose();
  });

  it('routes a pointer move at its turn, behind the input that opened an overlay', () => {
    routerStore.init(WORKFLOW_ROUTE);
    seedConversation();
    const { left, top } = commitWorkflowInputFrame().contentRect;
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    const move = mock.read(pointerEvent('move', left, top));
    overlayStore.open('help');
    move?.();

    expect(hoverStore.get()).toBeNull();
    dispose();
  });

  it('ignores workflow wheel input while overlays or prompts own input', () => {
    routerStore.init(WORKFLOW_ROUTE);
    seedConversation();
    commitWorkflowInputFrame();
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('wheel-up', 2, 7));
    expect(conversationScrollStore.get().scrollOffset).toBeGreaterThan(0);

    const owners: ReadonlyArray<{ name: string; take: () => void; release: () => void }> = [
      {
        name: 'overlay',
        take: () => overlayStore.open('help'),
        release: () => overlayStore.close(),
      },
      {
        name: 'approval prompt',
        take: () =>
          approvalPromptStore.__testReset({
            status: 'pending',
            request: makePendingApprovalRequest(),
            resolve: () => {},
          }),
        release: () => approvalPromptStore.__testReset(),
      },
    ];

    for (const owner of owners) {
      conversationScrollStore.reset();
      owner.take();
      mock.emit(pointerEvent('wheel-up', 2, 7));
      expect({ owner: owner.name, offset: conversationScrollStore.get().scrollOffset }).toEqual({
        owner: owner.name,
        offset: 0,
      });
      owner.release();
    }

    dispose();
  });

  it('routes overlay wheel input to the topmost overlay zone without activating it', () => {
    overlayStore.open('planner-picker');
    const activate = vi.fn();
    const wheel = vi.fn();
    registerMouseZone({
      id: 'picker-row',
      left: 1,
      right: 20,
      top: 3,
      bottom: 3,
      z: ROW_ZONE_Z_OVERLAY,
      owner: {},
      onClick: activate,
      onWheel: wheel,
    });
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('wheel-down', 8, 3));
    mock.emit(pointerEvent('wheel-up', 8, 3));

    expect(wheel.mock.calls.map(([direction]) => direction)).toEqual(['down', 'up']);
    expect(activate).not.toHaveBeenCalled();
    dispose();
  });

  it('lets the next wheel step share the turn only after a step that wrote a store', () => {
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);
    const wheel = () => mock.emit(pointerEvent('wheel-up', 8, 3));

    const onHome = wheel();
    routerStore.init(WORKFLOW_ROUTE);
    seedConversation();
    const onRunScreen = wheel();
    approvalPromptStore.__testReset({
      status: 'pending',
      request: makePendingApprovalRequest(),
      resolve: () => {},
    });
    const underApproval = wheel();
    approvalPromptStore.__testReset();
    overlayStore.open('planner-picker');
    registerMouseZone({
      id: 'picker-row',
      left: 1,
      right: 20,
      top: 3,
      bottom: 3,
      z: ROW_ZONE_Z_OVERLAY,
      owner: {},
      onWheel: () => {},
    });
    const onPickerRow = wheel();
    overlayStore.close();
    editorStore.openRaw({
      filePath: 'spec.md',
      value: 'line',
      ownerToken: 1,
      layout: { columns: 80, rows: 5 },
    });
    overlayStore.open('editor');
    const inEditor = wheel();

    expect({ onHome, onRunScreen, underApproval, onPickerRow, inEditor }).toEqual({
      onHome: false,
      onRunScreen: true,
      underApproval: false,
      onPickerRow: false,
      inEditor: true,
    });
    dispose();
  });

  it('scrolls the raw editor overlay by one step per wheel event and clamps at the top', () => {
    editorStore.openRaw({
      filePath: 'spec.md',
      // Content must overflow the viewport (20 lines in 5 rows → maxTop 15) so wheel steps are not
      // clamped away: scrollBy bounds scrollTop to the wrapped document height (REQ-030), so a
      // fits-in-viewport buffer could never scroll and would mask per-event stepping.
      value: Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n'),
      ownerToken: 1,
      layout: { columns: 80, rows: 5 },
    });
    overlayStore.open('editor');
    const mock = createMockFilteredStdin();
    const dispose = wireAppMouse(mock.filtered);

    mock.emit(pointerEvent('wheel-down', 2, 7));
    expect(editorStore.get()).toMatchObject({ scrollTop: 1 });
    mock.emit(pointerEvent('wheel-down', 2, 7));
    expect(editorStore.get()).toMatchObject({ scrollTop: 2 });

    mock.emit(pointerEvent('wheel-up', 2, 7));
    expect(editorStore.get()).toMatchObject({ scrollTop: 1 });
    mock.emit(pointerEvent('wheel-up', 2, 7));
    mock.emit(pointerEvent('wheel-up', 2, 7));
    expect(editorStore.get()).toMatchObject({ scrollTop: 0 });

    dispose();
  });
});
