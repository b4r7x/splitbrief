import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withTempDir } from './temp-dir.js';
import { writeTimersAtMarkerPreload } from './timers-at-marker.js';

function runChild(preload: string, script: string): string {
  return execFileSync(process.execPath, ['--import', preload, '-e', script], { encoding: 'utf8' });
}

describe('writeTimersAtMarkerPreload', () => {
  it('fires the pending timers of the delay at the marker and leaves every other timer on the real clock', async () => {
    await withTempDir('timers-at-marker', async (dir) => {
      const marker = join(dir, 'marker');
      const preload = writeTimersAtMarkerPreload(dir, { delayMs: 60_000, marker });

      const stdout = runChild(
        preload,
        `const log = (name) => () => process.stdout.write(name + '\\n');
setTimeout(log('short'), 50);
setTimeout(() => {
  log('long')();
  setTimeout(log('armed after the marker'), 60_000).unref();
}, 60_000).unref();
setTimeout(log('one second less'), 59_001).unref();
setTimeout(log('below the delay'), 59_000).unref();
setTimeout(log('above the delay'), 60_001).unref();
require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');`,
      );

      expect(stdout).toBe('long\none second less\nshort\n');
    });
  });

  it('does not fire a timer of the delay again at the marker after the real clock fired it', async () => {
    await withTempDir('timers-at-marker', async (dir) => {
      const marker = join(dir, 'marker');
      const preload = writeTimersAtMarkerPreload(dir, { delayMs: 1_100, marker });

      const stdout = runChild(
        preload,
        `setTimeout(() => {
  process.stdout.write('fired\\n');
  require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');
  setTimeout(() => process.stdout.write('end\\n'), 50);
}, 150);`,
      );

      expect(stdout).toBe('fired\nend\n');
    });
  });
});
