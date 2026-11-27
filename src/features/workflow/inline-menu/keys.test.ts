import { describe, expect, it } from 'vitest';
import { inlineMenuKeys, inlineMenuLegend } from './keys.js';

function legend(rowCount: number) {
  const keys = inlineMenuKeys({ focused: true, rowCount, listRows: rowCount });
  return { live: keys.select.live, text: inlineMenuLegend(keys).map((segment) => segment.text) };
}

describe('inlineMenuKeys', () => {
  it('names and reads ↑↓ only while the menu holds more than one row', () => {
    expect(legend(1)).toEqual({ live: false, text: ['⏎ confirm'] });
    expect(legend(2)).toEqual({ live: true, text: ['↑↓ select', '⏎ confirm'] });
  });
});
