import { describe, expect, it } from 'vitest';
import { computeCompletionCap } from './layout.js';

describe('computeCompletionCap', () => {
  it.each([21, 50])('caps at 8 for a %i-row terminal', (rows) => {
    expect(computeCompletionCap(rows, 1)).toBe(8);
  });

  it('floors at 3 for a tiny terminal', () => {
    expect(computeCompletionCap(10, 1)).toBe(3);
  });

  it('shrinks below hard cap on medium terminals with multi-line input', () => {
    expect(computeCompletionCap(18, 4)).toBe(3);
  });
});
