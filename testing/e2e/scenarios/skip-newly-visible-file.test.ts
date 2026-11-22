import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  ALPHA_FILE,
  consultFailureHaltFixture,
  dependentPlan,
  startToHalt,
} from '../helpers/consult-failure-halt.js';
import { cli, readState } from '../helpers/stop-continue-fixture.js';

it('review F2: Skip removes the retry file after the retry opens an ignored directory', async () => {
  const { fixture, restorePath } = consultFailureHaltFixture(dependentPlan, {
    isolation: 'staged-copy',
    retryBeforeHalt: true,
  });
  const target = { ...fixture, builtCli: true as const };
  try {
    writeFileSync(
      join(target.tmpDir, 'implementer.mjs'),
      `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(ALPHA_FILE)}, 'export const alpha = false;');
mkdirSync('notes', { recursive: true });
if (existsSync('notes/earlier.txt')) {
  writeFileSync('.gitignore', readFileSync('.gitignore', 'utf8').replace('notes/\\n', ''));
  writeFileSync('notes/new.txt', 'retry output');
} else {
  appendFileSync('.gitignore', 'notes/\\n');
  writeFileSync('notes/earlier.txt', 'ignored output');
}
console.log('Implemented the brief.');
`,
    );
    const sessionId = await startToHalt(target);
    const halted = readState(target, sessionId);
    expect(halted.pendingRecovery?.reason).toBe('planner-call-failed');
    const workspace = halted.workspace?.path;
    if (workspace === undefined) throw new Error('Missing workspace');
    expect(readFileSync(join(workspace, 'notes/new.txt'), 'utf8')).toBe('retry output');

    const skipped = await cli(target, ['continue', sessionId, '--action', 'skip']);

    expect(skipped.exitCode, skipped.stderr).toBe(1);
    expect(readState(target, sessionId).pendingRecovery?.reason).toBe('dependency-blocked');
    expect(readState(target, sessionId).tasks[0]?.status).toBe('skipped');
    expect(readFileSync(join(workspace, '.gitignore'), 'utf8')).not.toContain('notes/');
    expect(existsSync(join(workspace, 'notes/new.txt'))).toBe(false);
  } finally {
    restorePath();
    vi.unstubAllEnvs();
    cleanupTempDir(fixture.tmpDir);
  }
});
