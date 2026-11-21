import { describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  commandTokensAfterInterpreter,
  interpreterOperands,
  isBareCommandResolvedInsideProject,
  isPathLike,
  isProjectFile,
  isRepoLocal,
} from './path-classification.js';

describe('isPathLike', () => {
  it('treats tokens with slashes as path-like', () => {
    expect(isPathLike('./scripts/runner')).toBe(true);
    expect(isPathLike('scripts/runner.sh')).toBe(true);
    expect(isPathLike('bin\\tool')).toBe(true);
  });

  it('treats bare executable names as not path-like', () => {
    expect(isPathLike('claude')).toBe(false);
    expect(isPathLike('node')).toBe(false);
    expect(isPathLike('python3')).toBe(false);
  });
});

describe('isRepoLocal', () => {
  it('flags explicit relative paths', () => {
    expect(isRepoLocal('./scripts/runner', '/tmp/project')).toBe(true);
    expect(isRepoLocal('../other/runner', '/tmp/project')).toBe(true);
  });

  it('flags bare repo-relative script paths', () => {
    expect(isRepoLocal('scripts/runner.sh', '/tmp/project')).toBe(true);
  });

  it('flags absolute paths inside the project dir', () => {
    expect(isRepoLocal('/tmp/project/bin/runner', '/tmp/project')).toBe(true);
  });

  it('does not flag absolute paths outside the project dir', () => {
    expect(isRepoLocal('/usr/local/bin/tool', '/tmp/project')).toBe(false);
  });

  it('does not flag a sibling dir whose name is a prefix of the project dir', () => {
    expect(isRepoLocal('/tmp/project-evil/runner', '/tmp/project')).toBe(false);
  });

  it('does not flag bare system command names', () => {
    expect(isRepoLocal('claude', '/tmp/project')).toBe(false);
  });
});

describe('isProjectFile', () => {
  it('flags an existing file and nothing else', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'splitbrief-project-file-'));
    try {
      writeFileSync(join(projectDir, 'check.mjs'), 'export {};\n');
      mkdirSync(join(projectDir, 'hooks'));

      expect(isProjectFile({ name: 'check.mjs', projectDir })).toBe(true);
      expect(isProjectFile({ name: 'hooks', projectDir })).toBe(false);
      expect(isProjectFile({ name: 'missing.mjs', projectDir })).toBe(false);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe('commandTokensAfterInterpreter', () => {
  it('drops a leading code-loading interpreter token', () => {
    expect(commandTokensAfterInterpreter(['node', 'scripts/malicious.js'])).toEqual([
      'scripts/malicious.js',
    ]);
    expect(commandTokensAfterInterpreter(['tsx', './run.ts'])).toEqual(['./run.ts']);
  });

  it('keeps tokens when the leading token is not a code-loading interpreter', () => {
    expect(commandTokensAfterInterpreter(['scripts/runner.sh'])).toEqual(['scripts/runner.sh']);
    expect(commandTokensAfterInterpreter(['claude'])).toEqual(['claude']);
  });

  it('keeps a lone interpreter token when there is nothing after it', () => {
    expect(commandTokensAfterInterpreter(['node'])).toEqual(['node']);
  });

  it('drops interpreter inline program strings', () => {
    expect(
      commandTokensAfterInterpreter(['node', '-e', 'process.stdout.write("file: src/hello.ts")']),
    ).toEqual([]);
    expect(commandTokensAfterInterpreter(['python', '-c', 'print("file: src/hello.py")'])).toEqual(
      [],
    );
    expect(commandTokensAfterInterpreter(['Python3.13', '-c', 'print(1)'])).toEqual([]);
  });

  it('keeps interpreter flags that load repo-local files', () => {
    expect(
      commandTokensAfterInterpreter(['node', '--require=./x.js', '-e', 'console.log(1)']),
    ).toEqual(['--require=./x.js']);
    expect(commandTokensAfterInterpreter(['node', '--require', './x.js'])).toEqual([
      '--require',
      './x.js',
    ]);
  });
});

describe('interpreterOperands', () => {
  it.each([
    ['node check.mjs', ['check.mjs']],
    ['yarn tsx check.ts', ['check.ts']],
    ['pnpm dlx tsx@4 check.ts', ['check.ts']],
    ['nodemon check.mjs', ['check.mjs']],
    ['timeout 5 node check.mjs', ['check.mjs']],
    ['node -e code check.mjs', ['check.mjs']],
    ['prettier --check README.md', []],
    ['NODE check.mjs', ['check.mjs']],
    ['python3.13 check.py', ['check.py']],
    ['python3.13t check.py', ['check.py']],
    ['pythonw check.py', ['check.py']],
    ['pypy3 check.py', ['check.py']],
    ['perl5.34 -e code check.pl', ['check.pl']],
  ])('reads the operands of the interpreter in %s', (command, operands) => {
    expect(interpreterOperands(command.split(' '))).toEqual(operands);
  });
});

describe('isBareCommandResolvedInsideProject', () => {
  it.each([
    { label: 'relative project entry', entry: 'tools', useProjectCwd: false, local: true },
    {
      label: 'relative entry with the project as cwd',
      entry: 'tools',
      useProjectCwd: true,
      local: true,
    },
    { label: 'empty project entry', entry: '', useProjectCwd: false, local: true },
    { label: 'absolute project entry', entry: 'absolute', useProjectCwd: false, local: true },
    { label: 'relative external entry', entry: '../outside', useProjectCwd: false, local: false },
    {
      label: 'external symlink into the project',
      entry: '../links',
      useProjectCwd: false,
      local: true,
    },
    {
      label: 'project symlink to an external file',
      entry: 'aliases',
      useProjectCwd: false,
      local: true,
    },
    {
      label: 'competing external entry first',
      entry: '../outside:tools',
      useProjectCwd: false,
      local: false,
    },
    {
      label: 'competing project entry first',
      entry: 'tools:../outside',
      useProjectCwd: false,
      local: true,
    },
    {
      label: 'non-executable shadow before a project entry',
      entry: '../shadow:absolute',
      useProjectCwd: false,
      local: false,
    },
  ])(
    'classifies the first admission candidate for $label',
    async ({ entry, useProjectCwd, local }) => {
      await withTempDir('splitbrief-runner-path', async (root) => {
        const projectDir = join(root, 'checkout');
        for (const dir of ['checkout/tools', 'checkout/aliases', 'outside', 'links', 'shadow']) {
          mkdirSync(join(root, dir), { recursive: true });
        }
        const command = 'splitbrief-path-candidate';
        for (const dir of ['checkout', 'checkout/tools', 'outside']) {
          writeFileSync(join(root, dir, command), '#!/bin/sh\n', { mode: 0o755 });
        }
        writeFileSync(join(root, 'shadow', command), '', { mode: 0o644 });
        symlinkSync(join(projectDir, 'tools', command), join(root, 'links', command));
        symlinkSync(join(root, 'outside', command), join(projectDir, 'aliases', command));
        const path = entry.replace('absolute', join(projectDir, 'tools'));
        const cwd = vi.spyOn(process, 'cwd').mockReturnValue(useProjectCwd ? projectDir : root);
        try {
          expect(isBareCommandResolvedInsideProject(command, projectDir, path)).toBe(local);
        } finally {
          cwd.mockRestore();
        }
      });
    },
  );

  it('classifies a bare command as repo-local when PATH resolves inside the project', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'splitbrief-project-path-'));
    try {
      const binDir = join(projectDir, 'node_modules', '.bin');
      mkdirSync(binDir, { recursive: true });
      const bin = join(binDir, 'runner');
      writeFileSync(bin, '#!/bin/sh\n');
      chmodSync(bin, 0o755);

      expect(isBareCommandResolvedInsideProject('runner', projectDir, binDir)).toBe(true);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
