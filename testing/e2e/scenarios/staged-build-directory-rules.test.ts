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
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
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

it.each([
  {
    name: 'F1: BUILD lists a file allowed inside a workspace-only directory',
    symlink: false,
    rules: 'cache/*\n!cache/local/\ncache/local/*\n!cache/local/keep.ts\n',
  },
  {
    name: 'F2: BUILD lists the file allowed by a directory exception at a checkout symlink',
    symlink: true,
    rules: 'cache/local\n!cache/local/\n*.log\n',
  },
  {
    name: 'F3: BUILD excludes an ignored file beneath a replaced checkout symlink',
    symlink: true,
    rules: 'cache/*\n!cache/local\n*.log\n',
  },
  {
    name: 'F3 unreadable: BUILD skips an excluded directory beneath a replaced checkout symlink',
    symlink: true,
    rules: 'cache/*\n!cache/local\n*.log\n',
    restricted: true,
  },
])('review $name', async ({ symlink, rules, restricted }) => {
  const target = createStopContinueFixture(
    (checkout) => `
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
rmSync('cache/local', { force: true });
mkdirSync('cache/local', { recursive: true });
writeFileSync('cache/local/keep.ts', 'export {};\\n');
${
  restricted
    ? `mkdirSync('cache/local/debug.log');
writeFileSync(${JSON.stringify(join(dirname(checkout), 'restricted-path'))}, resolve('cache/local/debug.log'));
chmodSync('cache/local/debug.log', 0);`
    : "writeFileSync('cache/local/debug.log', 'debug\\n');"
}
console.log('Added the greeting, marker, and cache helper.');
`,
    { isolation: 'staged-copy', builtCli: true },
  );
  try {
    mkdirSync(join(target.projectDir, 'cache'));
    if (symlink) symlinkSync('../tools', join(target.projectDir, 'cache/local'));
    writeFileSync(join(target.projectDir, '.gitignore'), 'node_modules\n' + rules);
    const run = await cli(target, ['start', 'Add a greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    });
    const records = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const build = records.find((record) => record.data?.type === 'implementer_generate_done');
    const failures = records.filter(
      (record) => record.data?.type === 'implementer_generate_failed',
    );
    expect(build?.data.files, JSON.stringify(failures) + run.stderr).toEqual(
      expect.arrayContaining([GREET_FILE, MARKER_FILE]),
    );
    expect(
      records.map((record) => record.type),
      run.stderr,
    ).toContain('ready_to_apply');
    const children = build.data.files.filter((path: string) => path.startsWith('cache/local/'));
    expect(children).toEqual(['cache/local/keep.ts']);
  } finally {
    const marker = join(target.tmpDir, 'restricted-path');
    if (restricted && existsSync(marker)) {
      const path = readFileSync(marker, 'utf8');
      if (existsSync(path)) chmodSync(path, 0o700);
    }
    cleanupTempDir(target.tmpDir);
  }
});

it('keeps ignored staged BUILD output out of task settlement and review', async () => {
  const kept = 'cache/local/keep.ts';
  const ignored = 'cache/local/debug.log';
  const target = createStopContinueFixture(
    () => `
import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
mkdirSync('cache/local', { recursive: true });
writeFileSync(${JSON.stringify(kept)}, 'export {};\\n');
writeFileSync(${JSON.stringify(ignored)}, 'generated log\\n');
console.log('Added the greeting, marker, and cache helper.');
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
  try {
    mkdirSync(join(target.projectDir, 'cache'));
    symlinkSync('../tools', join(target.projectDir, 'cache/local'));
    writeFileSync(
      join(target.projectDir, '.gitignore'),
      'node_modules\ncache/local\n!cache/local/\n*.log\n',
    );
    const run = await cli(target, ['start', 'Add a greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const ready = run.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((record) => record.type === 'ready_to_apply');
    expect(ready, run.stdout).toBeDefined();
    const { sessionId } = ready;
    const state = readState(target, sessionId);
    const workspace = state.workspace;
    if (workspace?.kind !== 'staged-copy') throw new Error('Expected a staged copy');
    expect(readFileSync(join(workspace.path, ignored), 'utf8')).toBe('generated log\n');
    const ledger = readEvidenceLedger({ projectDir: target.projectDir, sessionId });
    const settled = ledger?.tasks.find((task) => task.id === 'T001');
    expect.soft(settled?.changedFiles.toSorted()).toEqual([kept, GREET_FILE, MARKER_FILE]);
    const review = readFileSync(join(target.tmpDir, 'review-prompt.txt'), 'utf8');
    expect(review).toContain(`### ${kept} — T001`);
    expect(review).not.toContain(ignored);
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
