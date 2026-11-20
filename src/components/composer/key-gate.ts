import type { Key } from 'ink';
import type { InputMode } from '../../core/navigation/types.js';

export const COMMANDS_ONLY_NOTICE = 'Only /commands here';

export interface ComposerKeyState {
  mode: InputMode;
  hasSendNow: boolean;
  /** The run is live or parked, so a send now reaches it. */
  runActive: boolean;
  hasTab: boolean;
  completionOpen: boolean;
}

/** What a key does before the input reads it; only `input` lets the input have it. */
type ComposerKeyAction = 'send-now' | 'tab' | 'paste-image' | 'input';

export function gateComposerKey(
  input: string,
  key: Key,
  state: ComposerKeyState,
): ComposerKeyAction {
  if (key.return && key.ctrl && state.hasSendNow && state.mode === 'normal' && state.runActive) {
    return 'send-now';
  }
  // An open list owns Tab: it completes the row, and focus stays in the box.
  if (state.hasTab && !state.completionOpen && (key.tab || (key.shift && key.tab))) return 'tab';
  if (key.ctrl && input === 'v') return 'paste-image';
  return 'input';
}
