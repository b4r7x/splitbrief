import { describe, expect, it } from 'vitest';
import { departureStore } from '../../src/stores/workflow/departure.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { listVisualScenarios } from './catalog.js';
import { formatViewport } from './contracts/geometry.js';
import { workflowFixtureProjectionFor } from './fixtures/workflow/registry.js';
import { mountGalleryScenario } from './gallery/mount.js';

// The at-rest legend shows on a run at rest, and on a live run while this process's Apply writes.
const frames = listVisualScenarios().flatMap((scenario) =>
  scenario.checkpoints
    .filter(
      (checkpoint) =>
        workflowFixtureProjectionFor(scenario.id, checkpoint.id)?.atRest !== undefined ||
        scenario.id.startsWith('workflow-live-applying'),
    )
    .flatMap((checkpoint) =>
      scenario.viewports.map(
        (viewport) =>
          [
            `${scenario.id}/${checkpoint.id} ${formatViewport(viewport)}`,
            { scenario, checkpoint, viewport },
          ] as const,
      ),
    ),
);

const met = { home: 0, quit: 0, offered: 0 };

describe('the at-rest legend offers esc home only while no departure waits', () => {
  it.each(frames)('%s', async (_label, { scenario, checkpoint, viewport }) => {
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripTerminalControls(await handle.waitForCheckpoint(), {
        preserveLineBreaks: true,
      });
      const queued = departureStore.get()?.kind;
      if (queued !== undefined) met[queued] += 1;
      if (frame.includes('esc home')) met.offered += 1;
      if (queued !== undefined) expect(frame).not.toContain('esc home');
    } finally {
      await handle.unmount();
    }
  });

  it('meets a queued home, a queued quit and a legend that offers esc home', () => {
    expect(met.home).toBeGreaterThan(0);
    expect(met.quit).toBeGreaterThan(0);
    expect(met.offered).toBeGreaterThan(0);
  });
});
