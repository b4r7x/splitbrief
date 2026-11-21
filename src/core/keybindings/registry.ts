import { ALL_SCREENS } from '../navigation/types.js';
import type { InputMode, Screen } from '../navigation/types.js';

interface ShortcutInfo {
  id: string;
  key: string;
  description: string;
  screens: readonly Screen[];
  inputModes?: readonly InputMode[] | undefined;
}

export const ACTIVITY_DESCRIPTION = 'Expand or collapse the last folded rows';

const SHORTCUTS: ShortcutInfo[] = [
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
  { id: 'command-palette', key: 'ctrl+k', description: 'Command palette', screens: ALL_SCREENS },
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
  { id: 'settings', key: 'ctrl+,', description: 'Settings', screens: ALL_SCREENS },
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
  { id: 'toggle-diff', key: 'ctrl+d', description: 'Show or hide details', screens: ['workflow'] },
  {
    id: 'scroll',
    key: 'shift+↑/↓, pgup/pgdn, home/end',
    description: 'Scroll; PageUp/PageDown; /scroll top|bottom',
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
];

export function getShortcutKey(id: string): string | null {
  return SHORTCUTS.find((s) => s.id === id)?.key ?? null;
}

export function getShortcutsForScreen(
  screen: Screen,
  opts: { inputMode?: InputMode | undefined; preparationDetails?: boolean } = {},
): ShortcutInfo[] {
  return SHORTCUTS.filter((shortcut) => {
    if (!shortcut.screens.includes(screen)) return false;
    if (shortcut.id === 'preparation-details') return opts.preparationDetails === true;
    if (shortcut.id === 'toggle-diff' && opts.preparationDetails) return false;
    if (shortcut.inputModes === undefined) return true;
    return opts.inputMode !== undefined && shortcut.inputModes.includes(opts.inputMode);
  });
}
