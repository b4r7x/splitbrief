import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { beginCheckoutWriter } from '../../../src/engine/checkout-writers.js';
import { readHeadSha } from '../../../src/lib/git/repository.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import {
  applyRun,
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

it('keeps ignored BUILD output out of a pinned staged copy run and its Apply', async () => {
  const ignored = 'debug.log';
  const target = createStopContinueFixture(
    () => `
import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(ignored)}, 'generated log\\n');
console.log('Added the greeting and marker.');
`,
    {
      isolation: 'staged-copy',
      builtCli: true,
      consult: (tmpDir) => `(prompt) => {
        if (prompt.includes('# Final Implementation Review')) {
          process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(join(tmpDir, 'review-prompt.txt'))}, prompt);
        }
      }`,
    },
  );
  const otherRun = beginCheckoutWriter({ projectDir: target.projectDir, sessionId: 'other-run' });
  let otherRunLive = true;
  try {
    writeFileSync(join(target.projectDir, '.gitignore'), 'node_modules\n*.log\n');
    execFileSync('git', ['commit', '-qam', 'ignore logs'], { cwd: target.projectDir });
    const head = await readHeadSha(target.projectDir);
    const run = await cli(target, ['start', 'Add a greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const records = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const ready = records.find((record) => record.type === 'ready_to_apply');
    expect(ready, run.stdout).toBeDefined();
    const { sessionId } = ready;
    const workspace = readState(target, sessionId).workspace;
    if (workspace?.kind !== 'staged-copy') throw new Error('Expected a staged copy');
    expect(workspace.base.head).toBe(head);
    expect(readFileSync(join(workspace.path, ignored), 'utf8')).toBe('generated log\n');

    const build = records.find((record) => record.data?.type === 'implementer_generate_done');
    expect.soft(build?.data.files.toSorted()).toEqual([GREET_FILE, MARKER_FILE]);
    const ledger = readEvidenceLedger({ projectDir: target.projectDir, sessionId });
    const settled = ledger?.tasks.find((task) => task.id === 'T001');
    expect.soft(settled?.changedFiles.toSorted()).toEqual([GREET_FILE, MARKER_FILE]);
    const review = readFileSync(join(target.tmpDir, 'review-prompt.txt'), 'utf8');
    expect.soft(review).not.toContain(ignored);

    otherRun.finish();
    otherRunLive = false;
    const applied = await applyRun(target, sessionId);
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect.soft(applied.stderr).toContain('Applied 2 files to your checkout.');
    expect(readFileSync(target.greetPath, 'utf8')).toBe(GREET_SOURCE);
    expect(existsSync(join(target.projectDir, ignored))).toBe(false);
  } finally {
    if (otherRunLive) otherRun.finish();
    cleanupTempDir(target.tmpDir);
  }
});
