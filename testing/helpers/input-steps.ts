import { hitTopmostZone } from '../../src/lib/terminal/mouse-zones.js';
import { flushEffects, type RenderFeatureResult, type RenderViewport } from './ink.js';

/** The bytes of a key, a click on the zone with this id, or one wheel step down on it. */
export type InputStep = string | { click: string } | { wheel: string };

const ESC = '\u001B';

function pointOf(viewport: RenderViewport, id: string): { x: number; y: number } {
  for (let y = 1; y <= viewport.rows; y++) {
    for (let x = 1; x <= viewport.cols; x++) {
      if (hitTopmostZone(x, y)?.id === id) return { x, y };
    }
  }
  throw new Error(`no zone ${id}`);
}

/** The bytes a terminal sends for `step`, at the point of its zone in the frame on screen now. */
export function stepBytes(viewport: RenderViewport, step: InputStep): string {
  if (typeof step === 'string') return step;
  if ('click' in step) {
    const { x, y } = pointOf(viewport, step.click);
    return `${ESC}[<0;${x};${y}M${ESC}[<0;${x};${y}m`;
  }
  const { x, y } = pointOf(viewport, step.wheel);
  return `${ESC}[<65;${x};${y}M`;
}

/**
 * `steady` lets the app take each step before the next one is read. `burst` takes the point of
 * each click and wheel step from the frame at the start and writes each step as its own read
 * before the app takes any of them.
 */
export async function deliverSteps(
  ui: RenderFeatureResult,
  viewport: RenderViewport,
  steps: InputStep[],
  delivery: 'steady' | 'burst',
): Promise<void> {
  if (delivery === 'steady') {
    for (const step of steps) {
      ui.stdin.write(stepBytes(viewport, step));
      await flushEffects();
    }
    return;
  }
  const reads = steps.map((step) => stepBytes(viewport, step));
  for (const [index, read] of reads.entries()) {
    ui.stdin.write(read);
    // A lone Esc that the next read reaches within the hold is Alt and that key.
    if (steps[index] === ESC) await flushEffects();
  }
  await flushEffects();
}
