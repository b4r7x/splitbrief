import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { splitDiffByFile, summarizeDiff } from './diff-sections.js';
import { diffFileEntries } from './entry-diff.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) cleanupTempDir(dir);
});

function gitNoIndexDiffForPath(input: { path: string; before: string; after: string }): string {
  const dir = createTempDir('entry-diff-git-ref');
  dirs.push(dir);
  for (const [side, content] of [
    ['a', input.before],
    ['b', input.after],
  ] as const) {
    const target = join(dir, side, input.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const result = spawnSync(
    'git',
    [
      '-c',
      'core.quotePath=true',
      'diff',
      '--no-index',
      '--no-prefix',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--unified=0',
      '--',
      'a',
      'b',
    ],
    { cwd: dir, encoding: 'utf8', stdio: 'pipe' },
  );
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git diff --no-index exited with ${String(result.status)}: ${result.stderr}`);
  }
  return result.stdout;
}

describe('diffFileEntries', () => {
  it('quotes non-ASCII and whitespace paths in Git format', async () => {
    const diff = await diffFileEntries({
      path: 'docs/café notes.md',
      before: null,
      after: { bytes: Buffer.from('hello\n'), mode: 0o644 },
    });
    expect(diff).toContain(
      'diff --git "a/docs/caf\\303\\251 notes.md" "b/docs/caf\\303\\251 notes.md"',
    );
    expect(diff).toContain('+hello');
    expect(diff).toContain('new file mode 100644');
  });

  it('reports binary contents rather than decoding them as text', async () => {
    const diff = await diffFileEntries({
      path: 'image.bin',
      before: null,
      after: { bytes: Buffer.from([0, 255, 1]), mode: 0o644 },
    });
    expect(diff).toContain('Binary files');
  });

  it('rejects paths outside its captured-entry directories', async () => {
    await expect(
      diffFileEntries({
        path: '../escape',
        before: null,
        after: { bytes: Buffer.from('hello'), mode: 0o644 },
      }),
    ).rejects.toMatchObject({ kind: 'path-confined-escape' });
  });

  it('diffs a link to its own directory without treating it as a directory operand', async () => {
    const diff = await diffFileEntries({ path: 'old', before: null, after: { target: '.' } });
    expect(diff).toContain('new file mode 120000');
    expect(diff).toContain('+.');
  });

  it('diffs a symlink by its target: create, retarget, delete and a file it replaced', async () => {
    const file = { bytes: Buffer.from('readme\n'), mode: 0o644 };
    const created = await diffFileEntries({
      path: 'docs/readme.md',
      before: null,
      after: { target: '../README.md' },
    });
    expect(created).toContain('new file mode 120000');
    expect(created).toContain('+../README.md');
    const retargeted = await diffFileEntries({
      path: 'docs/readme.md',
      before: { target: '../README.md' },
      after: { target: '../CHANGELOG.md' },
    });
    expect(retargeted).toMatch(/^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/m);
    expect(retargeted).toContain('-../README.md');
    expect(retargeted).toContain('+../CHANGELOG.md');
    const deleted = await diffFileEntries({
      path: 'docs/readme.md',
      before: { target: '../README.md' },
      after: null,
    });
    expect(deleted).toContain('deleted file mode 120000');
    const replaced = await diffFileEntries({
      path: 'docs/readme.md',
      before: file,
      after: { target: '../README.md' },
    });
    expect(replaced).toContain('deleted file mode 100644');
    expect(replaced).toContain('new file mode 120000');
    expect(replaced.match(/^diff --git .*$/gm)).toEqual([
      'diff --git a/docs/readme.md b/docs/readme.md',
      'diff --git a/docs/readme.md b/docs/readme.md',
    ]);
  });

  it.each([
    ['double dollar', 'file$$.txt', false],
    ['matched-substring dollar', 'file$&.txt', false],
    ['post-match dollar', "file$'.txt", false],
    ['pre-match dollar', 'file$`.txt', false],
    ['numbered capture dollar', 'file$1.txt', false],
    ['backtick', 'file`.txt', false],
    ['backslash and backtick', 'file\\`.txt', true],
    ['plain name', 'plain.txt', false],
    ['space', 'dir/with space.txt', false],
    ['tab', 'dir/has\ttab.txt', true],
    ['quote', 'dir/has"quote.txt', true],
    ['backslash', 'dir/has\\slash.txt', true],
    ['non-ASCII UTF-8', 'café.txt', true],
    ['newline', 'dir/has\nnewline.txt', true],
    ['carriage return', 'dir/has\rcr.txt', true],
    ['other named C control escapes', 'dir/a\x07\b\x0b\fb.txt', true],
    ['octal control escapes and DEL', 'dir/c\x01\x7f.txt', true],
    ['quote and backslash', 'dir/quote"and\\slash.txt', true],
  ])('matches git diff --no-index header line for %s (%s)', async (_, name, quoted) => {
    const before = 'before\n';
    const after = 'after\n';
    const gitDiff = gitNoIndexDiffForPath({ path: name, before, after });
    const entryDiff = await diffFileEntries({
      path: name,
      before: { bytes: Buffer.from(before), mode: 0o644 },
      after: { bytes: Buffer.from(after), mode: 0o644 },
    });

    const entryHeader = entryDiff.split('\n')[0] ?? '';
    expect(entryHeader).toBe(gitDiff.split('\n')[0]);
    expect(entryHeader.startsWith('diff --git "')).toBe(quoted);
    expect(splitDiffByFile(entryDiff).map(({ before: b, after: a }) => [b, a])).toEqual([
      [name, name],
    ]);
    expect(summarizeDiff(entryDiff)).toEqual(summarizeDiff(gitDiff));
  });

  it('keeps both section headers literal when a file with $` is replaced by a symlink', async () => {
    const name = 'file$`.txt';
    const replaced = await diffFileEntries({
      path: name,
      before: { bytes: Buffer.from('before\n'), mode: 0o644 },
      after: { target: 'other.txt' },
    });

    expect(replaced.match(/^diff --git .*$/gm)).toEqual([
      `diff --git a/${name} b/${name}`,
      `diff --git a/${name} b/${name}`,
    ]);
    expect(splitDiffByFile(replaced).map(({ before, after }) => [before, after])).toEqual([
      [name, name],
      [name, name],
    ]);
  });
});
