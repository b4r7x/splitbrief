import { afterEach, expect, it, vi } from 'vitest';
import { terminalSequences } from '../../lib/terminal/control.js';
import * as storeFactory from '../../stores/create.js';
import { createEditorOutput } from './editor-output.js';

afterEach(() => vi.restoreAllMocks());

it('reuses the terminal capability store across output mounts', () => {
  const createStore = vi.spyOn(storeFactory, 'createStore');
  const first = createEditorOutput(process.stdout);
  const second = createEditorOutput(process.stdout);
  first.close();
  second.close();
  expect(createStore).not.toHaveBeenCalled();
});

it('holds back TUI frames during editor handover without holding back editor output', () => {
  const written: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const output = createEditorOutput(process.stdout);
  output.stdout.write('TUI before');
  output.suspend();
  const flushed = vi.fn();
  expect(output.stdout.write('queued TUI frame', flushed)).toBe(true);
  expect(flushed).toHaveBeenCalled();
  process.stdout.write('editor return instruction');
  output.resume();
  output.stdout.write('TUI after', 'utf8');
  expect(written).toEqual(['TUI before', 'editor return instruction', 'TUI after']);
});

it('lets only the keyboard-mode pop through once closed, and nothing when an editor holds the terminal', () => {
  const written: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  const closed = createEditorOutput(process.stdout);
  closed.close();
  closed.stdout.write('final frame');
  closed.stdout.write(terminalSequences.popKittyKeyboard);
  const handedOver = createEditorOutput(process.stdout);
  handedOver.suspend();
  handedOver.close();
  handedOver.stdout.write(terminalSequences.popKittyKeyboard);
  expect(written).toEqual([terminalSequences.popKittyKeyboard]);
});

it('remembers the keyboard mode Ink pushed until Ink pops it', () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const output = createEditorOutput(process.stdout);
  expect(output.keyboardPush()).toBeUndefined();
  output.stdout.write('\u001b[?u');
  expect(output.keyboardPush()).toBeUndefined();
  output.stdout.write('\u001b[>1u');
  expect(output.keyboardPush()).toBe('\u001b[>1u');
  expect(createEditorOutput(process.stdout).keyboardPush()).toBeUndefined();
  output.stdout.write('frame');
  expect(output.keyboardPush()).toBe('\u001b[>1u');
  output.stdout.write(terminalSequences.popKittyKeyboard);
  expect(output.keyboardPush()).toBeUndefined();
});

it.each(['open', 'suspended'] as const)(
  'discards a keyboard push after closing an %s output',
  (status) => {
    const createStore = vi.spyOn(storeFactory, 'createStore');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const output = createEditorOutput(process.stdout);
    if (status === 'suspended') output.suspend();
    output.close();
    output.stdout.write('\u001b[>1u');
    expect(write).not.toHaveBeenCalled();
    expect(output.keyboardPush()).toBeUndefined();
    expect(createStore).not.toHaveBeenCalled();
  },
);

it('keeps resize events on the source terminal while Ink uses the wrapped output', () => {
  const output = createEditorOutput(process.stdout);
  const resized = vi.fn();
  output.stdout.on('resize', resized);
  try {
    process.stdout.emit('resize');
    expect(resized).toHaveBeenCalledOnce();
  } finally {
    output.stdout.off('resize', resized);
  }
});
