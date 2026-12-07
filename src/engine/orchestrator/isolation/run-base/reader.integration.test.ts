import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_BASELINE_ID, sessionDir, snapshotManifestPath } from '../../../../core/paths.js';
import { createSnapshot } from '../../../snapshots/create.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSeedGitignore, readSeedGitignore, reserveWorkspaceSeed } from '../seed.js';
import { createRunBaseReader } from './reader.js';

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});

function write(dir: string, rel: string, content: string | Buffer, mode?: number): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  if (mode !== undefined) chmodSync(full, mode);
}

async function createBase(opts: {
  init?: Record<string, string>;
  setup?: (dir: string) => void;
  worktreeSetup?: boolean;
}) {
  const projectDir = createTempDir('run-base-reader-test');
  dirs.push(projectDir);
  createTestGitRepo(projectDir, opts.init ?? {});
  opts.setup?.(projectDir);
  const ref = { projectDir, sessionId: 'sess-reader' };
  if (opts.worktreeSetup) {
    await reserveWorkspaceSeed(ref, 'worktree');
    await ensureSeedGitignore(ref, projectDir);
  }
  const snapshotOpts = {
    ...ref,
    phase: 'manual' as const,
    gitignore: await readSeedGitignore(ref),
  };
  await createSnapshot({ ...snapshotOpts, name: 'run-baseline' });
  const base = await createSnapshot({ ...snapshotOpts, name: 'workspace-base' });
  return {
    projectDir,
    ref,
    snapshotId: base.manifest.id,
    reader: () =>
      createRunBaseReader({ ...ref, snapshotId: base.manifest.id, workspaceDir: projectDir }),
  };
}

describe('createRunBaseReader', () => {
  it('sees a regular file replaced by an equal-byte, different-byte, or dangling relative symlink', async () => {
    const { projectDir, reader } = await createBase({
      init: {
        'target-same.txt': 'same\n',
        'target-diff.txt': 'diff\n',
        'equal.txt': 'v1\n',
        'diff.txt': 'v1\n',
        'dangling.txt': 'v1\n',
      },
      setup: (dir) => {
        write(dir, 'equal.txt', 'same\n', 0o644);
        write(dir, 'diff.txt', 'same\n', 0o644);
        write(dir, 'dangling.txt', 'same\n', 0o644);
      },
    });

    rmSync(join(projectDir, 'equal.txt'));
    symlinkSync('target-same.txt', join(projectDir, 'equal.txt'));
    rmSync(join(projectDir, 'diff.txt'));
    symlinkSync('target-diff.txt', join(projectDir, 'diff.txt'));
    rmSync(join(projectDir, 'dangling.txt'));
    symlinkSync('missing.txt', join(projectDir, 'dangling.txt'));

    const read = await reader();
    expect(await read('equal.txt')).toEqual({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('same\n'), mode: 0o644 },
      current: { kind: 'symlink', target: 'target-same.txt' },
    });
    expect(await read('diff.txt')).toEqual({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('same\n'), mode: 0o644 },
      current: { kind: 'symlink', target: 'target-diff.txt' },
    });
    expect(await read('dangling.txt')).toEqual({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('same\n'), mode: 0o644 },
      current: { kind: 'symlink', target: 'missing.txt' },
    });
  });

  it('compares base symlinks by target for untouched, file replacement, retargeting, and deletion', async () => {
    const { projectDir, reader } = await createBase({
      init: { 'target-a.txt': 'same\n', 'target-b.txt': 'same\n' },
      setup: (dir) => {
        symlinkSync('target-a.txt', join(dir, 'untouched.link'));
        symlinkSync('target-a.txt', join(dir, 'to-file.link'));
        symlinkSync('target-a.txt', join(dir, 'retarget.link'));
        symlinkSync('target-a.txt', join(dir, 'dangling.link'));
        symlinkSync('target-a.txt', join(dir, 'deleted.link'));
      },
    });

    rmSync(join(projectDir, 'to-file.link'));
    write(projectDir, 'to-file.link', 'same\n', 0o644);
    rmSync(join(projectDir, 'retarget.link'));
    symlinkSync('target-b.txt', join(projectDir, 'retarget.link'));
    rmSync(join(projectDir, 'dangling.link'));
    symlinkSync('missing.txt', join(projectDir, 'dangling.link'));
    rmSync(join(projectDir, 'deleted.link'));

    const read = await reader();
    expect(await read('untouched.link')).toEqual({ kind: 'unchanged' });
    expect(await read('to-file.link')).toMatchObject({
      kind: 'changed',
      base: { kind: 'symlink', target: 'target-a.txt' },
      current: { kind: 'file', bytes: Buffer.from('same\n'), mode: 0o644 },
    });
    expect(await read('retarget.link')).toEqual({
      kind: 'changed',
      base: { kind: 'symlink', target: 'target-a.txt' },
      current: { kind: 'symlink', target: 'target-b.txt' },
    });
    expect(await read('dangling.link')).toEqual({
      kind: 'changed',
      base: { kind: 'symlink', target: 'target-a.txt' },
      current: { kind: 'symlink', target: 'missing.txt' },
    });
    expect(await read('deleted.link')).toEqual({
      kind: 'changed',
      base: { kind: 'symlink', target: 'target-a.txt' },
      current: { kind: 'absent' },
    });
  });

  it('compares regular files by executable bit while ignoring non-executable permission differences', async () => {
    const { projectDir, reader } = await createBase({
      init: { 'to-exec.sh': 'v1\n', 'to-plain.sh': 'v1\n', 'umask.txt': 'v1\n' },
      setup: (dir) => {
        write(dir, 'to-exec.sh', '#!/bin/sh\necho v2\n', 0o644);
        write(dir, 'to-plain.sh', '#!/bin/sh\necho v2\n', 0o755);
        write(dir, 'umask.txt', 'v2\n', 0o644);
      },
    });

    chmodSync(join(projectDir, 'to-exec.sh'), 0o755);
    chmodSync(join(projectDir, 'to-plain.sh'), 0o644);
    chmodSync(join(projectDir, 'umask.txt'), 0o600);

    const read = await reader();
    expect(await read('to-exec.sh')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('#!/bin/sh\necho v2\n'), mode: 0o644 },
      current: { kind: 'file', bytes: Buffer.from('#!/bin/sh\necho v2\n'), mode: 0o755 },
    });
    expect(await read('to-plain.sh')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('#!/bin/sh\necho v2\n'), mode: 0o755 },
      current: { kind: 'file', bytes: Buffer.from('#!/bin/sh\necho v2\n'), mode: 0o644 },
    });
    expect(await read('umask.txt')).toEqual({ kind: 'unchanged' });
  });

  it('compares .gitignore against the setup entry and keeps pre-run ignore rules', async () => {
    const { projectDir, reader } = await createBase({
      init: { '.gitignore': 'node_modules/\n' },
      setup: (dir) => {
        write(dir, '.gitignore', 'node_modules/\ndist/\n', 0o644);
      },
      worktreeSetup: true,
    });

    const untouched = await reader();
    expect(await untouched('.gitignore')).toEqual({ kind: 'unchanged' });

    chmodSync(join(projectDir, '.gitignore'), 0o755);
    const modeOnly = await reader();
    expect(await modeOnly('.gitignore')).toMatchObject({
      kind: 'changed',
      base: {
        kind: 'file',
        bytes: Buffer.from('node_modules/\ndist/\n.splitbrief/\n'),
        mode: 0o644,
      },
      current: {
        kind: 'file',
        bytes: Buffer.from('node_modules/\ndist/\n.splitbrief/\n'),
        mode: 0o755,
      },
    });

    const preExisting = await createBase({
      init: { '.gitignore': 'node_modules/\n' },
      setup: (dir) => {
        write(dir, '.gitignore', 'node_modules/\n.splitbrief/\n', 0o644);
      },
    });
    write(preExisting.projectDir, '.gitignore', 'node_modules/\n', 0o644);
    const removedPreExisting = await preExisting.reader();
    expect(await removedPreExisting('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('node_modules/\n.splitbrief/\n'), mode: 0o644 },
      current: { kind: 'file', bytes: Buffer.from('node_modules/\n'), mode: 0o644 },
    });

    const absentBase = await createBase({ worktreeSetup: true });
    const readAbsent = await absentBase.reader();
    expect(await readAbsent('.gitignore')).toEqual({ kind: 'unchanged' });
    chmodSync(join(absentBase.projectDir, '.gitignore'), 0o755);
    expect(await readAbsent('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { bytes: Buffer.from('.splitbrief/\n') },
      current: { mode: 0o755 },
    });
  });

  it.each(['cache-build/\n', '!.splitbrief/config.yaml\n'])(
    'preserves Latin-1 bytes and detects a genuine byte edit with %s',
    async (rule) => {
      const saved = Buffer.from('# fichiers générés\n' + rule, 'latin1');
      const { projectDir, reader } = await createBase({
        worktreeSetup: true,
        setup: (dir) => write(dir, '.gitignore', saved, 0o644),
      });
      const path = join(projectDir, '.gitignore');
      const afterSetup = readFileSync(path);
      const read = await reader();
      expect(await read('.gitignore')).toEqual({ kind: 'unchanged' });
      chmodSync(path, 0o755);
      expect(await read('.gitignore')).toMatchObject({
        kind: 'changed',
        current: { bytes: afterSetup, mode: 0o755 },
      });
      const edited = Buffer.from(afterSetup);
      edited[2] = 0xff;
      writeFileSync(path, edited);
      expect(await read('.gitignore')).toMatchObject({
        kind: 'changed',
        base: { bytes: afterSetup },
        current: { bytes: edited },
      });
    },
  );

  it('distinguishes a historical release-0.1.0 exception rewrite from a new task producing the same bytes', async () => {
    const before = Buffer.from('# généré\n!.splitbrief/example.yaml\n', 'latin1');
    const releaseLines = before.toString('utf8').split('\n');
    releaseLines.splice(1, 0, '.splitbrief/*');
    const releaseAfterSetup = Buffer.from(releaseLines.join('\n'), 'utf8');

    const historicalDir = createTempDir('run-base-reader-release-seed');
    dirs.push(historicalDir);
    createTestGitRepo(historicalDir, { '.gitignore': 'node_modules/\n' });
    write(historicalDir, '.gitignore', releaseAfterSetup, 0o644);
    const historicalRef = { projectDir: historicalDir, sessionId: 'sess-release-010' };
    mkdirSync(sessionDir(historicalDir, historicalRef.sessionId), { recursive: true });
    writeFileSync(
      join(sessionDir(historicalDir, historicalRef.sessionId), 'workspace-seed.json'),
      JSON.stringify({
        strategy: 'worktree',
        head: null,
        writerRevision: 0,
        gitignore: { base64: before.toString('base64'), mode: 0o644 },
      }),
    );
    const historicalOpts = {
      ...historicalRef,
      phase: 'manual' as const,
      gitignore: await readSeedGitignore(historicalRef),
    };
    await createSnapshot({ ...historicalOpts, name: 'run-baseline' });
    const historicalBase = await createSnapshot({ ...historicalOpts, name: 'workspace-base' });
    const readHistorical = await createRunBaseReader({
      ...historicalRef,
      snapshotId: historicalBase.manifest.id,
      workspaceDir: historicalDir,
    });
    expect(await readHistorical('.gitignore')).toEqual({ kind: 'unchanged' });

    const appended = Buffer.concat([releaseAfterSetup, Buffer.from('coverage/\n')]);
    writeFileSync(join(historicalDir, '.gitignore'), appended);
    expect(await readHistorical('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: releaseAfterSetup, mode: 0o644 },
      current: { kind: 'file', bytes: appended, mode: 0o644 },
    });

    const currentRun = await createBase({
      init: { '.gitignore': 'node_modules/\n' },
      worktreeSetup: true,
      setup: (dir) => write(dir, '.gitignore', before, 0o644),
    });
    const currentIgnorePath = join(currentRun.projectDir, '.gitignore');
    const currentAfterSetup = readFileSync(currentIgnorePath);
    writeFileSync(currentIgnorePath, currentAfterSetup.toString('utf8'));
    expect(readFileSync(currentIgnorePath)).toEqual(releaseAfterSetup);
    const readCurrent = await currentRun.reader();
    expect(await readCurrent('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: currentAfterSetup, mode: 0o644 },
      current: { kind: 'file', bytes: releaseAfterSetup, mode: 0o644 },
    });
  });

  it.each([
    {
      name: 'append-only Latin-1',
      before: Buffer.from('# généré\ndist/\n', 'latin1'),
      disk: Buffer.concat([
        Buffer.from('# généré\ndist/\n', 'latin1'),
        Buffer.from('.splitbrief/\n'),
      ]),
    },
    {
      name: 'absent before setup',
      before: null,
      disk: Buffer.from('.splitbrief/\n'),
    },
  ])('keeps historical release-0.1.0 setup unchanged for $name', async ({ before, disk }) => {
    const projectDir = createTempDir('run-base-reader-release-other');
    dirs.push(projectDir);
    createTestGitRepo(projectDir, before === null ? {} : { '.gitignore': 'node_modules/\n' });
    write(projectDir, '.gitignore', disk, 0o644);
    const ref = { projectDir, sessionId: 'sess-release-other' };
    mkdirSync(sessionDir(projectDir, ref.sessionId), { recursive: true });
    writeFileSync(
      join(sessionDir(projectDir, ref.sessionId), 'workspace-seed.json'),
      JSON.stringify({
        strategy: 'worktree',
        head: null,
        writerRevision: 0,
        gitignore: before === null ? null : { base64: before.toString('base64'), mode: 0o644 },
      }),
    );
    const opts = {
      ...ref,
      phase: 'manual' as const,
      gitignore: await readSeedGitignore(ref),
    };
    await createSnapshot({ ...opts, name: 'run-baseline' });
    const base = await createSnapshot({ ...opts, name: 'workspace-base' });
    const read = await createRunBaseReader({
      ...ref,
      snapshotId: base.manifest.id,
      workspaceDir: projectDir,
    });
    expect(await read('.gitignore')).toEqual({ kind: 'unchanged' });
  });

  it('reviews a task that removes the setup line and restores the pre-run bytes', async () => {
    const saved = 'one/\n';
    const { projectDir, reader } = await createBase({
      setup: (dir) => write(dir, '.gitignore', saved),
      worktreeSetup: true,
    });
    write(projectDir, '.gitignore', saved);
    const read = await reader();
    expect(await read('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { bytes: Buffer.from(saved + '.splitbrief/\n') },
      current: { bytes: Buffer.from(saved) },
    });
  });

  it('keeps additional user rules beside the setup rule and its separator', async () => {
    const { projectDir, reader } = await createBase({
      worktreeSetup: true,
      setup: (dir) => write(dir, '.gitignore', 'local-build/'),
    });
    appendFileSync(join(projectDir, '.gitignore'), 'dist/\n.splitbrief/\n');
    const read = await reader();
    expect(await read('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { bytes: Buffer.from('local-build/\n.splitbrief/\n') },
      current: { bytes: Buffer.from('local-build/\n.splitbrief/\ndist/\n.splitbrief/\n') },
    });
  });

  it('keeps a user rule at a position where setup would never write it', async () => {
    const saved = 'one/\ntwo/\n';
    const { projectDir, reader } = await createBase({
      setup: (dir) => write(dir, '.gitignore', saved),
    });
    const moved = '.splitbrief/\n' + saved;
    write(projectDir, '.gitignore', moved);
    const read = await reader();
    expect(await read('.gitignore')).toMatchObject({
      kind: 'changed',
      current: { bytes: Buffer.from(moved) },
    });
  });

  it('keeps edits on both sides of the inserted wildcard', async () => {
    const { projectDir, reader } = await createBase({
      worktreeSetup: true,
      setup: (dir) => write(dir, '.gitignore', 'dist/\n!.splitbrief/config.yaml\n'),
    });
    const path = join(projectDir, '.gitignore');
    writeFileSync(path, 'coverage/\n' + readFileSync(path, 'utf8') + 'cache/\n');
    const read = await reader();
    expect(await read('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { bytes: Buffer.from('dist/\n.splitbrief/*\n!.splitbrief/config.yaml\n') },
      current: {
        bytes: Buffer.from('coverage/\ndist/\n.splitbrief/*\n!.splitbrief/config.yaml\ncache/\n'),
      },
    });
  });

  it('keeps an extra wildcard above the setup wildcard and its exception', async () => {
    const exception = '!.splitbrief/config.yaml\n';
    const { projectDir, reader } = await createBase({
      worktreeSetup: true,
      setup: (dir) => write(dir, '.gitignore', exception),
    });
    const path = join(projectDir, '.gitignore');
    const added = '.splitbrief/*\n# project exceptions\n';
    writeFileSync(path, added + readFileSync(path, 'utf8'));
    const read = await reader();
    expect(await read('.gitignore')).toMatchObject({
      kind: 'changed',
      base: { bytes: Buffer.from('.splitbrief/*\n' + exception) },
      current: { bytes: Buffer.from(added + '.splitbrief/*\n' + exception) },
    });
  });

  it('handles prototype-property paths and legacy manifests without recorded modes', async () => {
    const { projectDir, ref, snapshotId, reader } = await createBase({
      init: { 'target.txt': 'same\n', 'legacy.sh': 'echo 1\n' },
      setup: (dir) => {
        symlinkSync('target.txt', join(dir, 'constructor'));
        write(dir, 'legacy.sh', 'echo 2\n', 0o644);
      },
    });

    const read = await reader();
    expect(await read('constructor')).toEqual({ kind: 'unchanged' });
    rmSync(join(projectDir, 'constructor'));
    write(projectDir, 'constructor', 'same\n', 0o644);
    expect(await read('constructor')).toMatchObject({
      kind: 'changed',
      base: { kind: 'symlink', target: 'target.txt' },
      current: { kind: 'file', bytes: Buffer.from('same\n') },
    });

    // Simulate a legacy manifest written before symlinks and file modes were recorded.
    for (const id of [SNAPSHOT_BASELINE_ID, snapshotId]) {
      const manifestFile = snapshotManifestPath(ref, id);
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
      delete manifest.symlinks;
      for (const entry of manifest.fileEntries) delete entry.mode;
      writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    chmodSync(join(projectDir, 'legacy.sh'), 0o755);
    const legacyRead = await reader();
    expect(await legacyRead('legacy.sh')).toEqual({ kind: 'unchanged' });
    rmSync(join(projectDir, 'legacy.sh'));
    symlinkSync('target.txt', join(projectDir, 'legacy.sh'));
    expect(await legacyRead('legacy.sh')).toMatchObject({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('echo 2\n'), mode: undefined },
      current: { kind: 'symlink', target: 'target.txt' },
    });
  });

  it.runIf(process.getuid?.() !== 0)(
    'stops at a linked ancestor before looking inside its inaccessible target',
    async () => {
      const { projectDir, reader } = await createBase({
        init: { 'old/sub/file': 'before' },
      });
      rmSync(join(projectDir, 'old'), { recursive: true });
      const target = join(projectDir, 'private');
      mkdirSync(target, { mode: 0 });
      symlinkSync('private', join(projectDir, 'old'));
      try {
        expect(await (await reader())('old/sub/file')).toMatchObject({
          kind: 'changed',
          base: { kind: 'file', bytes: Buffer.from('before') },
          current: { kind: 'absent' },
        });
      } finally {
        chmodSync(target, 0o700);
      }
    },
  );

  it.runIf(process.getuid?.() !== 0)(
    'preserves a recorded unreadable file and detects a readable replacement',
    async () => {
      const { projectDir, reader } = await createBase({
        setup(dir) {
          write(dir, 'private.txt', 'private', 0);
          write(dir, 'readable.txt', 'before', 0o600);
        },
      });
      const read = await reader();
      chmodSync(join(projectDir, 'readable.txt'), 0);
      await expect(read('readable.txt')).rejects.toMatchObject({ code: 'EACCES' });
      expect(await read('private.txt')).toEqual({ kind: 'unchanged' });
      rmSync(join(projectDir, 'private.txt'));
      write(projectDir, 'private.txt', 'public', 0o644);
      expect(await read('private.txt')).toMatchObject({
        kind: 'new',
        current: { kind: 'file', bytes: Buffer.from('public') },
      });
    },
  );

  it('treats a pre-run nested file whose parent became a regular file as deleted', async () => {
    const { projectDir, reader } = await createBase({
      init: { 'dir/file.txt': 'v1\n' },
      setup: (dir) => {
        write(dir, 'dir/file.txt', 'v2\n', 0o644);
      },
    });

    rmSync(join(projectDir, 'dir'), { recursive: true });
    write(projectDir, 'dir', 'now a file\n', 0o644);

    const read = await reader();
    expect(await read('dir/file.txt')).toEqual({
      kind: 'changed',
      base: { kind: 'file', bytes: Buffer.from('v2\n'), mode: 0o644 },
      current: { kind: 'absent' },
    });
  });
});
