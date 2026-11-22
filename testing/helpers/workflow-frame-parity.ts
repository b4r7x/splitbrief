import { expect, onTestFinished } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { findVisualScenario } from '#testing/visual/catalog.js';
import { viewport } from '#testing/visual/contracts/geometry.js';
import { scenarioId } from '#testing/visual/contracts/identifiers.js';
import { mountGalleryScenario } from '#testing/visual/gallery/mount.js';
import type { MouseEvent } from '../../src/lib/terminal/filtered-stdin/types.js';

export async function mountFrame(id: string, cols: number, rows: number) {
  const scenario = findVisualScenario(scenarioId(id));
  const checkpoint = scenario?.checkpoints[0];
  if (scenario === undefined || checkpoint === undefined) throw new Error(`Missing scenario ${id}`);
  const ui = await mountGalleryScenario({
    scenario,
    checkpoint,
    viewport: viewport({ cols, rows }),
  });
  onTestFinished(() => ui.unmount());
  await ui.waitForCheckpoint();
  return { ...ui, lines: () => stripAnsiStyles(ui.lastFrame() ?? '').split('\n') };
}

export function paintedRow(lines: string[], text: string): number {
  const index = lines.findIndex((line) => line.includes(text));
  expect(index, lines.join('\n')).toBeGreaterThanOrEqual(0);
  return index + 1;
}

export function frameMouse(type: MouseEvent['type'], x: number, y: number): MouseEvent {
  return { type, x, y, button: 0, shift: false, meta: false, ctrl: false };
}
