import { expect, it, vi } from 'vitest';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import {
  APPLY_RECHECK_NOTICE,
  applyRecheckHistory,
  FIRST_RAIL_BRIEF,
  unevenRailHistory,
} from '#testing/helpers/events/rail-stage-click.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

type Fixture = Awaited<ReturnType<typeof mountShowDiffEditor>>;

async function reopenRun(fixture: Fixture, events: EngineEvent[]): Promise<void> {
  const { child, projectDir, sessionId, waitForText } = fixture;
  for (const event of events) appendEngineEvent({ projectDir, sessionId }, event);
  await waitForText('Describe your feature');
  child.write('/sessions');
  await waitForText('Browse past sessions');
  child.write(PTY_SUBMIT_INPUT);
  await waitForText('Sessions · 1');
  child.write(PTY_SUBMIT_INPUT);
  await waitForText('Ready to apply');
}

function clickRailStage({ child, screen }: Fixture, stage: 'Plan' | 'Build' | 'Apply'): void {
  const col = (screen().split('\n')[0]?.indexOf(stage) ?? -1) + 1;
  expect(col, screen()).toBeGreaterThan(0);
  child.write(`\x1b[<0;${col};1M\x1b[<0;${col};1m`);
}

it('clicks BUILD and sees its first brief in an uneven run', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 24 },
  });
  const { screen, waitForText } = fixture;
  try {
    await reopenRun(fixture, unevenRailHistory('review'));
    await waitForText('Second review item 22');

    expect(screen()).not.toContain(FIRST_RAIL_BRIEF);
    clickRailStage(fixture, 'Build');

    await vi.waitFor(() => {
      const lines = screen().split('\n');
      const transcript = lines.findIndex((line) => line.includes('lines above'));
      expect(transcript, screen()).toBeGreaterThanOrEqual(0);
      expect(lines[transcript + 1], screen()).toContain(FIRST_RAIL_BRIEF);
    });
  } finally {
    await fixture.unmount();
  }
});

it('clicks Apply and returns to its recheck in a reopened REVIEW None run', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 24 },
  });
  const { projectDir, sessionId, screen, waitForText } = fixture;
  try {
    const ref = { projectDir, sessionId };
    const saved = loadState(ref);
    if (saved === null) throw new Error('Expected a saved run');
    saveState(ref, { ...saved, reviewStatus: 'none' });

    await reopenRun(fixture, applyRecheckHistory());
    await waitForText(APPLY_RECHECK_NOTICE);
    clickRailStage(fixture, 'Plan');
    await waitForText('Plan item 1');
    expect(screen()).not.toContain(APPLY_RECHECK_NOTICE);

    clickRailStage(fixture, 'Apply');

    await vi.waitFor(() => expect(screen()).toContain(APPLY_RECHECK_NOTICE));
  } finally {
    await fixture.unmount();
  }
});

it('keys, wheel and stage click follow the visible frame after resize', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 132, rows: 30 },
  });
  const { child, terminal, screen, waitForText } = fixture;
  const linesAbove = () => Number(screen().match(/(\d+) lines above/u)?.[1]);
  try {
    await reopenRun(fixture, unevenRailHistory('review'));
    await waitForText('Second review item 22');

    const initialAbove = await vi.waitFor(() => {
      const count = linesAbove();
      expect(count).toBeGreaterThan(0);
      return count;
    });
    terminal.resize(120, 24);
    if (!('resize' in child) || typeof child.resize !== 'function') {
      throw new Error('Expected a resizable PTY');
    }
    child.resize(120, 24);
    await expect.poll(linesAbove).toBeGreaterThan(initialAbove);
    child.write('\x1b[H');
    await waitForText('Plan item 1');
    child.write('\x1b[<65;2;5M\x1b[<65;2;5M');
    await expect.poll(linesAbove).toBe(2);
    clickRailStage(fixture, 'Build');

    await vi.waitFor(() => {
      const lines = screen().split('\n');
      const divider = lines.findIndex((line) => line.includes('lines above'));
      expect(divider).toBeGreaterThanOrEqual(0);
      expect(lines[divider + 1], screen()).toContain(FIRST_RAIL_BRIEF);
    });
  } finally {
    await fixture.unmount();
  }
});
