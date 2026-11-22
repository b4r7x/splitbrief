import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

it('review F1: Apply keeps local notes that BUILD rewrote and added to .gitignore', async () => {
  const target = createStopContinueFixture(
    () => `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
appendFileSync('.gitignore', 'notes.txt\\n');
writeFileSync('notes.txt', 'generated notes\\n');
console.log('Updated the greeting and marker.');
`,
    { isolation: 'staged-copy', builtCli: true },
  );
  try {
    const notes = join(target.projectDir, 'notes.txt');
    writeFileSync(notes, 'my notes\n');
    const ready = await cli(target, ['start', 'Add a greeting helper']);
    expect(ready.exitCode, ready.stderr).toBe(0);
    const sessionId = readActive(target.projectDir);
    if (sessionId === null) throw new Error('Missing session');
    const applied = await cli(target, ['continue', sessionId, '--action', 'apply']);
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(readFileSync(join(target.projectDir, '.gitignore'), 'utf8')).toContain('notes.txt');
    expect(readFileSync(notes, 'utf8')).toBe('my notes\n');
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
