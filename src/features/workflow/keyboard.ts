import type { Key } from 'ink';
import {
  findLatestConversationRowAction,
  type ConversationRowAction,
} from './conversation-rows/row-actions/build.js';
import {
  resolveScrollKey,
  stepForScrollAction,
  WORKFLOW_LINE_KEYS,
} from '../../core/keybindings/scroll.js';
import type { InputMode, OverlayType } from '../../core/navigation/types.js';
import { normalizeKeySignature } from '../../core/keybindings/normalize.js';
import { resolveKeyOwner, type FocusedKeySurface } from '../../core/keybindings/resolver.js';

export type WorkflowKeyAction =
  | { type: 'none' }
  | { type: 'toggle-diff'; key: string }
  | { type: 'toggle-activity-batch'; key: string }
  | { type: 'review-scroll'; offset: number }
  | {
      type: 'conversation-scroll-up';
      renderableCount: number;
      step: number;
      totalHeight: number;
      maxOffset: number;
    }
  | { type: 'conversation-scroll-down'; step: number }
  | { type: 'conversation-scroll-bottom'; renderableCount: number };

const NONE: WorkflowKeyAction = { type: 'none' };

export interface WorkflowCtrlChordsInput {
  input: string;
  key: Key;
  inputMode?: InputMode | undefined;
  overlay?: OverlayType | undefined;
  composerFocus?: boolean | undefined;
  getRowActions: () => ReadonlyMap<string, ConversationRowAction>;
}

export function handleWorkflowCtrlChords(options: WorkflowCtrlChordsInput): WorkflowKeyAction {
  const { input, key, getRowActions } = options;
  const owner = resolveKeyOwner({
    screen: 'workflow',
    inputMode: options.inputMode ?? 'normal',
    focus: 'workflow',
    overlay: options.overlay ?? 'none',
    composerFocus: options.composerFocus ?? false,
    key: normalizeKeySignature({ input, key }),
  });
  if (owner?.owner !== 'workflow') return NONE;

  if (owner.action !== 'toggle-activity' && owner.action !== 'toggle-diff') return NONE;
  const type = owner.action === 'toggle-activity' ? 'toggle-activity-batch' : 'toggle-diff';
  return findLatestConversationRowAction(getRowActions(), type) ?? NONE;
}

export interface ReviewScrollInput {
  input: string;
  key: Key;
  inputMode?: InputMode | undefined;
  overlay?: OverlayType | undefined;
  composerFocus?: boolean | undefined;
  focus?: FocusedKeySurface | undefined;
  reviewScrollOffset: number;
  reviewLineCount: number;
  visibleHeight: number;
}

export function handleReviewScroll(options: ReviewScrollInput): WorkflowKeyAction {
  const { input, key, reviewScrollOffset, reviewLineCount, visibleHeight } = options;
  const owner = resolveKeyOwner({
    screen: 'workflow',
    inputMode: options.inputMode ?? 'review',
    focus: options.focus ?? 'review',
    overlay: options.overlay ?? 'none',
    composerFocus: options.composerFocus ?? false,
    key: normalizeKeySignature({ input, key }),
  });
  if (owner?.owner !== 'review') return NONE;

  const scrollKey = resolveScrollKey({ input, key, lineKeys: WORKFLOW_LINE_KEYS });
  if (scrollKey === null) return NONE;

  return {
    type: 'review-scroll',
    offset: stepForScrollAction({
      action: scrollKey,
      position: reviewScrollOffset,
      page: Math.max(1, visibleHeight),
      last: Math.max(0, reviewLineCount - visibleHeight),
    }),
  };
}

export interface ConversationScrollInput {
  input: string;
  key: Key;
  inputMode?: InputMode | undefined;
  overlay?: OverlayType | undefined;
  composerFocus?: boolean | undefined;
  renderableCount: number;
  maxOffset: number;
  viewportHeight: number;
  totalHeight: number;
}

export function handleConversationScroll(options: ConversationScrollInput): WorkflowKeyAction {
  const { input, key, renderableCount, maxOffset, viewportHeight, totalHeight } = options;
  const owner = resolveKeyOwner({
    screen: 'workflow',
    inputMode: options.inputMode ?? 'normal',
    focus: 'workflow',
    overlay: options.overlay ?? 'none',
    composerFocus: options.composerFocus ?? false,
    key: normalizeKeySignature({ input, key }),
  });
  if (owner?.owner !== 'conversation-scroll') return NONE;

  const scrollKey = resolveScrollKey({ input, key, lineKeys: WORKFLOW_LINE_KEYS });
  if (scrollKey === null) return NONE;

  const pageStep = Math.max(1, viewportHeight - 1);

  switch (scrollKey) {
    case 'line-up':
      return { type: 'conversation-scroll-up', renderableCount, step: 1, totalHeight, maxOffset };
    case 'line-down':
      return { type: 'conversation-scroll-down', step: 1 };
    case 'page-up':
      return {
        type: 'conversation-scroll-up',
        renderableCount,
        step: pageStep,
        totalHeight,
        maxOffset,
      };
    case 'page-down':
      return { type: 'conversation-scroll-down', step: pageStep };
    case 'top':
      return {
        type: 'conversation-scroll-up',
        renderableCount,
        step: maxOffset,
        totalHeight,
        maxOffset,
      };
    case 'bottom':
      return { type: 'conversation-scroll-bottom', renderableCount };
  }
}
