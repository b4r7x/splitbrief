import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from '../helpers/built-cli-terminal.js';
import { createStopContinueFixture, endImplementerHold } from '../helpers/stop-continue-fixture.js';
import { stripTerminalControls } from '../../../src/utils/display-text/sanitize.js';
import { findVisualScenario } from '../../visual/catalog.js';
import { viewport } from '../../visual/contracts/geometry.js';
import { mountGalleryScenario } from '../../visual/gallery/mount.js';
import { requireCheckpoint } from '../../visual/locators/scenario-locators.js';

const solid = (value: string): string => value.replace(/[\s│▌█░]+/gu, '');

it('the stop sheet at 40x12 names the actions and words it hides', async () => {
  const scenario = findVisualScenario('workflow-stop-sheet-short');
  if (scenario === undefined) throw new Error('Missing short stop sheet scenario.');
  const handle = await mountGalleryScenario({
    scenario,
    checkpoint: requireCheckpoint(scenario),
    viewport: viewport({ cols: 40, rows: 12 }),
  });
  try {
    const lines = stripTerminalControls(await handle.waitForCheckpoint(), {
      preserveLineBreaks: true,
    }).split('\n');
    const footer = lines.findLastIndex((line) => /^─{2,}$/u.test(line.trim()));
    const composer = lines.findIndex((line, index) => index > footer && /^\s*╭/u.test(line));
    const sheet = lines.slice(footer + 1, composer);
    const shown = solid(sheet.join(''));
    const marked = sheet.some((row) => /[↑↓] more/u.test(row));
    expect(sheet.join('\n')).toMatch(/▌ Stop now/u);
    expect(
      shown.includes(solid('End run')) || marked,
      `End run is hidden and no ↓ more names it:\n${sheet.join('\n')}`,
    ).toBe(true);
    expect(
      shown.includes(solid('stop execution; keep partial changes')) || marked,
      `the selected Stop now loses words with no mark:\n${sheet.join('\n')}`,
    ).toBe(true);
  } finally {
    await handle.unmount();
  }
});

/** Opens the stop sheet in the built CLI over a running brief and waits until `check` passes. */
async function openStopSheet(
  viewport: { cols: number; rows: number },
  check: (frame: string) => void,
): Promise<void> {
  const fixture = createStopContinueFixture(undefined, { isolation: 'none', builtCli: true });
  const env = safeChildEnvironment(fixture.tmpDir);
  const offline = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
  try {
    await trustDeclaredRunners({
      projectDir: fixture.projectDir,
      config: loadConfig(fixture.projectDir).config,
      pathEnv: env.PATH ?? '',
      stateDir: join(fixture.tmpDir, '.splitbrief', 'trust'),
    });
    await withBuiltCliTerminal(
      {
        viewport,
        requirement: 'required',
        argv: [
          '--import',
          offline,
          'dist/cli.js',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          fixture.projectDir,
        ],
        env: { ...env, XDG_STATE_HOME: fixture.stateHome },
      },
      async (child, screen) => {
        await vi.waitFor(() => expect(existsSync(fixture.markerPath), screen()).toBe(true), {
          timeout: 75_000,
        });
        child.write('\x1b');
        await vi.waitFor(() => check(screen()), { timeout: 10_000 });
      },
    );
  } finally {
    await endImplementerHold(fixture);
    cleanupTempDir(fixture.tmpDir);
  }
}

it('keeps the selected stop action and its scroll mark in the built CLI at 40x12', () =>
  openStopSheet({ cols: 40, rows: 12 }, (frame) => {
    expect(frame, frame).toMatch(/▌ Stop now/u);
    expect(solid(frame), frame).toContain(solid('stop execution; keep partial changes'));
    expect(frame, frame).toContain('↓ more');
  }));

it('fills the row under End run with the keys in the built CLI at 80x12', () =>
  openStopSheet({ cols: 80, rows: 12 }, (frame) => {
    const lines = frame.split('\n');
    const endRun = lines.findIndex((line) => line.includes('End run'));
    const composer = lines.findIndex((line, index) => index > endRun && /^\s*╭/u.test(line));
    expect(endRun, frame).toBeGreaterThan(0);
    expect(composer, frame).toBeGreaterThan(endRun);
    expect(
      lines.slice(endRun + 1, composer).filter((line) => line.trim() === ''),
      frame,
    ).toEqual([]);
    expect(lines[composer - 1]?.trim(), frame).toBe('↑↓ select · ⏎ confirm · esc stop · tab close');
  }));
