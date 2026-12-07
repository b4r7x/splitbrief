import { describe, expect, it } from 'vitest';
import { splitDiffByFile, summarizeDiff } from './diff-sections.js';

describe('splitDiffByFile', () => {
  it('splits a diff into one section per file with both paths', () => {
    const first =
      'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
    const second = 'diff --git a/docs/my notes.md b/docs/my notes.md\nnew file mode 100644\n';
    expect(splitDiffByFile(first + second)).toEqual([
      { before: 'src/a.ts', after: 'src/a.ts', diff: first },
      { before: 'docs/my notes.md', after: 'docs/my notes.md', diff: second },
    ]);
  });

  it('reads a header where git quoted only one of the two paths', () => {
    // Git C-quotes each path on its own: a rename from an ASCII name to a non-ASCII one quotes only
    // the new name.
    const rename =
      'diff --git a/plain.txt "b/caf\\303\\251.txt"\nsimilarity index 100%\nrename from plain.txt\nrename to "caf\\303\\251.txt"\n';
    expect(splitDiffByFile(rename)).toEqual([
      { before: 'plain.txt', after: 'café.txt', diff: rename },
    ]);
  });

  it.each([
    [
      'added file under project b/',
      'project b/package.json',
      'diff --git a/project b/package.json b/project b/package.json\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/project b/package.json\t\n@@ -0,0 +1 @@\n+{}\n',
    ],
    [
      'mode-only change under project b/',
      'project b/script.sh',
      'diff --git a/project b/script.sh b/project b/script.sh\nold mode 100644\nnew mode 100755\n',
    ],
    [
      'empty file under project b/',
      'project b/empty.txt',
      'diff --git a/project b/empty.txt b/project b/empty.txt\nnew file mode 100644\nindex 0000000..e69de29\n',
    ],
    [
      'binary file under project b/',
      'project b/icon.png',
      'diff --git a/project b/icon.png b/project b/icon.png\nindex 1111111..2222222 100644\nBinary files a/project b/icon.png and b/project b/icon.png differ\n',
    ],
    [
      'multiple b/ segments',
      'a b/b/c b/file.txt',
      'diff --git a/a b/b/c b/file.txt b/a b/b/c b/file.txt\nnew file mode 100644\n',
    ],
    [
      'leading space and b/',
      ' b/file.txt',
      'diff --git a/ b/file.txt b/ b/file.txt\nnew file mode 100644\n',
    ],
    [
      'trailing space with b/',
      'a b/trail ',
      'diff --git a/a b/trail  b/a b/trail \nindex 1111111..2222222 100644\n--- a/a b/trail \t\n+++ b/a b/trail \t\n@@ -1 +1 @@\n-1\n+2\n',
    ],
    [
      'unquoted Unicode with b/ (core.quotePath=false)',
      'café b/file.txt',
      'diff --git a/café b/file.txt b/café b/file.txt\nindex 1111111..2222222 100644\n--- a/café b/file.txt\t\n+++ b/café b/file.txt\t\n@@ -1 +1 @@\n-1\n+2\n',
    ],
    [
      'plain unquoted Unicode (core.quotePath=false)',
      'dir/café.txt',
      'diff --git a/dir/café.txt b/dir/café.txt\nindex 1111111..2222222 100644\n--- a/dir/café.txt\n+++ b/dir/café.txt\n@@ -1 +1 @@\n-1\n+2\n',
    ],
  ])('parses unquoted same-file header with %s', (_, path, section) => {
    expect(splitDiffByFile(section)).toEqual([{ before: path, after: path, diff: section }]);
  });

  it.each([
    [
      'tab escape',
      'dir/has\ttab.txt',
      'diff --git "a/dir/has\\ttab.txt" "b/dir/has\\ttab.txt"\nnew file mode 100644\n',
    ],
    [
      'newline escape',
      'dir/has\nnewline.txt',
      'diff --git "a/dir/has\\nnewline.txt" "b/dir/has\\nnewline.txt"\nnew file mode 100644\n',
    ],
    [
      'carriage return escape',
      'dir/has\rcr.txt',
      'diff --git "a/dir/has\\rcr.txt" "b/dir/has\\rcr.txt"\nnew file mode 100644\n',
    ],
    [
      'other C control escapes (\\a \\b \\f \\v)',
      'dir/a\x07\b\f\x0bb.txt',
      'diff --git "a/dir/a\\a\\b\\f\\vb.txt" "b/dir/a\\a\\b\\f\\vb.txt"\nnew file mode 100644\n',
    ],
    [
      'octal control escapes including DEL and entry-diff tab',
      'dir/c\x01\t\x7f.txt',
      'diff --git "a/dir/c\\001\\011\\177.txt" "b/dir/c\\001\\011\\177.txt"\nnew file mode 100644\n',
    ],
    [
      'literal backslash before octal digits',
      'dir/a\\101b.txt',
      'diff --git "a/dir/a\\\\101b.txt" "b/dir/a\\\\101b.txt"\nnew file mode 100644\n',
    ],
    [
      'literal backslash before letter t',
      'dir/a\\tb.txt',
      'diff --git "a/dir/a\\\\tb.txt" "b/dir/a\\\\tb.txt"\nnew file mode 100644\n',
    ],
    [
      'literal backslash before a real tab',
      'dir/a\\\tb.txt',
      'diff --git "a/dir/a\\\\\\tb.txt" "b/dir/a\\\\\\tb.txt"\nnew file mode 100644\n',
    ],
    [
      'trailing backslash before closing quote',
      'dir/slash\\',
      'diff --git "a/dir/slash\\\\" "b/dir/slash\\\\"\nnew file mode 100644\n',
    ],
    [
      'octal UTF-8 with quote (core.quotePath=true)',
      'dir/café "quoted".txt',
      'diff --git "a/dir/caf\\303\\251 \\"quoted\\".txt" "b/dir/caf\\303\\251 \\"quoted\\".txt"\nnew file mode 100644\n',
    ],
    [
      'octal 4-byte UTF-8 emoji (core.quotePath=true)',
      'dir/🚀.txt',
      'diff --git "a/dir/\\360\\237\\232\\200.txt" "b/dir/\\360\\237\\232\\200.txt"\nnew file mode 100644\n',
    ],
    [
      'literal Unicode inside quotes (core.quotePath=false)',
      'dir/café "quoted".txt',
      'diff --git "a/dir/café \\"quoted\\".txt" "b/dir/café \\"quoted\\".txt"\nnew file mode 100644\n',
    ],
    [
      'literal multi-byte and astral Unicode inside quotes (core.quotePath=false)',
      'dir/🚀 "łódź".txt',
      'diff --git "a/dir/🚀 \\"łódź\\".txt" "b/dir/🚀 \\"łódź\\".txt"\nnew file mode 100644\n',
    ],
  ])('decodes quoted header with %s', (_, path, section) => {
    expect(splitDiffByFile(section)).toEqual([{ before: path, after: path, diff: section }]);
  });

  it.each([
    [
      'unquoted rename with b/ on both sides',
      'project b/old.txt',
      'other b/new.txt',
      'diff --git a/project b/old.txt b/other b/new.txt\nsimilarity index 100%\nrename from project b/old.txt\nrename to other b/new.txt\n',
    ],
    [
      'unquoted copy with b/ on the destination',
      'plain/src.txt',
      'project b/dest.txt',
      'diff --git a/plain/src.txt b/project b/dest.txt\nsimilarity index 100%\ncopy from plain/src.txt\ncopy to project b/dest.txt\n',
    ],
    [
      'midpoint-collision rename where before !== after',
      'x',
      'y b/x b/y',
      'diff --git a/x b/y b/x b/y\nsimilarity index 100%\nrename from x\nrename to y b/x b/y\n',
    ],
    [
      'unquoted b/ source renamed to quoted literal Unicode (core.quotePath=false)',
      'project b/old.txt',
      'project b/café "q".txt',
      'diff --git a/project b/old.txt "b/project b/café \\"q\\".txt"\nsimilarity index 100%\nrename from project b/old.txt\nrename to "project b/café \\"q\\".txt"\n',
    ],
    [
      'quoted control-char source renamed to unquoted b/ destination',
      'dir/has\ttab.txt',
      'project b/after.txt',
      'diff --git "a/dir/has\\ttab.txt" b/project b/after.txt\nsimilarity index 100%\nrename from "dir/has\\ttab.txt"\nrename to project b/after.txt\n',
    ],
    [
      'ambiguous unquoted two-file diff with trailing tabs in file markers',
      'left b/old.txt',
      'right b/new.txt',
      'diff --git a/left b/old.txt b/right b/new.txt\nindex 3367afd..3e75765 100644\n--- a/left b/old.txt\t\n+++ b/right b/new.txt\t\n@@ -1 +1 @@\n-old\n+new\n',
    ],
    [
      'ambiguous unquoted two-file diff that collides with the midpoint rule',
      'left b/right b/left',
      'right',
      'diff --git a/left b/right b/left b/right\nindex 3367afd..3e75765 100644\n--- a/left b/right b/left\t\n+++ b/right\n@@ -1 +1 @@\n-old\n+new\n',
    ],
    [
      'ambiguous unquoted two-file diff with trailing spaces before marker tabs',
      'left b/trail ',
      'right b/end ',
      'diff --git a/left b/trail  b/right b/end \nindex 3367afd..3e75765 100644\n--- a/left b/trail \t\n+++ b/right b/end \t\n@@ -1 +1 @@\n-old\n+new\n',
    ],
    [
      'ambiguous unquoted header resolved from quoted file markers',
      'café b/old.txt',
      'right b/café.txt',
      'diff --git a/café b/old.txt b/right b/café.txt\nindex 3367afd..3e75765 100644\n--- "a/caf\\303\\251 b/old.txt"\t\n+++ "b/right b/caf\\303\\251.txt"\t\n@@ -1 +1 @@\n-old\n+new\n',
    ],
    [
      'ambiguous unquoted header resolved when minus marker is /dev/null',
      'left b/right b/left',
      'right',
      'diff --git a/left b/right b/left b/right\nnew file mode 100644\nindex 0000000..3e75765\n--- /dev/null\n+++ b/right\n@@ -0,0 +1 @@\n+new\n',
    ],
    [
      'ambiguous unquoted header resolved when plus marker is /dev/null',
      'left b/right b/left',
      'right',
      'diff --git a/left b/right b/left b/right\ndeleted file mode 100644\nindex 3367afd..0000000\n--- a/left b/right b/left\t\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n',
    ],
  ])('parses %s', (_, before, after, section) => {
    expect(splitDiffByFile(section)).toEqual([{ before, after, diff: section }]);
  });

  it('ignores fake file markers inside a hunk body when no header markers precede @@', () => {
    const section = [
      'diff --git a/left b/right b/left b/right',
      '@@ -1 +1 @@',
      '--- a/left b/right b/left\t',
      '+++ b/right',
      '',
    ].join('\n');
    expect(splitDiffByFile(section)).toEqual([
      { before: 'left b/right', after: 'left b/right', diff: section },
    ]);
  });

  it('ignores fake header lines inside a hunk body and keeps both sections of a type change', () => {
    const withFakeLines = [
      'diff --git a/a b/tricky.txt b/a b/tricky.txt',
      'index d86163e..171aa11 100644',
      '--- a/a b/tricky.txt\t',
      '+++ b/a b/tricky.txt\t',
      '@@ -1,4 +1,3 @@',
      ' rename from fake',
      ' rename to fake2',
      '--- a/fake',
      '+++ b/fake',
      '+changed',
      '',
    ].join('\n');
    const del =
      'diff --git a/a b/linkme.txt b/a b/linkme.txt\ndeleted file mode 100644\n--- a/a b/linkme.txt\t\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n';
    const add =
      'diff --git a/a b/linkme.txt b/a b/linkme.txt\nnew file mode 120000\n--- /dev/null\n+++ b/a b/linkme.txt\t\n@@ -0,0 +1 @@\n+other\n';
    expect(splitDiffByFile(withFakeLines + del + add)).toEqual([
      { before: 'a b/tricky.txt', after: 'a b/tricky.txt', diff: withFakeLines },
      { before: 'a b/linkme.txt', after: 'a b/linkme.txt', diff: del },
      { before: 'a b/linkme.txt', after: 'a b/linkme.txt', diff: add },
    ]);
  });

  it('keeps distinct identities when damaged spellings would collide in one diff', () => {
    const parts = [
      'diff --git a/package.json b/package.json\n@@ -1 +1 @@\n-1\n+2\n',
      'diff --git a/project b/package.json b/project b/package.json\n@@ -1 +1 @@\n-3\n+4\n',
      'diff --git a/dir/aAb.txt b/dir/aAb.txt\n@@ -1 +1 @@\n-a\n+b\n',
      'diff --git "a/dir/a\\\\101b.txt" "b/dir/a\\\\101b.txt"\n@@ -1 +1 @@\n-c\n+d\n',
      'diff --git "a/dir/has\\ttab.txt" "b/dir/has\\ttab.txt"\n@@ -1 +1 @@\n-e\n+f\n',
      'diff --git "a/dir/has\\\\tb.txt" "b/dir/has\\\\tb.txt"\n@@ -1 +1 @@\n-g\n+h\n',
    ];
    expect(splitDiffByFile(parts.join('')).map(({ before, after }) => [before, after])).toEqual([
      ['package.json', 'package.json'],
      ['project b/package.json', 'project b/package.json'],
      ['dir/aAb.txt', 'dir/aAb.txt'],
      ['dir/a\\101b.txt', 'dir/a\\101b.txt'],
      ['dir/has\ttab.txt', 'dir/has\ttab.txt'],
      ['dir/has\\tb.txt', 'dir/has\\tb.txt'],
    ]);
  });
  it.each(['plain.txt', 'docs/my notes.md', 'file$$.txt', "file$'.txt"])(
    'reads both unquoted and quoted headers for %s',
    (path) => {
      const unquoted = `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
      const quoted = `diff --git "a/${path}" "b/${path}"\nnew file mode 100644\n`;
      expect(splitDiffByFile(unquoted)).toEqual([{ before: path, after: path, diff: unquoted }]);
      expect(splitDiffByFile(quoted)).toEqual([{ before: path, after: path, diff: quoted }]);
    },
  );
});

it('counts only text in hunks, including edits that look like file headers', () => {
  const diff = [
    'diff --git a/a b/a',
    '--- a/a',
    '+++ b/a',
    '@@ -1,2 +1,2 @@',
    ' context',
    '--- old',
    '+++ new',
    'diff --git a/b b/b',
    'old mode 100644',
    'new mode 100755',
    'diff --git a/c b/c',
    'Binary files a/c and b/c differ',
    'diff --git a/d b/d',
    '--- a/d',
    '+++ b/d',
    '@@ -9 +9,2 @@',
    ' same',
    '+',
  ].join('\n');
  expect(summarizeDiff(diff)).toEqual({ files: 4, linesAdded: 2, linesRemoved: 1 });
});

it('counts all 137 added lines under project b/', () => {
  const diff = [
    'diff --git a/project b/package.json b/project b/package.json',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/project b/package.json',
    '@@ -0,0 +1,137 @@',
    ...Array.from({ length: 137 }, (_, i) => `+line ${i + 1}`),
  ].join('\n');
  expect(summarizeDiff(diff)).toEqual({ files: 1, linesAdded: 137, linesRemoved: 0 });
});

it.each([
  ['mode change', 'diff --git a/tool b/tool\nold mode 100644\nnew mode 100755'],
  ['binary change', 'diff --git a/icon b/icon\nBinary files a/icon and b/icon differ'],
  [
    'rename to a quoted name',
    'diff --git a/plain "b/caf\\303\\251"\nsimilarity index 100%\nrename from plain\nrename to "caf\\303\\251"',
  ],
])('counts a %s as one file with no text edits', (_, diff) => {
  expect(summarizeDiff(diff)).toEqual({ files: 1, linesAdded: 0, linesRemoved: 0 });
});

it('counts the deletion and addition for a file replaced by a symlink as one file', () => {
  const diff = [
    'diff --git a/config b/config',
    'deleted file mode 100644',
    '--- a/config',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-old contents',
    'diff --git a/config b/config',
    'new file mode 120000',
    '--- /dev/null',
    '+++ b/config',
    '@@ -0,0 +1 @@',
    '+other-config',
    '\\ No newline at end of file',
  ].join('\n');
  expect(summarizeDiff(diff)).toEqual({ files: 1, linesAdded: 1, linesRemoved: 1 });
});
