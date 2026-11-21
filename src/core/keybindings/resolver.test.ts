import { describe, expect, it } from 'vitest';
import type { OverlayType, Screen, InputMode } from '../navigation/types.js';
import { normalizeKeySignature, type KeyLike } from './normalize.js';
import { resolveKeyOwner, type FocusedKeySurface, type KeyOwner } from './resolver.js';

interface MatrixCase {
  name: string;
  input: string;
  key: KeyLike;
  screen?: Screen | undefined;
  inputMode?: InputMode | undefined;
  focus?: FocusedKeySurface | undefined;
  overlay?: OverlayType | undefined;
  composerFocus?: boolean | undefined;
  expected: KeyOwner['owner'] | null;
  action?: KeyOwner['action'] | undefined;
}

function ownerFor(testCase: MatrixCase): KeyOwner | null {
  return resolveKeyOwner({
    screen: testCase.screen ?? 'workflow',
    inputMode: testCase.inputMode ?? 'normal',
    focus: testCase.focus ?? 'workflow',
    overlay: testCase.overlay ?? 'none',
    composerFocus: testCase.composerFocus ?? false,
    key: normalizeKeySignature({ input: testCase.input, key: testCase.key }),
  });
}

describe('resolveKeyOwner', () => {
  it.each<MatrixCase>([
    {
      name: 'Ctrl+O owns the last fold in normal workflow',
      input: 'o',
      key: { ctrl: true },
      composerFocus: true,
      expected: 'workflow',
      action: 'toggle-activity',
    },
    {
      name: 'Ctrl+A belongs to the text field',
      input: 'a',
      key: { ctrl: true },
      composerFocus: true,
      expected: 'text-editing',
      action: 'move-line-start',
    },
    {
      name: 'workflow Ctrl+O stays with the covering editor',
      input: 'o',
      key: { ctrl: true },
      overlay: 'editor',
      composerFocus: true,
      expected: null,
    },
    {
      name: 'review Ctrl+O leaves workflow folds alone',
      input: 'o',
      key: { ctrl: true },
      inputMode: 'review',
      expected: null,
    },
    {
      name: 'workflow Ctrl+E has no sidebar shortcut',
      input: 'e',
      key: { ctrl: true },
      expected: null,
    },
    {
      name: 'composer editing chord routes to text-editing owner',
      input: 'e',
      key: { ctrl: true },
      composerFocus: true,
      expected: 'text-editing',
      action: 'move-line-end',
    },
    {
      name: 'workflow Alt+O is not an activity shortcut',
      input: 'o',
      key: { meta: true },
      composerFocus: true,
      expected: null,
    },
    {
      name: 'workflow Meta+O is not an activity shortcut',
      input: 'o',
      key: { super: true },
      composerFocus: true,
      expected: null,
    },
    {
      name: 'workflow Ctrl+D',
      input: 'd',
      key: { ctrl: true },
      expected: 'workflow',
      action: 'toggle-diff',
    },
    {
      name: 'review PageDown',
      input: '',
      key: { pageDown: true },
      inputMode: 'review',
      focus: 'review',
      expected: 'review',
      action: 'scroll',
    },
    {
      name: 'workflow Shift+Down',
      input: '',
      key: { shift: true, downArrow: true },
      expected: 'conversation-scroll',
      action: 'scroll',
    },
    {
      name: 'question PageUp',
      input: '',
      key: { pageUp: true },
      inputMode: 'question',
      composerFocus: true,
      expected: 'conversation-scroll',
      action: 'scroll',
    },
    {
      name: 'question Shift+Down',
      input: '',
      key: { shift: true, downArrow: true },
      inputMode: 'question',
      composerFocus: true,
      expected: 'conversation-scroll',
      action: 'scroll',
    },
    {
      name: 'question Ctrl+B keeps moving the answer cursor',
      input: 'b',
      key: { ctrl: true },
      inputMode: 'question',
      composerFocus: true,
      expected: 'text-editing',
      action: 'move-char-backward',
    },
    {
      name: 'question Ctrl+D does not toggle diff',
      input: 'd',
      key: { ctrl: true },
      inputMode: 'question',
      composerFocus: true,
      expected: null,
    },
    {
      name: 'review Shift+Down outside the review surface',
      input: '',
      key: { shift: true, downArrow: true },
      inputMode: 'review',
      focus: 'workflow',
      expected: null,
    },
    {
      name: 'overlay escape',
      input: '',
      key: { escape: true },
      overlay: 'settings',
      expected: 'overlay',
      action: 'close',
    },
    {
      name: 'plain composer text',
      input: 'x',
      key: {},
      composerFocus: true,
      expected: null,
    },
  ])('$name has one owner', (testCase) => {
    const owner = ownerFor(testCase);
    expect(owner?.owner ?? null).toBe(testCase.expected);
    if (testCase.action !== undefined) expect(owner?.action).toBe(testCase.action);
  });
});
