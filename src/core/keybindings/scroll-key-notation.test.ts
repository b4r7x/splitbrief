import { describe, expect, it } from 'vitest';
import { scrollHint } from '../../components/key-legend.js';
import { getShortcutsForScreen } from './registry.js';
import { WORKFLOW_LINE_KEYS } from './scroll.js';

describe('the transcript scroll keys', () => {
  it('read the same in the Help list as in the legends', () => {
    const legend = scrollHint(WORKFLOW_LINE_KEYS, { up: true, down: true })?.key;
    const help = getShortcutsForScreen('workflow').find((shortcut) => shortcut.id === 'scroll');

    expect(help?.key.split(', ')[0]).toBe(legend);
  });
});
