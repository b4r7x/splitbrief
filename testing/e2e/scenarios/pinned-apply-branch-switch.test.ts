import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { beginCheckoutWriter } from '../../../src/engine/checkout-writers.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

it('review F1: Apply reports a conflict when the new checkout branch drops a file edited by the pinned run', async () => {
  const target = createStopContinueFixture(
    () => `import { writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log('Updated the greeting and added the marker.');
`,
    { isolation: 'staged-copy', builtCli: true },
  );
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: target.projectDir, encoding: 'utf8' }).trim();
    const other = git('rev-parse', 'HEAD');
    const read = (path: string) => readFileSync(join(target.projectDir, path), 'utf8');
    createTestGitRepo(target.projectDir, {
      '.gitignore': read('.gitignore'),
      'tools/planner.mjs': read('tools/planner.mjs'),
      'tools/implementer.mjs': read('tools/implementer.mjs'),
      [GREET_FILE]: 'export const greet = () => "old";\n',
    });
    writeFileSync(join(target.projectDir, '.git/info/exclude'), GREET_FILE + '\n');
    const head = git('rev-parse', 'HEAD');
    const writer = beginCheckoutWriter({ projectDir: target.projectDir, sessionId: 'other' });
    const run = await cli(target, ['start', 'Update the greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    }).finally(() => writer.finish());
    expect(run.exitCode, run.stderr).toBe(0);
    const ready = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((record) => record.type === 'ready_to_apply');
    expect(ready, run.stdout).toBeDefined();
    const { sessionId } = ready;
    const workspace = readState(target, sessionId).workspace;
    if (workspace?.kind !== 'staged-copy') throw new Error('Expected a staged copy');
    expect(workspace.base.head).toBe(head);
    expect(readFileSync(join(workspace.path, GREET_FILE), 'utf8')).toBe(GREET_SOURCE);
    git('switch', '--quiet', '--detach', other);
    expect(existsSync(target.greetPath)).toBe(false);

    const applied = await cli(target, ['continue', sessionId, '--action', 'apply']);
    const recovery = readState(target, sessionId).pendingRecovery;
    expect(recovery, applied.stderr).toMatchObject({
      reason: 'apply-conflict',
      files: [GREET_FILE],
    });
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
