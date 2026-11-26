import { afterEach, describe, expect, it } from 'vitest';
import { findVisualScenario } from './catalog.js';
import { mountGalleryScenario, type GalleryCaptureHandle } from './gallery/mount.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects } from '#testing/helpers/ink.js';

const SHIFT_DOWN = '\u001b[1;2B';
const END = '\u001b[F';
const REMAINING = /↓ (\d+) more/;

let handle: GalleryCaptureHandle | undefined;

afterEach(async () => {
  await handle?.unmount();
  handle = undefined;
});

function footerRow(frame: string): string {
  return (
    frame
      .split('\n')
      .find((row) => REMAINING.test(row))
      ?.trim() ?? ''
  );
}

function remaining(frame: string): string | undefined {
  return REMAINING.exec(footerRow(frame))?.[1];
}

describe('the long review document scenario', () => {
  it.each([
    { key: 'shift+↓', named: 'shift+↓ scroll', input: SHIFT_DOWN },
    { key: 'end', named: 'end bottom', input: END },
  ])('names $key in its footer only when $key moves the document', async ({ named, input }) => {
    const scenario = findVisualScenario('workflow-review-long');
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports.find((size) => size.cols === 120 && size.rows === 40);
    if (!scenario || !checkpoint || !viewport)
      throw new Error('Missing workflow-review-long 120x40');
    handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    const before = stripAnsiStyles(await handle.waitForCheckpoint());
    const footer = footerRow(before);
    expect(remaining(before)).toBeDefined();

    handle.stdin.write(input);
    await flushEffects();
    const moved = remaining(stripAnsiStyles(handle.lastFrame() ?? '')) !== remaining(before);

    expect(moved, `the footer reads "${footer}"; the key moved the document: ${moved}`).toBe(
      footer.includes(named),
    );
  });
});
