import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { composerBoxRows } from '#testing/helpers/composer-box.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import {
  createStopContinueFixture,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

// The last row of the crew block: a Home that lays out for a shorter composer cuts it first.
const CREW_LINE = 'seats: /crew';
const TYPING_GAP_MS = 150;

let fixture: StopContinueFixture | undefined;

afterEach(() => {
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

it('keeps the whole of Home in every frame while the draft wraps to six rows on a short terminal', async () => {
  const target = createStopContinueFixture(() => '', { isolation: 'none' });
  fixture = target;
  const home = join(target.tmpDir, 'home');
  mkdirSync(home);
  let frames: readonly string[] = [];
  await withBuiltCliTerminal(
    {
      viewport: { cols: 80, rows: 16 },
      requirement: 'required',
      argv: ['dist/cli.js', '--project', target.projectDir],
      env: { ...safeChildEnvironment(home), XDG_STATE_HOME: target.stateHome },
    },
    async (child, screen, _buffer, until, onFrame) => {
      const waitFor = (check: () => void) => until(check, { timeout: 30_000 });
      await waitFor(() => {
        expect(screen()).toContain('Describe your feature');
        expect(screen()).toContain(CREW_LINE);
      });
      const painted: string[] = [];
      onFrame((shown) => painted.push(shown));
      // Each word is one key read, typed slower than one paint, so each wrap paints its own
      // frames.
      for (let index = 0; composerBoxRows(screen()) < 6; index += 1) {
        await delay(TYPING_GAP_MS);
        const word = `w${String(index).padStart(2, '0')} `;
        child.write(word);
        await waitFor(() => expect(screen()).toContain(word.trim()));
      }
      await waitFor(() => expect(screen()).toContain(CREW_LINE));
      frames = [...painted];
    },
  );

  expect(frames.length).toBeGreaterThan(0);
  expect(frames.filter((frame) => !frame.includes(CREW_LINE))).toEqual([]);
});
