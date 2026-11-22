import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

it.each([
  { finding: 'F1', cache: 'unreadable workspace directory' },
  { finding: 'F2', cache: 'directory replacing an ignored checkout symlink' },
])('review $finding: staged BUILD ignores a $cache', async ({ finding }) => {
  const restricted = finding === 'F1';
  const fixture = createStopContinueFixture(
    (checkout) => `
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
mkdirSync('cache/local', { recursive: true });
writeFileSync('cache/local/report.txt', 'generated');
writeFileSync('cache/debug.log', 'generated');
${
  restricted
    ? `writeFileSync(${JSON.stringify(join(dirname(checkout), 'cache-path'))}, resolve('cache/local'));
chmodSync('cache/local', 0);`
    : ''
}
console.log('Updated the greeting and marker.');
`,
    { isolation: 'staged-copy', builtCli: true },
  );
  try {
    writeFileSync(
      join(fixture.projectDir, '.gitignore'),
      'node_modules\ncache/*\n!cache/keep.txt\n',
    );
    if (!restricted) {
      mkdirSync(join(fixture.projectDir, 'cache'));
      symlinkSync('../tools', join(fixture.projectDir, 'cache/local'));
    }
    const result = await cli(fixture, ['start', 'Add a greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    });
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).data);
    const done = events.find((event) => event?.type === 'implementer_generate_done');
    const failures = events.filter((event) => event?.type === 'implementer_generate_failed');
    expect(done?.files?.toSorted(), JSON.stringify(failures) + result.stderr).toEqual([
      GREET_FILE,
      MARKER_FILE,
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
  } finally {
    const marker = join(fixture.tmpDir, 'cache-path');
    if (existsSync(marker)) {
      const cache = readFileSync(marker, 'utf8');
      if (existsSync(cache)) chmodSync(cache, 0o700);
    }
    cleanupTempDir(fixture.tmpDir);
  }
});
