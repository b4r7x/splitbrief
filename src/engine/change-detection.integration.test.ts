import { execFileSync, spawnSync } from 'node:child_process';
import {
  type Dirent,
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createChangeDetector,
  captureChangeDetectorBaseline,
  readCallChanges,
  summarizeChanges,
} from './change-detection.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';

const readdir = vi.hoisted(() =>
  vi.fn<(path: string, options: { withFileTypes: true; encoding: 'utf8' }) => Promise<Dirent[]>>(),
);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: readdir.mockImplementation(actual.readdir) };
});

const KINDS = ['git-status', 'file-hashes'] as const;

const OUTPUT_SINK_PROBE = `
  import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { captureChangeDetectorBaseline, readCallChanges } from ${JSON.stringify(
    new URL('./change-detection.ts', import.meta.url).href,
  )};
  const [dir, kind, edit, report, beforeLink, afterLink] = process.argv.slice(1);
  const link = join(dir, 'link');
  const put = (entry) => {
    if (entry === 'file') writeFileSync(link, 'independent file');
    else if (entry) symlinkSync(entry, link);
  };
  put(beforeLink);
  const start = await captureChangeDetectorBaseline(dir, { kind });
  process.stdout.write('BUILD started\\n');
  process.stderr.write('BUILD diagnostic\\n');
  if (edit) writeFileSync(join(dir, edit), 'writer edit\\n');
  if (beforeLink !== afterLink) {
    rmSync(link, { force: true });
    put(afterLink);
  }
  const changes = await readCallChanges(dir, start);
  const change = changes.entries.get('link');
  writeFileSync(report, JSON.stringify({
    files: changes.files,
    ...(beforeLink === afterLink && { unchanged: start.entries.get('link')?.kind }),
    ...(change && { link: [change.start.kind, change.end.kind] }),
    errors: changes.errors,
  }));
`;

describe.each(KINDS)('%s call-local comparison regressions', (kind) => {
  it.each([
    { sink: 'stdout', beforeLink: '', afterLink: 'run.ndjson', link: ['absent', 'symlink'] },
    { sink: 'stderr', beforeLink: '', afterLink: 'run.err', link: ['absent', 'symlink'] },
    {
      sink: 'separate',
      beforeLink: 'run.ndjson',
      afterLink: 'run.err',
      link: ['symlink', 'symlink'],
    },
    {
      sink: 'shared',
      beforeLink: 'feature.ts',
      afterLink: 'run.ndjson',
      link: ['symlink', 'symlink'],
    },
    {
      sink: 'hard links',
      beforeLink: '',
      afterLink: 'stdout-alias.txt',
      link: ['absent', 'symlink'],
    },
    {
      sink: 'same basename',
      edit: 'nested/run.ndjson',
      beforeLink: 'file',
      afterLink: 'run.ndjson',
      link: ['file', 'symlink'],
    },
    { sink: 'stdout', beforeLink: 'run.ndjson', afterLink: '', link: ['symlink', 'absent'] },
    {
      sink: 'stderr',
      beforeLink: 'run.err',
      afterLink: 'feature.ts',
      link: ['symlink', 'symlink'],
    },
    { sink: 'shared', beforeLink: 'run.ndjson', afterLink: 'file', link: ['symlink', 'file'] },
    { sink: 'stdout', beforeLink: 'run.ndjson', afterLink: 'run.ndjson' },
  ])(
    'compares link $beforeLink to $afterLink with $sink redirected',
    ({ sink, edit, beforeLink, afterLink, link }) => {
      const parent = createTempDir('direct-diff-sinks');
      const dir = join(parent, 'project');
      mkdirSync(dir);
      try {
        createTestGitRepo(dir, { 'feature.ts': 'old\n', 'nested/run.ndjson': 'old copy\n' });
        const stdoutPath = join(dir, 'run.ndjson');
        const stderrPath = join(dir, 'run.err');
        const stdout = sink === 'stderr' ? 'pipe' : openSync(stdoutPath, 'a');
        const stderr =
          sink === 'shared'
            ? stdout
            : ['stderr', 'separate', 'hard links'].includes(sink)
              ? openSync(stderrPath, 'a')
              : 'pipe';
        const report = join(parent, 'report.json');
        try {
          if (sink === 'hard links') {
            linkSync(stdoutPath, join(dir, 'stdout-alias.txt'));
            linkSync(stderrPath, join(dir, 'stderr-alias.txt'));
          }
          const outcome = spawnSync(
            process.execPath,
            [
              '--import',
              'tsx',
              '--input-type=module',
              '--eval',
              OUTPUT_SINK_PROBE,
              dir,
              kind,
              edit ?? '',
              report,
              beforeLink,
              afterLink,
            ],
            { stdio: ['ignore', stdout, stderr], timeout: 20_000 },
          );
          expect(outcome.status, outcome.error?.message ?? outcome.stderr?.toString() ?? '').toBe(
            0,
          );
          expect(JSON.parse(readFileSync(report, 'utf8'))).toEqual({
            files: [...(link === undefined ? [] : ['link']), ...(edit === undefined ? [] : [edit])],
            ...(beforeLink === afterLink && { unchanged: 'symlink' }),
            ...(link !== undefined && { link }),
            errors: [],
          });
        } finally {
          if (typeof stdout === 'number') closeSync(stdout);
          if (typeof stderr === 'number' && stderr !== stdout) closeSync(stderr);
        }
      } finally {
        cleanupTempDir(parent);
      }
    },
  );

  it.each(['file', 'directory', 'becomes ignored', 'stays visible or ignored'] as const)(
    'reports only known edits when ignore visibility changes for a %s',
    async (state) => {
      const dir = createTempDir('direct-diff-ignore');
      try {
        createTestGitRepo(dir, { '.gitignore': 'ignored.txt\nprivate/\nalways.txt\n' });
        mkdirSync(join(dir, 'private'));
        writeFileSync(join(dir, 'ignored.txt'), 'unchanged ignored file\n');
        writeFileSync(join(dir, 'private/nested.txt'), 'unchanged ignored child\n');
        writeFileSync(join(dir, 'visible.txt'), 'visible before\n');
        const store = join(dir, '.splitbrief', 'preimages');
        mkdirSync(store, { recursive: true });
        const before = await captureChangeDetectorBaseline(dir, { kind, store });
        const rules = {
          file: 'private/\nalways.txt\n',
          directory: 'ignored.txt\nalways.txt\n',
          'becomes ignored': 'private/\nalways.txt\nvisible.txt\n',
          'stays visible or ignored': 'private/\nalways.txt\n',
        };
        writeFileSync(join(dir, '.gitignore'), rules[state]);
        writeFileSync(join(dir, 'added.txt'), 'new file\n');
        if (state === 'becomes ignored') writeFileSync(join(dir, 'visible.txt'), 'edited anyway\n');
        if (state === 'stays visible or ignored') {
          rmSync(join(dir, 'visible.txt'));
          writeFileSync(join(dir, 'always.txt'), 'stays excluded\n');
        }
        const changes = await summarizeChanges(await readCallChanges(dir, before));
        expect(changes.files).toEqual([
          '.gitignore',
          'added.txt',
          ...(state === 'becomes ignored' || state === 'stays visible or ignored'
            ? ['visible.txt']
            : []),
        ]);
        expect(changes.diff).toContain('+ new file');
        expect(changes.diff).not.toMatch(/unchanged ignored|stays excluded/u);
        if (state === 'becomes ignored') expect(changes.diff).toContain('+ edited anyway');
        if (state === 'stays visible or ignored')
          expect(changes.diff).toContain('- visible before');
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('uses changes to the staged-copy ignore rules during the call', async () => {
    const parent = createTempDir('direct-diff-ignore-root');
    const dir = join(parent, 'work');
    const ignoreProjectDir = join(parent, 'checkout');
    mkdirSync(dir);
    mkdirSync(ignoreProjectDir);
    try {
      createTestGitRepo(ignoreProjectDir, { '.gitignore': 'private/\n', 'tracked.txt': 'old' });
      writeFileSync(join(dir, '.gitignore'), 'private/\n');
      writeFileSync(join(dir, 'tracked.txt'), 'old');
      mkdirSync(join(dir, 'private'));
      writeFileSync(join(dir, 'private/nested.txt'), 'unchanged outside ignore root\n');
      const store = join(parent, 'preimages');
      mkdirSync(store);
      const before = await captureChangeDetectorBaseline(dir, { kind, ignoreProjectDir, store });
      writeFileSync(join(ignoreProjectDir, '.gitignore'), 'checkout-only.txt\n');
      writeFileSync(join(dir, '.gitignore'), 'private/\nbuild-only.log\n');
      writeFileSync(join(dir, 'checkout-only.txt'), 'visible in the staged copy\n');
      writeFileSync(join(dir, 'build-only.log'), 'ignored in the staged copy\n');
      writeFileSync(join(dir, 'tracked.txt'), 'new');
      const changes = await summarizeChanges(await readCallChanges(dir, before));
      expect(changes.files).toEqual(['.gitignore', 'checkout-only.txt', 'tracked.txt']);
      expect(changes.diff).toContain('- old\n+ new');
      expect(before.entries.has('private/nested.txt')).toBe(false);
    } finally {
      cleanupTempDir(parent);
    }
  });

  it('reports an eligible addition under a directory with ignored children in the checkout', async () => {
    const parent = createTempDir('direct-diff-negated-child');
    const dir = join(parent, 'work');
    const ignoreProjectDir = join(parent, 'checkout');
    const file = 'evals/cassettes/.gitkeep';
    const ignored = 'evals/cassettes/recording.json';
    mkdirSync(join(dir, dirname(file)), { recursive: true });
    mkdirSync(ignoreProjectDir);
    try {
      const rules = 'evals/cassettes/*\n!evals/cassettes/.gitkeep\n';
      createTestGitRepo(ignoreProjectDir, { '.gitignore': rules });
      writeFileSync(join(dir, '.gitignore'), rules);
      const before = await captureChangeDetectorBaseline(dir, { kind, ignoreProjectDir });
      writeFileSync(join(dir, file), 'keep this directory\n');
      writeFileSync(join(dir, ignored), 'ignored recording\n');

      expect(await summarizeChanges(await readCallChanges(dir, before))).toEqual({
        files: [file],
        diff: '+ keep this directory',
        linesAdded: 1,
        linesRemoved: 0,
      });
    } finally {
      cleanupTempDir(parent);
    }
  });

  it.each(['directory to file', 'file to directory'] as const)(
    'keeps known additions and deletions in a %s replacement',
    async (direction) => {
      const dir = createTempDir('direct-diff-path-shape');
      try {
        const single = { node: 'one file\n' };
        const tree = { 'node/child.txt': 'child\n', 'node/nested/leaf.txt': 'leaf\n' };
        const toFile = direction === 'directory to file';
        createTestGitRepo(dir, {
          ...(toFile ? tree : single),
          'deleted.txt': 'ordinary deletion\n',
        });
        const store = join(dir, '.splitbrief', 'preimages');
        mkdirSync(store, { recursive: true });
        const before = await captureChangeDetectorBaseline(dir, { kind, store });
        rmSync(join(dir, 'node'), { recursive: true });
        rmSync(join(dir, 'deleted.txt'));
        if (toFile) {
          writeFileSync(join(dir, 'node'), single.node);
        } else {
          mkdirSync(join(dir, 'node/nested'), { recursive: true });
          for (const [path, content] of Object.entries(tree))
            writeFileSync(join(dir, path), content);
        }
        const observed = await readCallChanges(dir, before);
        const changes = await summarizeChanges(observed);
        expect(observed.errors).toEqual([]);
        expect(changes).toMatchObject({
          files: ['deleted.txt', 'node', 'node/child.txt', 'node/nested/leaf.txt'],
          linesAdded: toFile ? 1 : 2,
          linesRemoved: toFile ? 3 : 2,
          diff: [
            'deleted.txt',
            '- ordinary deletion',
            'node',
            toFile ? '+ one file' : '- one file',
            'node/child.txt',
            toFile ? '- child' : '+ child',
            'node/nested/leaf.txt',
            toFile ? '- leaf' : '+ leaf',
          ].join('\n'),
        });
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('handles filename-only comparisons without retaining bytes of an unchanged large binary', async () => {
    const dir = createTempDir('direct-diff-fingerprints');
    try {
      createTestGitRepo(dir, { 'run.sh': 'echo old\n' });
      const binary = join(dir, 'large.bin');
      writeFileSync(binary, Buffer.from([0, 255]));
      truncateSync(binary, 16 * 1024 * 1024);
      symlinkSync('run.sh', join(dir, 'link'));
      const before = await captureChangeDetectorBaseline(dir, { kind });
      expect(before.entries.get('large.bin')).toMatchObject({
        kind: 'file',
        sha256: expect.any(String),
      });
      const binaryStart = before.entries.get('large.bin');
      expect(binaryStart !== undefined && Object.hasOwn(binaryStart, 'bytes')).toBe(false);
      chmodSync(join(dir, 'run.sh'), 0o755);
      rmSync(join(dir, 'link'));
      symlinkSync('missing', join(dir, 'link'));
      const observed = await readCallChanges(dir, before);
      expect(observed.files).toEqual(['link', 'run.sh']);
      expect(observed.entries.get('run.sh')?.end).not.toHaveProperty('bytes');
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('call-start exclusions under Git rules', () => {
  it('excludes unchanged dependencies after the node_modules ignore rule is removed', async () => {
    const dir = createTempDir('direct-diff-dependencies');
    try {
      createTestGitRepo(dir, { '.gitignore': 'node_modules/\n' });
      mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'export {};\n');

      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
      writeFileSync(join(dir, '.gitignore'), '');

      const changes = await readCallChanges(dir, before);
      expect(changes.files).toEqual(['.gitignore']);
      expect(changes.errors).toEqual([]);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('reports an edited dependency with its call-start text after the ignore rule is removed', async () => {
    const dir = createTempDir('direct-diff-dependency-edit');
    try {
      createTestGitRepo(dir, { '.gitignore': 'node_modules/\n' });
      const dep = 'node_modules/dep/index.js';
      mkdirSync(join(dir, dirname(dep)), { recursive: true });
      writeFileSync(join(dir, dep), 'export const version = 1;');
      writeFileSync(join(dir, 'node_modules/dep/README.md'), 'unchanged\n');
      const store = join(dir, '.splitbrief', 'preimages');
      mkdirSync(store, { recursive: true });

      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status', store });
      writeFileSync(join(dir, '.gitignore'), '');
      writeFileSync(join(dir, dep), 'export const version = 2;');

      const changes = await summarizeChanges(await readCallChanges(dir, before));
      expect(changes).toEqual({
        files: ['.gitignore', dep],
        diff: [
          '.gitignore',
          '- node_modules/',
          dep,
          '- export const version = 1;',
          '+ export const version = 2;',
        ].join('\n'),
        linesAdded: 1,
        linesRemoved: 2,
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it.each(['node_modules/dep', 'vendor/node_modules/dep'])(
    'reports an addition to %s after the ignore rules are removed',
    async (dep) => {
      const dir = createTempDir('direct-diff-dependency-addition');
      try {
        createTestGitRepo(dir, { '.gitignore': 'node_modules/\nvendor/\n' });
        mkdirSync(join(dir, dep), { recursive: true });
        writeFileSync(join(dir, dep, 'index.js'), 'export {};\n');

        const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
        writeFileSync(join(dir, '.gitignore'), '');
        const added = `${dep}/README.md`;
        writeFileSync(join(dir, added), 'New dependency documentation\n');

        const changes = await readCallChanges(dir, before);
        expect(changes.files).toEqual(['.gitignore', added]);
        expect(changes.errors).toEqual([]);
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('warns about the Git preimage when a regular file replaces an untracked FIFO', async () => {
    const dir = createTempDir('direct-diff-unsupported-entry');
    const file = 'nested/build-output';
    try {
      createTestGitRepo(dir);
      mkdirSync(join(dir, 'nested'));
      execFileSync('mkfifo', [join(dir, file)]);

      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
      rmSync(join(dir, file));
      writeFileSync(join(dir, file), 'BUILD output\n');

      const changes = await readCallChanges(dir, before);
      expect(changes.errors).toEqual([
        `Could not read ${file} before BUILD. Invalid snapshot entry '${file}': must be a regular file`,
      ]);
      expect(await summarizeChanges(changes)).toEqual({ files: [file] });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('warns about the Git preimage when a FIFO is replaced and its parent becomes visible', async () => {
    const dir = createTempDir('direct-diff-ignored-unsupported-entry');
    const file = 'nested/build-output';
    const store = join(dir, '.splitbrief', 'preimages');
    try {
      createTestGitRepo(dir, { '.gitignore': 'nested/\n' });
      mkdirSync(store, { recursive: true });
      mkdirSync(join(dir, 'nested'));
      execFileSync('mkfifo', [join(dir, file)]);
      writeFileSync(join(dir, 'nested/unchanged.txt'), 'ignored sibling\n');

      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status', store });
      writeFileSync(join(dir, '.gitignore'), '');
      rmSync(join(dir, file));
      writeFileSync(join(dir, file), 'BUILD output\n');

      const changes = await readCallChanges(dir, before);
      expect(changes.files).toEqual(['.gitignore', file]);
      expect(changes.errors).toEqual([
        `Could not read ${file} before BUILD. Invalid snapshot entry '${file}': must be a regular file`,
      ]);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('captures a Git baseline when a directory disappears after its parent is listed', async () => {
    const dir = createTempDir('direct-diff-disappearing-directory');
    const disappearing = join(dir, 'completed-build');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    try {
      createTestGitRepo(dir, { 'feature.ts': 'old\n' });
      mkdirSync(disappearing);
      readdir.mockImplementation(async (path, options) => {
        const entries = await actual.readdir(path, options);
        if (path === dir) rmdirSync(disappearing);
        return entries;
      });

      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
      writeFileSync(join(dir, 'feature.ts'), 'writer edit\n');

      const changes = await readCallChanges(dir, before);
      expect(changes.files).toEqual(['feature.ts']);
      expect(changes.errors).toEqual([]);
    } finally {
      readdir.mockImplementation(actual.readdir);
      cleanupTempDir(dir);
    }
  });

  it.each([
    {
      state: 'only ignored children',
      kind: 'git-status',
      rules: '*.ts\n',
      existing: ['run/body.ts'],
      newPath: 'run/new.md',
    },
    {
      state: 'mixed siblings',
      kind: 'git-status',
      rules: '*.ts\n',
      existing: ['run/cache/body.ts', 'run/guide.md'],
      newPath: 'run/cache/new.md',
    },
    {
      state: 'nested addition',
      kind: 'git-status',
      rules: '*.ts\n',
      existing: ['run/old/deep/body.ts'],
      newPath: 'run/new/deep/new.md',
    },
    ...KINDS.map((kind) => ({
      state: 'negated pattern',
      kind,
      rules: 'run/*\n!run/kept/\nrun/kept/*\n!run/kept/*.md\n',
      existing: ['run/kept/body.ts'],
      newPath: 'run/kept/new.md',
    })),
  ] as const)(
    'reports a $kind eligible addition with $state',
    async ({ kind, rules, existing, newPath }) => {
      const dir = createTempDir('direct-diff-git-exclusions');
      try {
        createTestGitRepo(dir, { '.gitignore': rules });
        for (const path of existing) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), 'existing\n');
        }
        const before = await captureChangeDetectorBaseline(dir, { kind });
        mkdirSync(dirname(join(dir, newPath)), { recursive: true });
        writeFileSync(join(dir, newPath), 'new\n');
        expect((await readCallChanges(dir, before)).files).toEqual([newPath]);
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('keeps an excluded directory and exact excluded children out when the rules change', async () => {
    const dir = createTempDir('direct-diff-git-exclusions');
    try {
      createTestGitRepo(dir, { '.gitignore': '*.ts\n/run/private/\n' });
      mkdirSync(join(dir, 'run/private'), { recursive: true });
      writeFileSync(join(dir, 'run/body.ts'), 'old ignored file\n');
      writeFileSync(join(dir, 'run/private/old.txt'), 'old ignored child\n');
      const before = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
      writeFileSync(join(dir, '.gitignore'), '');
      writeFileSync(join(dir, 'run/private/new.md'), 'unknown preimage\n');
      writeFileSync(join(dir, 'run/visible.md'), 'known addition\n');
      expect((await readCallChanges(dir, before)).files).toEqual(['.gitignore', 'run/visible.md']);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('file-hash change detection', () => {
  it('reports a mode-only change and every symlink change from a file-hashes baseline', async () => {
    const dir = createTempDir('change-detect-links');
    try {
      createTestGitRepo(dir, {
        'cli.js': 'run\n',
        'a.txt': 'same\n',
        'b.txt': 'same\n',
        'keep.txt': 'keep\n',
      });
      symlinkSync('a.txt', join(dir, 'retargeted'));
      symlinkSync('a.txt', join(dir, 'removed'));
      symlinkSync('a.txt', join(dir, 'replaced'));
      chmodSync(join(dir, 'cli.js'), 0o644);
      const baseline = await captureChangeDetectorBaseline(dir, { kind: 'file-hashes' });
      const detect = createChangeDetector('Direct implementer');
      expect(await detect((await readCallChanges(dir, baseline)).files)).toMatchObject({
        changed: false,
      });

      chmodSync(join(dir, 'cli.js'), 0o755);
      expect(await detect((await readCallChanges(dir, baseline)).files)).toEqual({
        changed: true,
        output: '',
      });
      symlinkSync('keep.txt', join(dir, 'created'));
      rmSync(join(dir, 'retargeted'));
      symlinkSync('b.txt', join(dir, 'retargeted'));
      rmSync(join(dir, 'removed'));
      rmSync(join(dir, 'replaced'));
      writeFileSync(join(dir, 'replaced'), 'same\n');

      expect(await summarizeChanges(await readCallChanges(dir, baseline))).toEqual({
        files: ['cli.js', 'created', 'removed', 'replaced', 'retargeted'],
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('reports a symlink retargeted between files with the same bytes from a git-status baseline', async () => {
    const dir = createTempDir('change-detect-git-link');
    try {
      createTestGitRepo(dir, { 'a.txt': 'same\n', 'b.txt': 'same\n' });
      symlinkSync('a.txt', join(dir, 'link'));
      const baseline = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });

      rmSync(join(dir, 'link'));
      symlinkSync('b.txt', join(dir, 'link'));

      expect((await readCallChanges(dir, baseline)).files).toEqual(['link']);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it.each(['clean', 'dirty-content', 'dirty-mode'] as const)(
    'detects a mode-only change from a %s git-status baseline',
    async (initial) => {
      const dir = createTempDir('change-detect-mode');
      try {
        createTestGitRepo(dir, { 'script.sh': 'echo hello\n' });
        const file = join(dir, 'script.sh');
        chmodSync(file, initial === 'dirty-mode' ? 0o755 : 0o644);
        if (initial === 'dirty-content') writeFileSync(file, 'echo changed\n');
        const baseline = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
        const detect = createChangeDetector('Direct implementer');
        expect(await detect((await readCallChanges(dir, baseline)).files)).toMatchObject({
          changed: false,
        });

        chmodSync(file, initial === 'dirty-mode' ? 0o644 : 0o755);

        expect(await detect((await readCallChanges(dir, baseline)).files)).toEqual({
          changed: true,
          output: '',
        });
        expect(await summarizeChanges(await readCallChanges(dir, baseline))).toEqual({
          files: ['script.sh'],
          linesAdded: 0,
          linesRemoved: 0,
        });
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it.each(['clean', 'dirty'] as const)(
    'detects a binary-only change from a %s git-status baseline',
    async (initial) => {
      const dir = createTempDir('change-detect-binary');
      try {
        createTestGitRepo(dir, { 'data.bin': Buffer.from([0x00, 0x80]) });
        const file = join(dir, 'data.bin');
        if (initial === 'dirty') writeFileSync(file, Buffer.from([0x00, 0x82]));
        const baseline = await captureChangeDetectorBaseline(dir, { kind: 'git-status' });
        const detect = createChangeDetector('Direct implementer');
        expect(await detect((await readCallChanges(dir, baseline)).files)).toMatchObject({
          changed: false,
        });

        writeFileSync(file, Buffer.from([0x00, 0x81]));

        expect(await detect((await readCallChanges(dir, baseline)).files)).toEqual({
          changed: true,
          output: '',
        });
        expect(await summarizeChanges(await readCallChanges(dir, baseline))).toEqual({
          files: ['data.bin'],
          linesAdded: 0,
          linesRemoved: 0,
        });
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it.each(['git-status', 'file-hashes'] as const)(
    'publishes the call-local diff for %s, checkout, ordered edits',
    async (kind) => {
      const dir = createTempDir('change-detect-files');
      try {
        createTestGitRepo(dir, {
          'src/text.js': 'old source\n',
          'test/text.test.js': 'old test\n',
          'src/untouched.js': 'clean\n',
        });
        writeFileSync(join(dir, 'src/text.js'), 'dirty source\n');
        writeFileSync(join(dir, 'src/untouched.js'), 'dirty and untouched\n');
        const store = join(dir, '.splitbrief', 'preimages');
        mkdirSync(store, { recursive: true });
        const baseline = await captureChangeDetectorBaseline(dir, { kind, store });
        writeFileSync(join(dir, 'src/text.js'), 'new source\nsecond line\n');
        writeFileSync(join(dir, 'test/text.test.js'), 'new test\n');
        writeFileSync(join(dir, 'z-extra.js'), 'extra');
        writeFileSync(join(dir, 'a-extra.js'), 'extra');

        const observed = await readCallChanges(dir, baseline);
        const changes = await summarizeChanges(observed, ['src/text.js', 'test/text.test.js']);
        expect(changes).toEqual({
          files: ['src/text.js', 'test/text.test.js', 'a-extra.js', 'z-extra.js'],
          diff: [
            'src/text.js',
            '- dirty source',
            '+ new source',
            '+ second line',
            '  ',
            'test/text.test.js',
            '- old test',
            '+ new test',
            '  ',
            'a-extra.js',
            '+ extra',
            'z-extra.js',
            '+ extra',
          ].join('\n'),
          linesAdded: 5,
          linesRemoved: 2,
        });
        expect(await createChangeDetector('Direct implementer')(observed.files)).toEqual({
          changed: true,
          output: '',
        });
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('ignores files matched by the original project gitignore when staged copy has no git metadata', async () => {
    const projectDir = createTempDir('change-detect-ignore-project');
    const stagedDir = createTempDir('change-detect-ignore-staged');
    try {
      createTestGitRepo(projectDir);
      writeFileSync(join(projectDir, '.gitignore'), 'dist/\n*.log\n');
      writeFileSync(join(stagedDir, '.gitignore'), 'dist/\n*.log\n');
      mkdirSync(join(stagedDir, 'src'), { recursive: true });
      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = true;\n');
      expect(existsSync(join(stagedDir, '.git'))).toBe(false);

      const baseline = await captureChangeDetectorBaseline(stagedDir, {
        ignoreProjectDir: projectDir,
      });
      const detect = createChangeDetector('Direct implementer');

      mkdirSync(join(stagedDir, 'dist'), { recursive: true });
      writeFileSync(join(stagedDir, 'dist', 'bundle.js'), 'ignored output\n');
      writeFileSync(join(stagedDir, 'debug.log'), 'ignored log\n');
      expect(await detect((await readCallChanges(stagedDir, baseline)).files)).toEqual({
        changed: false,
        output: 'Direct implementer exited without changing any files',
        reason: 'no-files-changed',
      });

      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = false;\n');
      expect(await detect((await readCallChanges(stagedDir, baseline)).files)).toEqual({
        changed: true,
        output: '',
      });
    } finally {
      cleanupTempDir(stagedDir);
      cleanupTempDir(projectDir);
    }
  });

  it('reports a change when a new non-ignored file appears against the baseline', async () => {
    const stagedDir = createTempDir('change-detect-new-file');
    try {
      mkdirSync(join(stagedDir, 'src'), { recursive: true });
      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = true;\n');
      expect(existsSync(join(stagedDir, '.git'))).toBe(false);

      const baseline = await captureChangeDetectorBaseline(stagedDir);
      expect(baseline.kind).toBe('file-hashes');
      const detect = createChangeDetector('Direct implementer');

      writeFileSync(join(stagedDir, 'src', 'added.ts'), 'export const added = true;\n');
      const changed = await detect((await readCallChanges(stagedDir, baseline)).files);
      expect(changed).toEqual({ changed: true, output: '' });
      expect('reason' in changed).toBe(false);
    } finally {
      cleanupTempDir(stagedDir);
    }
  });

  it('reports a change when a baseline-tracked file is deleted', async () => {
    const stagedDir = createTempDir('change-detect-deleted-file');
    try {
      mkdirSync(join(stagedDir, 'src'), { recursive: true });
      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = true;\n');
      expect(existsSync(join(stagedDir, '.git'))).toBe(false);

      const baseline = await captureChangeDetectorBaseline(stagedDir);
      expect(baseline.kind).toBe('file-hashes');
      const detect = createChangeDetector('Direct implementer');

      rmSync(join(stagedDir, 'src', 'app.ts'));
      expect(await detect((await readCallChanges(stagedDir, baseline)).files)).toEqual({
        changed: true,
        output: '',
      });
    } finally {
      cleanupTempDir(stagedDir);
    }
  });

  it('detects a rewrite of a file the workspace was already dirty in when the caller declares the kind', async () => {
    const repoDir = createTempDir('change-detect-already-dirty');
    try {
      createTestGitRepo(repoDir, { 'src/app.ts': 'export const app = true;\n' });
      writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const app = 1;\n');
      expect(existsSync(join(repoDir, '.git'))).toBe(true);

      const inferred = await captureChangeDetectorBaseline(repoDir);
      expect(inferred).toMatchObject({ kind: 'git-status', files: ['src/app.ts'] });
      const declared = await captureChangeDetectorBaseline(repoDir, { kind: 'file-hashes' });
      expect(declared.kind).toBe('file-hashes');
      const detect = createChangeDetector('Direct implementer');

      writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const app = 2;\n');

      expect(await detect((await readCallChanges(repoDir, declared)).files)).toEqual({
        changed: true,
        output: '',
      });
      expect(await detect((await readCallChanges(repoDir, inferred)).files)).toEqual({
        changed: true,
        output: '',
      });
    } finally {
      cleanupTempDir(repoDir);
    }
  });

  it('uses the file-hash baseline for a staged dir nested inside a parent git repo', async () => {
    const repoDir = createTempDir('change-detect-parent-repo');
    try {
      createTestGitRepo(repoDir);
      // Staged copy lives inside the parent repo but carries no .git of its own,
      // mirroring a staging dir created under a TMPDIR that sits in a git repo.
      const stagedDir = join(repoDir, 'staged');
      mkdirSync(join(stagedDir, 'src'), { recursive: true });
      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = true;\n');
      expect(existsSync(join(stagedDir, '.git'))).toBe(false);

      const baseline = await captureChangeDetectorBaseline(stagedDir);
      expect(baseline.kind).toBe('file-hashes');

      const detect = createChangeDetector('Direct implementer');
      writeFileSync(join(stagedDir, 'src', 'app.ts'), 'export const app = false;\n');
      expect(await detect((await readCallChanges(stagedDir, baseline)).files)).toEqual({
        changed: true,
        output: '',
      });
    } finally {
      cleanupTempDir(repoDir);
    }
  });
});
