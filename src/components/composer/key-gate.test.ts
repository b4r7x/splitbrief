import { describe, expect, it } from 'vitest';
import { makeKey } from '#testing/helpers/factories/key.js';
import { type ComposerKeyState, gateComposerKey } from './key-gate.js';

const STATE: ComposerKeyState = {
  mode: 'normal',
  hasSendNow: true,
  runActive: true,
  hasTab: true,
  completionOpen: false,
};

describe('gateComposerKey', () => {
  it.each([
    {
      name: 'ctrl+⏎ sends now while a run is live',
      input: '',
      key: makeKey({ return: true, ctrl: true }),
      state: {},
      expected: 'send-now',
    },
    {
      name: 'ctrl+⏎ is input when no run is live',
      input: '',
      key: makeKey({ return: true, ctrl: true }),
      state: { runActive: false },
      expected: 'input',
    },
    {
      name: 'ctrl+⏎ is input when the screen takes no send now',
      input: '',
      key: makeKey({ return: true, ctrl: true }),
      state: { hasSendNow: false },
      expected: 'input',
    },
    {
      name: 'ctrl+⏎ is input in an answer',
      input: '',
      key: makeKey({ return: true, ctrl: true }),
      state: { mode: 'question' as const },
      expected: 'input',
    },
    {
      name: 'Tab goes to the screen',
      input: '',
      key: makeKey({ tab: true }),
      state: {},
      expected: 'tab',
    },
    {
      name: 'shift+Tab goes to the screen',
      input: '',
      key: makeKey({ tab: true, shift: true }),
      state: {},
      expected: 'tab',
    },
    {
      name: 'an open list keeps Tab',
      input: '',
      key: makeKey({ tab: true }),
      state: { completionOpen: true },
      expected: 'input',
    },
    {
      name: 'Tab is input when the screen takes no Tab',
      input: '',
      key: makeKey({ tab: true }),
      state: { hasTab: false },
      expected: 'input',
    },
    {
      name: 'ctrl+v pastes an image',
      input: 'v',
      key: makeKey({ ctrl: true }),
      state: {},
      expected: 'paste-image',
    },
    {
      name: 'an arrow goes to the input',
      input: '',
      key: makeKey({ upArrow: true }),
      state: {},
      expected: 'input',
    },
    { name: 'a letter is input', input: 'a', key: makeKey(), state: {}, expected: 'input' },
  ])('$name', ({ input, key, state, expected }) => {
    expect(gateComposerKey(input, key, { ...STATE, ...state })).toBe(expected);
  });
});
