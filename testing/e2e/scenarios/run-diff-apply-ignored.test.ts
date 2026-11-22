import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { showRunDiff } from '../../../src/features/workflow/result/show-diff.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { checkoutEntries } from '#testing/helpers/checkout.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { cli } from '../helpers/stop-continue-fixture.js';

let tmpDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  feedbackStore.reset();
  if (tmpDir !== undefined) cleanupTempDir(tmpDir);
  tmpDir = undefined;
});

it('e2e: Apply keeps the untracked file a staged-copy BUILD ignores and writes the files the run diff names', async () => {
  tmpDir = createTempDir('run-diff-apply-ignored');
  const projectDir = join(tmpDir, 'project');
  const stateHome = join(tmpDir, 'state');
  const plan = makePlanProposal({
    summary: 'Update the note',
    tasks: [
      makeTaskSpec({
        title: 'Update the note',
        intent: 'Update the note and ignore the local notes.',
        suggestedFiles: ['note.txt', '.gitignore'],
        checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
      }),
    ],
  });
  const review = passingVerdict({
    kind: 'final',
    taskIds: plan.tasks.map((task) => task.id),
    criterionIds: plan.criteria.map((criterion) => criterion.id),
  });
  createTestGitRepo(projectDir, {
    '.gitignore': 'node_modules\n',
    'note.txt': 'before\n',
    'tools/planner.mjs': `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
process.stdout.write(JSON.stringify(prompt.includes('# Final Implementation Review')
  ? ${JSON.stringify(review)} : ${JSON.stringify({ result: plan })}));
`,
    'tools/implementer.mjs': `
import { appendFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
writeFileSync('note.txt', 'after\\n');
appendFileSync('.gitignore', 'notes.local\\n');
`,
  });
  mkdirSync(join(projectDir, '.splitbrief'));
  mkdirSync(stateHome);
  const config = makeConfig({
    planner: {
      kind: 'shell',
      command: 'node',
      args: ['./tools/planner.mjs'],
      outputFormat: 'text',
    },
    implementer: {
      kind: 'agent',
      command: 'node',
      args: ['./tools/implementer.mjs'],
      outputFormat: 'text',
      model: 'fixture',
      contextLength: 200_000,
    },
    workflow: { approve: 'none', isolation: 'staged-copy' },
    validation: { endChecks: false },
  });
  writeFileSync(join(projectDir, '.splitbrief', 'config.yaml'), YAML.stringify(config));
  writeFileSync(join(projectDir, 'notes.local'), 'my notes\n');
  const target = { projectDir, stateHome };

  const run = await cli(target, ['start', 'Update the note'], { timeoutMs: 90_000 });
  expect(run.exitCode, run.stderr).toBe(0);
  const sessionId = readActive(projectDir);
  if (sessionId === null) throw new Error('the run has no active session');
  vi.stubEnv('VISUAL', 'cursor');
  let patch = '';
  await showRunDiff(readRunRecord({ projectDir, sessionId }, true), (_command, args) => {
    const patchPath = args.at(-1);
    if (patchPath === undefined) throw new Error('Missing patch path');
    patch = readFileSync(patchPath, 'utf8');
    const editor = new EventEmitter();
    queueMicrotask(() => editor.emit('close', 0, null));
    return editor;
  });
  const before = checkoutEntries(projectDir);

  const applied = await cli(target, ['continue', sessionId, '--action', 'apply']);

  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(applied.stderr).toContain('Applied 2 files to your checkout.');
  const after = checkoutEntries(projectDir);
  const written = Object.keys(after)
    .filter((path) => after[path] !== before[path])
    .sort();
  expect(written).toEqual(['.gitignore', 'note.txt']);
  expect(readFileSync(join(projectDir, 'notes.local'), 'utf8')).toBe('my notes\n');
  expect([...patch.matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(([, path]) => path)).toEqual(
    written,
  );
}, 180_000);
