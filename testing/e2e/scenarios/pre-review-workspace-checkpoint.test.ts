import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { waitForFile } from '#testing/helpers/fake-timers.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  reviewPacketMarkdownPath,
  sessionsRoot,
  snapshotFilesDir,
} from '../../../src/core/paths.js';
import { readManifest } from '../../../src/engine/snapshots/manifest.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

it.each(['--plain', '--json'])(
  'the checkpoint named in the review packet contains the reviewed file (%s)',
  async (format) => {
    const fixture = createStopContinueFixture(
      (projectDir) => {
        const ready = join(dirname(projectDir), 'build-ready');
        const release = join(dirname(projectDir), 'build-release');
        return `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(ready)}, '');
while (!existsSync(${JSON.stringify(release)})) await delay(50);
`;
      },
      { isolation: 'worktree' },
    );
    const restorePath = activateSafeCliShimPath(fixture.tmpDir);
    const ready = join(fixture.tmpDir, 'build-ready');
    const release = join(fixture.tmpDir, 'build-release');
    const { projectDir } = fixture;
    const run = cli(fixture, ['start', 'Add a standalone greeting helper'], {
      json: format === '--json',
      timeoutMs: 75_000,
    });

    try {
      if (!(await waitForFile(ready, run))) {
        const { stderr, stdout } = await run;
        throw new Error(`The CLI exited before BUILD reached the barrier.\n${stderr}\n${stdout}`);
      }
      mkdirSync(dirname(fixture.greetPath), { recursive: true });
      writeFileSync(fixture.greetPath, '// Later checkout edit\n');
      writeFileSync(release, '');
      const result = await run;
      expect(result.exitCode, `${result.stderr}\n${result.stdout}`).toBe(0);

      const [sessionId] = readdirSync(sessionsRoot(projectDir));
      if (sessionId === undefined) throw new Error('Missing run session');
      const ref = { projectDir, sessionId };
      const packet = readFileSync(reviewPacketMarkdownPath(ref), 'utf8');
      const id = /^- Pre-final-review checkpoint: (\S+)$/m.exec(packet)?.[1];
      if (id === undefined || id === 'none') throw new Error('Missing checkpoint in review packet');
      const manifest = await readManifest(projectDir, sessionId, id);
      const entry = manifest.fileEntries.find((file) => file.path === GREET_FILE);
      if (entry === undefined) throw new Error(`Missing checkpoint blob for ${GREET_FILE}`);
      expect(readFileSync(join(snapshotFilesDir(ref, id), entry.encodedName), 'utf8')).toBe(
        GREET_SOURCE,
      );
      expect(readFileSync(fixture.greetPath, 'utf8')).toBe('// Later checkout edit\n');
    } finally {
      writeFileSync(release, '');
      await run;
      restorePath();
      cleanupTempDir(fixture.tmpDir);
    }
  },
);
