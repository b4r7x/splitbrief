import { ALL_SCREENS } from '../navigation/types.js';
import type { InputMode, Screen } from '../navigation/types.js';
import { PAGE_PAIR, SCROLL_KEYS, WORKFLOW_LINE_KEYS } from './scroll.js';

interface ShortcutInfo {
  id: string;
  key: string;
  description: string;
  screens: readonly Screen[];
  inputModes?: readonly InputMode[] | undefined;
  requiresKeyboardProtocol?: boolean;
}

export interface ShortcutContext {
  screen: Screen;
  inputMode: InputMode | undefined;
  keyboardActive: boolean;
}

export const ENTER_KEY = 'enter';
export const TAB_KEY = 'tab';
export const ACTIVITY_DESCRIPTION = 'Expand or collapse the last folded rows';
export const COMMAND_PALETTE_KEY = 'p';
export const COMMAND_PALETTE_CHORD = `ctrl+${COMMAND_PALETTE_KEY}`;

const SHORTCUTS = [
  {
    id: 'exit',
    key: 'ctrl+c',
    description: 'Stop live work. At rest, clear the draft before pressing twice to quit.',
    screens: ['workflow'],
  },
  {
    id: 'exit',
    key: 'ctrl+c',
    description: 'Clear the draft. Press twice on an empty prompt to quit.',
    screens: ['home'],
  },
  {
    id: 'exit',
    key: 'ctrl+c',
    description: 'Press twice to quit',
    screens: ['setup'],
  },
  {
    id: 'command-palette',
    key: COMMAND_PALETTE_CHORD,
    description: 'Command palette',
    screens: ALL_SCREENS,
  },
  { id: 'help', key: 'ctrl+/', description: 'Help', screens: ALL_SCREENS },
  { id: 'quit', key: 'ctrl+q', description: 'Quit', screens: ALL_SCREENS },
  {
    id: 'stop',
    key: 'esc',
    description: 'Options → stop → back to sessions',
    screens: ['workflow'],
  },
  {
    id: 'recent-sessions',
    key: 'ctrl+r',
    description: 'Focus recent sessions',
    screens: ['home'],
  },
  { id: 'skills', key: 'ctrl+s', description: 'Skills picker', screens: ['home'] },
  {
    id: 'settings',
    key: 'ctrl+,',
    description: 'Settings',
    screens: ALL_SCREENS,
    requiresKeyboardProtocol: true,
  },
  // Workflow spends esc on the stop sheet; an open overlay states its own esc inside its border,
  // so listing the key twice on one screen would give one chord two published meanings.
  {
    id: 'close-overlay',
    key: 'esc',
    description: 'Close overlay',
    screens: ['home', 'setup'],
  },
  {
    id: 'preparation-details',
    key: 'ctrl+d',
    description: 'Read preparation details',
    screens: ALL_SCREENS,
  },
  {
    id: 'newline',
    key: `ctrl+j, alt+${ENTER_KEY}`,
    description: `Insert a newline while editing a draft or an existing /command. Use \\ then ${ENTER_KEY}, or shift+${ENTER_KEY} if supported.`,
    screens: ['home', 'workflow'],
  },
  {
    id: 'send-now',
    key: `ctrl+${ENTER_KEY}`,
    description:
      'In a live or paused run that takes corrections, accept a highlighted suggestion. With suggestions closed, send the draft.',
    screens: ['workflow'],
    inputModes: ['normal'],
    requiresKeyboardProtocol: true,
  },
  {
    id: 'paste-image',
    key: 'ctrl+v',
    description: 'Paste an image on macOS in a writable draft if the PLAN seat supports images.',
    screens: ['home', 'workflow'],
  },
  {
    id: 'file-reference',
    key: '@',
    description: 'Type @ at the start of a word in a writable draft to find project files.',
    screens: ['home', 'workflow'],
    inputModes: ['normal'],
  },
  { id: 'toggle-diff', key: 'ctrl+d', description: 'Show or hide details', screens: ['workflow'] },
  {
    id: 'scroll',
    key: `${SCROLL_KEYS[WORKFLOW_LINE_KEYS].both}, ${PAGE_PAIR}, home/end`,
    description: 'Scroll the transcript. /scroll top|bottom',
    screens: ['workflow'],
  },
  {
    id: 'review-edit',
    key: 'ctrl+e',
    description: 'Open editor in review mode only',
    screens: ['workflow'],
    inputModes: ['review'],
  },
  {
    id: 'activity',
    key: 'ctrl+o',
    description: ACTIVITY_DESCRIPTION,
    screens: ['workflow'],
    inputModes: ['normal'],
  },
] as const satisfies readonly ShortcutInfo[];

export type ShortcutId = (typeof SHORTCUTS)[number]['id'];

export function getShortcutKey(id: string): string | null {
  return SHORTCUTS.find((s) => s.id === id)?.key ?? null;
}

function shortcutAvailable(shortcut: ShortcutInfo, context: ShortcutContext): boolean {
  return (
    shortcut.screens.includes(context.screen) &&
    (shortcut.inputModes === undefined ||
      (context.inputMode !== undefined && shortcut.inputModes.includes(context.inputMode))) &&
    (!shortcut.requiresKeyboardProtocol || context.keyboardActive)
  );
}

export function getAvailableShortcutKey(
  id: ShortcutId | null | undefined,
  context: ShortcutContext,
): string | null {
  return (
    SHORTCUTS.find((shortcut) => shortcut.id === id && shortcutAvailable(shortcut, context))?.key ??
    null
  );
}

export function getShortcutsForScreen(
  screen: Screen,
  {
    inputMode,
    keyboardActive = false,
    preparationDetails = false,
  }: {
    inputMode?: InputMode | undefined;
    keyboardActive?: boolean;
    preparationDetails?: boolean;
  } = {},
): ShortcutInfo[] {
  const context = { screen, inputMode, keyboardActive };
  return SHORTCUTS.filter((shortcut) => {
    if (shortcut.id === 'preparation-details' && !preparationDetails) return false;
    if (shortcut.id === 'toggle-diff' && preparationDetails) return false;
    return shortcutAvailable(shortcut, context);
  });
}
