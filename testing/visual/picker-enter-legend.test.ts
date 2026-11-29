import { describe, expect, it, vi } from 'vitest';
import { FALLBACK_PICKER_OVERLAYS, SEAT_PICKER_OVERLAYS } from '../../src/core/navigation/types.js';
import { glyph } from '../../src/lib/glyphs.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { includes } from '../../src/utils/type-guards.js';
import { listVisualScenarios } from './catalog.js';
import { formatViewport } from './contracts/geometry.js';
import { type GalleryCaptureHandle, mountGalleryScenario } from './gallery/mount.js';

const PICKER_OVERLAYS = [...SEAT_PICKER_OVERLAYS, ...FALLBACK_PICKER_OVERLAYS];

const frames = listVisualScenarios()
  .filter(
    (scenario) =>
      scenario.surface.kind === 'overlay' && includes(PICKER_OVERLAYS, scenario.surface.overlay),
  )
  .flatMap((scenario) =>
    scenario.checkpoints.flatMap((checkpoint) =>
      scenario.viewports.map(
        (viewport) =>
          [
            `${scenario.id}/${checkpoint.id} ${formatViewport(viewport)}`,
            { scenario, checkpoint, viewport },
          ] as const,
      ),
    ),
  );

type Frame = (typeof frames)[number][1];
type Column = 'Tools' | 'Models';

const frameOf = (handle: GalleryCaptureHandle) =>
  stripTerminalControls(handle.lastFrame() ?? '', { preserveLineBreaks: true });

/** A query that no tool and no model matches: the first frame that shows it has run every key before it. */
const PROBE = 'zqxj';

async function typeProbe(handle: GalleryCaptureHandle): Promise<string> {
  handle.stdin.write(PROBE);
  await vi.waitFor(() => expect(frameOf(handle)).toContain(PROBE));
  return frameOf(handle);
}

async function probeAlone(frame: Frame): Promise<string> {
  const handle = await mountGalleryScenario(frame);
  try {
    await handle.waitForCheckpoint();
    return await typeProbe(handle);
  } finally {
    await handle.unmount();
  }
}

/** The column whose filter row carries the prompt mark under its label: the one that holds the keys. */
function focusedColumn(frame: string): Column | undefined {
  const lines = frame.split('\n');
  for (const [row, line] of lines.entries()) {
    for (const label of ['Tools', 'Models'] as const) {
      const at = line.indexOf(`│ ${label}`);
      if (at >= 0 && lines[row + 1]?.startsWith(`│ ${glyph('prompt')}`, at)) return label;
    }
  }
  return undefined;
}

const legendOf = (frame: string) => frame.trimEnd().split('\n').at(-1) ?? '';

const enterKeyOf = (legend: string) =>
  legend
    .split('·')
    .map((part) => part.trim())
    .find((part) => part.startsWith('⏎'));

const met = { twoPaneModels: 0, onePaneModels: 0, toolsNoKey: 0, toolsVerb: 0, modelsColumn: 0 };

describe('the picker legend names ⏎ for what Enter does on the focused row', () => {
  it.each(frames)('%s', async (_label, frame) => {
    const handle = await mountGalleryScenario(frame);
    try {
      await handle.waitForCheckpoint();
      const before = frameOf(handle);
      const focus = focusedColumn(before);
      // A form over the picker holds the keys there, and its legend is its own.
      if (focus === undefined) return;
      const legend = legendOf(before);
      const enterKey = enterKeyOf(legend);
      const lines = before.split('\n');
      const twoPanes = /╭.*╭/.test(
        lines[lines.findIndex((line) => line.includes('│ Tools')) - 1] ?? '',
      );

      handle.stdin.write('\r');
      if (enterKey === undefined) {
        // Enter paints nothing here, so the probe typed right after it marks the frame where it ran.
        await typeProbe(handle);
      } else if (enterKey === '⏎ models') {
        await vi.waitFor(() => expect(focusedColumn(frameOf(handle))).toBe('Models'));
      } else {
        await vi.waitFor(() => expect(frameOf(handle)).not.toBe(before));
      }
      const after = frameOf(handle);

      const movedToModels = focus === 'Tools' && focusedColumn(after) === 'Models';
      expect(movedToModels).toBe(enterKey === '⏎ models');
      // The legend drops ↑↓ before ⏎, so a legend with ↑↓ that names no ⏎ has room for one.
      if (enterKey === undefined && legend.includes('↑↓ select')) {
        await handle.unmount();
        expect(after).toBe(await probeAlone(frame));
      }

      if (focus === 'Models') met.modelsColumn += 1;
      else if (enterKey === '⏎ models') met[twoPanes ? 'twoPaneModels' : 'onePaneModels'] += 1;
      else if (enterKey === undefined) met.toolsNoKey += 1;
      else met.toolsVerb += 1;
    } finally {
      await handle.unmount();
    }
  });

  it('meets ⏎ models in one pane and in two, a tool verb, a tool with no ⏎, and the Models column', () => {
    expect(met.twoPaneModels).toBeGreaterThan(0);
    expect(met.onePaneModels).toBeGreaterThan(0);
    expect(met.toolsVerb).toBeGreaterThan(0);
    expect(met.toolsNoKey).toBeGreaterThan(0);
    expect(met.modelsColumn).toBeGreaterThan(0);
  });
});
