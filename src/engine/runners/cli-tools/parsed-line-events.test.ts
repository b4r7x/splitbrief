import { expect, it } from 'vitest';
import { parsedLineEvents } from './parsed-line-events.js';

it('defaults text with no channel to assistant', () => {
  expect(parsedLineEvents({ text: 'final answer' })).toEqual([
    { type: 'text', channel: 'assistant', text: 'final answer' },
  ]);
});
