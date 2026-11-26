import { afterEach, beforeEach, expect, it, onTestFinished } from 'vitest';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { FeedbackDetailsOverlay } from './feedback-details.js';

const DOWN = '\u001b[B';
const END = '\u001b[F';
const LONG = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join('\n');

beforeEach(() => {
  resetAllStores();
  terminalSizeStore.__testReset({ cols: 80, rows: 16, isSmall: false });
});

afterEach(() => {
  resetAllStores();
});

it.each([
  { state: 'the whole notice fits', message: 'Run lock held', keys: [], legend: 'esc close' },
  { state: 'the notice starts', message: LONG, keys: [], legend: '↓ scroll · esc close' },
  { state: 'the notice is mid-way', message: LONG, keys: [DOWN], legend: '↑↓ scroll · esc close' },
  { state: 'the notice ends', message: LONG, keys: [END], legend: '↑ scroll · esc close' },
] as const)('names only the scroll keys that move the notice when $state', async (row) => {
  overlayStore.open('feedback-details', row.message);
  const ui = renderFeature(<FeedbackDetailsOverlay />, { cols: 80, rows: 16 });
  onTestFinished(ui.unmount);
  await flushEffects();
  for (const key of row.keys) {
    ui.stdin.write(key);
    await flushEffects();
  }
  const legend = ui
    .lastFrame()
    .split('\n')
    .find((line) => line.includes('esc close'));
  expect(legend?.replace(/[│|]/gu, '').trim()).toBe(row.legend);
});
