import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAttemptBrief } from '#testing/helpers/factories/attempt-brief.js';
import { defaultContext, makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createChangeDetector } from '../../change-detection.js';
import { createEventBus } from '../../events/bus.js';
import type { EngineEvent } from '../../events/types.js';
import { createRunIsolation } from '../../orchestrator/isolation/create.js';
import { entryStoreDir } from '../../orchestrator/isolation/entry-snapshot.js';
import { createImplementerPublisher } from '../../orchestrator/publish/runner.js';
import { sha256Hex } from '../../../utils/sha256.js';
import type { ImplementerOptions, InvokeOpts } from '../types.js';
import { createImplementerBase, type ImplementerBaseConfig } from './run.js';

let checkout: string;
let events: EngineEvent[];
const config = makeConfig();
const task = makeTask({ suggestedFiles: ['z-edit.txt', 'a-delete.txt', 'added.txt'] });

beforeEach(() => {
  checkout = createTempDir('direct-diff');
  createTestGitRepo(checkout, {
    'z-edit.txt': 'committed wording',
    'a-delete.txt': 'remove this',
    'unrelated.txt': 'unrelated base',
    'dir/local.txt': 'local text',
    'other/local.txt': 'text from the symlink target',
  });
  writeFileSync(join(checkout, 'z-edit.txt'), 'call-start wording');
  writeFileSync(join(checkout, 'unrelated.txt'), 'unrelated checkout edit');
  events = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDir(checkout);
});

function run(
  invoke: (opts: InvokeOpts) => ReturnType<ImplementerBaseConfig['invoke']>,
  opts: Partial<ImplementerOptions> = {},
  seat: Partial<ImplementerBaseConfig> = {},
) {
  const bus = createEventBus();
  bus.subscribe((event) => events.push(event));
  return createImplementerBase({
    extractsCode: false,
    invoke,
    publisher: createImplementerPublisher(bus),
    detectChanges: createChangeDetector('Test writer'),
    ...seat,
  }).implement({
    task,
    projectDir: checkout,
    config,
    context: defaultContext,
    onOutput: () => {},
    phase: 'implementing',
    ...opts,
  });
}

const done = () => events.filter((event) => event.type === 'implementer_generate_done');

describe('direct writer diff evidence', () => {
  it.each([
    {
      baseline: 'git-status',
      isolation: 'worktree',
      change: 'edit/delete/add',
      strategy: 'worktree',
    },
    { baseline: 'git-status', isolation: 'checkout', change: 'edit/delete/add', strategy: 'none' },
    {
      baseline: 'file-hashes',
      isolation: 'worktree',
      change: 'edit/delete/add',
      strategy: 'worktree',
    },
    { baseline: 'file-hashes', isolation: 'checkout', change: 'edit/delete/add', strategy: 'none' },
    {
      baseline: 'file-hashes',
      isolation: 'staged copy',
      change: 'edit/delete/add',
      strategy: 'staged-copy',
    },
    {
      baseline: 'file-hashes',
      isolation: 'retained worktree',
      change: 'resume and edit',
      strategy: 'worktree',
    },
    {
      baseline: 'file-hashes',
      isolation: 'retained staged copy',
      change: 'resume and edit',
      strategy: 'staged-copy',
    },
  ] as const)(
    'publishes the call-local diff for $baseline, $isolation, $change',
    async ({ baseline, strategy, change }) => {
      const sessionId = 'cli-build-diff';
      const workspace = createRunIsolation({
        projectDir: checkout,
        sessionId,
        strategy,
        onFallback: (reason) => {
          throw new Error(reason);
        },
      });
      try {
        const opened = await workspace.open({ config });
        expect(opened.kind).toBe(strategy === 'none' ? 'checkout' : strategy);
        const acquisition = { config, role: 'implementer', brief: makeAttemptBrief() } as const;
        let attempt = await workspace.acquire(acquisition);
        const resumed = change === 'resume and edit';
        const before = resumed ? 'retained wording' : 'call-start wording';
        if (resumed) {
          writeFileSync(join(attempt.projectDir, 'z-edit.txt'), before);
          writeFileSync(join(attempt.projectDir, 'earlier.txt'), 'earlier attempt edit');
          if (attempt.retain === undefined)
            throw new Error('The isolated attempt cannot be retained');
          await attempt.retain();
          attempt = await workspace.acquire({ ...acquisition, resume: true });
        }
        expect(readFileSync(join(attempt.projectDir, 'z-edit.txt'), 'utf8')).toBe(before);
        const result = await run(
          async ({ projectDir }) => {
            writeFileSync(join(projectDir, 'z-edit.txt'), 'finished wording');
            rmSync(join(projectDir, 'a-delete.txt'));
            writeFileSync(join(projectDir, 'added.txt'), 'new text');
            return makeRunnerCallResult({ status: 'completed', text: '' });
          },
          {
            projectDir: attempt.projectDir,
            sessionId,
            fileIgnoreProjectDir: checkout,
            changeDetection: baseline === 'git-status' ? baseline : attempt.changeDetection,
            ...(resumed && { continuation: { kept: ['z-edit.txt', 'earlier.txt'] } }),
          },
        );

        expect(result).toMatchObject({ success: true });
        expect(done()).toMatchObject([
          {
            files: ['z-edit.txt', 'a-delete.txt', 'added.txt'],
            diff: `z-edit.txt\n- ${before}\n+ finished wording\na-delete.txt\n- remove this\nadded.txt\n+ new text`,
            linesAdded: 2,
            linesRemoved: 2,
          },
        ]);
        expect(done()[0]?.diff).not.toMatch(/unrelated|committed wording|earlier/);
      } finally {
        await workspace.dispose();
      }
    },
  );

  it.each(['git-status', 'file-hashes'] as const)(
    'does not fabricate text for every changed path (%s binary, mode and links)',
    async (changeDetection) => {
      const script = join(checkout, 'script');
      const bin = join(checkout, 'binary');
      const target = join(checkout, 'linked');
      writeFileSync(script, 'same text', { mode: 0o644 });
      writeFileSync(bin, Buffer.from([0, 0xff]));
      symlinkSync('unrelated.txt', target);
      const result = await run(
        async () => {
          chmodSync(script, 0o755);
          writeFileSync(bin, Buffer.from([0, 0xfe]));
          rmSync(target);
          symlinkSync('a-delete.txt', target);
          writeFileSync(join(checkout, 'z-edit.txt'), 'finished wording');
          return makeRunnerCallResult({ status: 'completed', text: '' });
        },
        { changeDetection },
      );
      expect(result.success).toBe(true);
      expect(done()).toMatchObject([
        {
          files: ['z-edit.txt', 'binary', 'linked', 'script'],
          diff: 'z-edit.txt\n- call-start wording\n+ finished wording',
          linesAdded: 1,
          linesRemoved: 1,
        },
      ]);
    },
  );

  it('does not fabricate text for every changed path under a symlinked parent', async () => {
    const result = await run(
      async () => {
        rmSync(join(checkout, 'dir'), { recursive: true });
        symlinkSync('other', join(checkout, 'dir'));
        return makeRunnerCallResult({ status: 'completed', text: '' });
      },
      { changeDetection: 'git-status' },
    );
    expect(result.success).toBe(true);
    expect(done()).toMatchObject([{ files: ['dir', 'dir/local.txt'] }]);
    expect(done()[0]?.diff ?? '').toBe('');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        message: expect.stringMatching(/dir\/local\.txt.*symlinked parent/),
      }),
    );
  });

  it.each(['git-status', 'file-hashes'] as const)(
    'warns about a dangling symlink ancestor and does not invent a deletion (%s)',
    async (changeDetection) => {
      const result = await run(
        async () => {
          rmSync(join(checkout, 'dir'), { recursive: true });
          symlinkSync('missing', join(checkout, 'dir'));
          writeFileSync(join(checkout, 'z-edit.txt'), 'finished wording');
          return makeRunnerCallResult({ status: 'completed', text: '' });
        },
        { changeDetection },
      );
      expect(result.success).toBe(true);
      expect(done()).toMatchObject([
        {
          files: ['z-edit.txt', 'dir', 'dir/local.txt'],
          diff: 'z-edit.txt\n- call-start wording\n+ finished wording',
          linesAdded: 1,
          linesRemoved: 1,
        },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringMatching(/dir\/local\.txt.*symlinked parent/u),
        }),
      );
    },
  );

  it.each(['git-status', 'file-hashes'] as const)(
    'preserves changed files and reports the failed preimage read (%s)',
    async (changeDetection) => {
      const blockedPath = join(checkout, 'a-delete.txt');
      rmSync(blockedPath);
      execFileSync('mkfifo', [blockedPath]);
      const result = await run(
        async () => {
          rmSync(blockedPath, { recursive: true });
          writeFileSync(blockedPath, 'the file is back');
          writeFileSync(join(checkout, 'z-edit.txt'), 'finished wording');
          return makeRunnerCallResult({ status: 'completed', text: '' });
        },
        { changeDetection },
      );

      expect(result.success).toBe(true);
      expect(done()).toMatchObject([
        {
          files: ['z-edit.txt', 'a-delete.txt'],
          diff: 'z-edit.txt\n- call-start wording\n+ finished wording',
        },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          message: expect.stringMatching(/a-delete\.txt.*must be a regular file/),
        }),
      );
    },
  );

  it.each([
    { isolation: 'none', start: 'clean', failure: 'missing', changeDetection: 'git-status' },
    { isolation: 'worktree', start: 'dirty', failure: 'corrupt', changeDetection: 'git-status' },
    {
      isolation: 'staged-copy',
      start: 'untracked',
      failure: 'missing',
      changeDetection: 'file-hashes',
    },
    {
      isolation: 'worktree',
      start: 'retained',
      failure: 'missing',
      changeDetection: 'file-hashes',
    },
    {
      isolation: 'staged-copy',
      start: 'retained',
      failure: 'corrupt',
      changeDetection: 'file-hashes',
    },
  ] as const)(
    'uses the call-start hash for $start $isolation content with a $failure snapshot blob',
    async ({ isolation, start, failure, changeDetection }) => {
      const sessionId = 'cli-diff-blobs';
      const path = start === 'untracked' ? 'untracked.txt' : 'z-edit.txt';
      const initial = start === 'clean' ? 'committed wording' : 'call-start wording';
      writeFileSync(join(checkout, path), initial);
      const workspace = createRunIsolation({
        projectDir: checkout,
        sessionId,
        strategy: isolation,
        onFallback: (reason) => {
          throw new Error(reason);
        },
      });
      try {
        const opened = await workspace.open({ config });
        expect(opened.kind).toBe(isolation === 'none' ? 'checkout' : isolation);
        const acquisition = { config, role: 'implementer', brief: makeAttemptBrief() } as const;
        let attempt = await workspace.acquire(acquisition);
        const store = entryStoreDir({ projectDir: checkout, sessionId });
        mkdirSync(store, { recursive: true });
        const blob = join(store, sha256Hex(Buffer.from(initial)));
        writeFileSync(blob, initial);
        const resumed = start === 'retained';
        if (resumed) {
          writeFileSync(join(attempt.projectDir, path), 'retained wording');
          await attempt.retain?.();
          attempt = await workspace.acquire({ ...acquisition, resume: true });
        }
        const deletedBlob = join(store, sha256Hex(Buffer.from('remove this')));
        writeFileSync(deletedBlob, 'remove this');
        const result = await run(
          async ({ projectDir }) => {
            for (const entry of [blob, deletedBlob]) {
              if (failure === 'missing') rmSync(entry);
              else writeFileSync(entry, Buffer.alloc(readFileSync(entry).length, 120));
            }
            writeFileSync(join(projectDir, path), 'edited wording');
            rmSync(join(projectDir, 'a-delete.txt'));
            writeFileSync(join(projectDir, 'added.txt'), 'known addition');
            return makeRunnerCallResult({ status: 'completed', text: '' });
          },
          {
            projectDir: attempt.projectDir,
            fileIgnoreProjectDir: checkout,
            sessionId,
            changeDetection,
          },
        );
        expect(result.success).toBe(true);
        expect(done()[0]?.files).toEqual(
          start === 'untracked'
            ? ['a-delete.txt', 'added.txt', path]
            : [path, 'a-delete.txt', 'added.txt'],
        );
        expect(done()[0]?.diff).toContain('+ known addition');
        expect(done()[0]?.diff).not.toMatch(/remove this|call-start wording|committed wording/u);
        if (resumed) expect(done()[0]?.diff).toContain('- retained wording');
        const warnings = events
          .filter((event) => event.type === 'warning')
          .map((event) => event.message);
        expect(warnings.join('\n')).toMatch(/Could not read a-delete\.txt before BUILD/u);
        if (!resumed) expect(warnings.join('\n')).toContain(`Could not read ${path} before BUILD`);
      } finally {
        await workspace.dispose();
      }
    },
  );

  describe.each(['git-status', 'file-hashes'] as const)('%s preimage store', (changeDetection) => {
    it.each([
      { temp: 'inside visible', acquired: false, outcome: 'no change' },
      { temp: 'inside visible', acquired: false, outcome: 'success' },
      { temp: 'inside visible', acquired: true, outcome: 'no change' },
      { temp: 'inside ignored', acquired: false, outcome: 'no change' },
      { temp: 'outside', acquired: false, outcome: 'success' },
      { temp: 'inside visible', acquired: false, outcome: 'failure' },
      { temp: 'inside visible', acquired: false, outcome: 'abort' },
    ] as const)(
      'keeps $temp copies out of BUILD after $outcome (acquisition hit: $acquired)',
      async ({ temp, acquired, outcome }) => {
        const outside = temp === 'outside' ? createTempDir('direct-diff-external-temp') : undefined;
        const tempDir = outside ?? join(checkout, 'scratch');
        mkdirSync(tempDir, { recursive: true });
        if (temp === 'inside ignored') writeFileSync(join(checkout, '.gitignore'), '/scratch/\n');
        const sessionId = 'cli-diff-temp';
        if (acquired) {
          const acquisition = entryStoreDir({ projectDir: checkout, sessionId });
          mkdirSync(acquisition, { recursive: true });
          for (const path of [
            'init.txt',
            'z-edit.txt',
            'a-delete.txt',
            'unrelated.txt',
            'dir/local.txt',
            'other/local.txt',
          ]) {
            const bytes = readFileSync(join(checkout, path));
            writeFileSync(join(acquisition, sha256Hex(bytes)), bytes);
          }
        }
        vi.stubEnv('TMPDIR', tempDir);
        const abort = new AbortController();
        const sibling = 'splitbrief-build-diff-writer.txt';
        const edit = temp === 'inside visible' ? `scratch/${sibling}` : sibling;
        const entriesAfterCall = () =>
          [checkout, ...(outside === undefined ? [] : [outside])].flatMap((dir) =>
            readdirSync(dir, { recursive: true, withFileTypes: true })
              .filter(
                (entry) => entry.isDirectory() && entry.name.startsWith('splitbrief-build-diff-'),
              )
              .map((entry) => entry.name),
          );
        try {
          const result = await run(
            async () => {
              if (outcome === 'abort') {
                abort.abort();
                throw new Error('Writer stopped');
              }
              if (outcome === 'failure') {
                return makeRunnerCallResult({
                  status: 'failed',
                  text: '',
                  error: { code: 'runner-error', message: 'The writer failed' },
                });
              }
              if (outcome === 'success') writeFileSync(join(checkout, edit), 'writer edit');
              return makeRunnerCallResult({ status: 'completed', text: '' });
            },
            { changeDetection, fileIgnoreProjectDir: checkout, sessionId, signal: abort.signal },
          );

          expect(entriesAfterCall()).toEqual([]);
          if (outcome === 'success') {
            expect(result.success).toBe(true);
            expect(done()).toMatchObject([{ files: [edit], diff: '+ writer edit' }]);
          } else {
            expect(result.success).toBe(false);
            if (outcome === 'no change') expect(result.outcome).toBe('no-staged-change');
            if (outcome === 'abort') expect(result.outcome).toBe('user-abort');
            expect(done()).toEqual([]);
          }
        } finally {
          if (outside !== undefined) cleanupTempDir(outside);
        }
      },
    );
  });

  it.each(['no-change', 'failed', 'blocked'] as const)(
    'does not fabricate text for every changed path (%s call)',
    async (state) => {
      const result = await run(
        async () => {
          if (state !== 'no-change') writeFileSync(join(checkout, 'z-edit.txt'), 'partial edit');
          if (state === 'failed')
            return makeRunnerCallResult({
              status: 'failed',
              text: '',
              error: {
                code: 'runner-error',
                message: 'The writer failed',
              },
            });
          return makeRunnerCallResult({
            status: 'completed',
            text:
              state === 'blocked'
                ? '{"status":"blocked","question":"Which value?","filesNeeded":[]}'
                : '',
          });
        },
        { allowNoChange: state === 'no-change', changeDetection: 'file-hashes' },
      );

      expect(result.success).toBe(state === 'no-change');
      if (state === 'no-change') {
        expect(done()).toMatchObject([{ files: [], noChange: true }]);
        expect(done()[0]?.diff ?? '').toBe('');
      } else {
        expect(done()).toEqual([]);
      }
    },
  );

  it.each(['legacy-code-v1', 'file-bundle-v1'] as const)(
    'does not fabricate text for every changed path (%s writer)',
    async (outputContract) => {
      const file = 'z-edit.txt';
      const content = 'const result = 1;';
      const answer =
        outputContract === 'legacy-code-v1'
          ? ['```js', content, '```'].join('\n')
          : JSON.stringify({ version: 1, files: [{ path: file, action: 'modify', content }] });
      const result = await run(
        async () => makeRunnerCallResult({ status: 'completed', text: answer }),
        { task: makeTask({ action: 'modify', suggestedFiles: [file] }) },
        { extractsCode: true, outputContract },
      );
      expect(result.success).toBe(true);
      expect(done()).toMatchObject([
        { files: [file], diff: '- call-start wording\n+ const result = 1;' },
      ]);
    },
  );
});
