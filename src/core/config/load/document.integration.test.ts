import { writeWithFs } from '#testing/helpers/atomic-file-system.js';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createDefaultConfig } from './defaults.js';
import { configPath } from './document.js';
import { initConfig, loadConfig } from './io.js';
import {
  transactConfigDocumentForTest,
  writeConfig,
  writeConfigDocument,
} from '#testing/helpers/config-io.js';
import { readConfigDocument } from './document.js';
import { confinedAtomicWriteFile } from '../../../lib/fs/atomic-write/write.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) cleanupTempDir(dirs.pop() as string);
});

function checkoutStatus(repoDir: string): string {
  return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repoDir,
    encoding: 'utf8',
  });
}

type IgnoredRepo = Readonly<{ repoDir: string; projectDir: string }>;

const ignoreSources: ReadonlyArray<readonly [string, (repoDir: string) => IgnoredRepo]> = [
  [
    'a .splitbrief/* rule in .git/info/exclude',
    (repoDir) => {
      createTestGitRepo(repoDir, { '.gitignore': 'node_modules/\n' });
      appendFileSync(join(repoDir, '.git', 'info', 'exclude'), '.splitbrief/*\n');
      return { repoDir, projectDir: repoDir };
    },
  ],
  [
    'a .gitignore rule without the trailing slash',
    (repoDir) => {
      createTestGitRepo(repoDir, { '.gitignore': 'node_modules/\n.splitbrief\n' });
      return { repoDir, projectDir: repoDir };
    },
  ],
  [
    'the .gitignore of a parent directory in the repository',
    (repoDir) => {
      createTestGitRepo(repoDir, {
        '.gitignore': 'node_modules/\n.splitbrief/\n',
        'app/.gitignore': 'dist/\n',
      });
      return { repoDir, projectDir: join(repoDir, 'app') };
    },
  ],
];

describe('initConfig in a clean checkout', () => {
  it.each(ignoreSources)(
    'leaves the checkout clean when git already ignores .splitbrief/ through %s',
    async (_source, setup) => {
      const { repoDir, projectDir } = setup(createTempDir('config-init-clean'));
      dirs.push(repoDir);
      const ignorePath = join(projectDir, '.gitignore');
      const before = readFileSync(ignorePath, 'utf8');
      expect(checkoutStatus(repoDir)).toBe('');

      expect(await initConfig(projectDir, createDefaultConfig())).toMatchObject({
        kind: 'saved',
        ignoreRuleAdded: false,
      });

      expect(existsSync(configPath(projectDir))).toBe(true);
      expect(readFileSync(ignorePath, 'utf8')).toBe(before);
      expect(checkoutStatus(repoDir)).toBe('');
    },
  );

  it.each(['node_modules/\n', 'node_modules/\n.splitbrief/*/\n'])(
    'adds the .splitbrief/ rule when git still reports the config file under %j',
    async (before) => {
      const repoDir = createTempDir('config-init-unignored');
      dirs.push(repoDir);
      createTestGitRepo(repoDir, { '.gitignore': before });

      expect(await initConfig(repoDir, createDefaultConfig())).toMatchObject({
        kind: 'saved',
        ignoreRuleAdded: true,
      });

      expect(readFileSync(join(repoDir, '.gitignore'), 'utf8')).toBe(`${before}.splitbrief/\n`);
      expect(checkoutStatus(repoDir)).toBe(' M .gitignore\n');
    },
  );
});

describe('moved config helpers', () => {
  function fixtureDir(): string {
    const dir = createTempDir('config-fixture');
    dirs.push(dir);
    return dir;
  }

  const edits = [{ path: ['workflow', 'approve'], value: 'none' }];

  it('preserve typed YAML', () => {
    const dir = fixtureDir();
    const config = createDefaultConfig();
    config.approval = { ...config.approval, feedRejectionsToPlanner: false };
    const text = writeConfig(dir, config);

    expect(text).toContain('feed_rejections_to_planner: false');
    expect(readFileSync(configPath(dir), 'utf8')).toBe(text);
    expect(loadConfig(dir).config.approval?.feedRejectionsToPlanner).toBe(false);
  });

  it('preserve document edit', () => {
    const dir = fixtureDir();
    const raw =
      '# project settings\nversion: 3\nworkflow:\n  approve: plan # keep this note\n  run_end_checks: false\n';
    const text = writeConfigDocument(dir, raw, edits);

    expect(text).toBe(raw.replace('approve: plan', 'approve: none'));
    expect(readFileSync(configPath(dir), 'utf8')).toBe(text);
  });

  it('preserve conflict', async () => {
    const dir = fixtureDir();
    const before = writeConfig(dir, createDefaultConfig());
    const { revision } = readConfigDocument(dir);
    const result = await transactConfigDocumentForTest(dir, revision, edits, async () => ({
      kind: 'conflict',
      observedRevision: revision,
    }));

    expect(result).toEqual({ kind: 'conflict', currentRevision: revision });
    expect(readFileSync(configPath(dir), 'utf8')).toBe(before);
  });

  it('preserve durability warning', async () => {
    const dir = fixtureDir();
    writeConfig(dir, createDefaultConfig());
    const { revision } = readConfigDocument(dir);
    const result = await transactConfigDocumentForTest(
      dir,
      revision,
      edits,
      (path, bytes, options) =>
        writeWithFs(path, bytes, options, {
          fsync: async (handle, target) => {
            if (target === 'directory')
              throw Object.assign(new Error('sync failed'), { code: 'EIO' });
            await handle.sync();
          },
        }),
    );

    expect(result).toEqual({
      kind: 'durability-uncertain',
      observedRevision: readConfigDocument(dir).revision,
      warning: expect.stringContaining('durability'),
    });
    expect(readFileSync(configPath(dir), 'utf8')).toContain('approve: none');
  });

  it('preserve writer failure', async () => {
    const dir = fixtureDir();
    const before = writeConfig(dir, createDefaultConfig());
    const { revision } = readConfigDocument(dir);
    const failure = new Error('fixture writer failed');
    await expect(
      transactConfigDocumentForTest(dir, revision, edits, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(readFileSync(configPath(dir), 'utf8')).toBe(before);
  });

  it('preserve protection against replacing an existing root', async () => {
    const dir = fixtureDir();
    const before = writeConfig(dir, createDefaultConfig());
    const { revision } = readConfigDocument(dir);
    await expect(
      transactConfigDocumentForTest(
        dir,
        revision,
        [{ path: [], value: {} }],
        confinedAtomicWriteFile,
      ),
    ).rejects.toThrow('Root config replacement is reserved for explicit force initialization.');
    expect(readFileSync(configPath(dir), 'utf8')).toBe(before);
  });
});
