import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { getCurrentDiff, getDiffSince, getCommittedFilesSince } from './diff.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { createTestGitRepo } from '#testing/helpers/git.js';

function setupGitRepo(): string {
  const dir = createTempDir('splitbrief-git-test');
  createTestGitRepo(dir);
  return dir;
}

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    cleanupTempDir(d);
  }
  dirs = [];
});

function tracked(dir: string) {
  dirs.push(dir);
  return dir;
}

describe('getCurrentDiff', () => {
  it('returns combined staged and unstaged diff', async () => {
    const dir = tracked(setupGitRepo());
    writeFileSync(join(dir, 'staged-marker.txt'), 'STAGED_MARKER_BODY');
    execSync('git add staged-marker.txt', { cwd: dir, stdio: 'pipe' });
    writeFileSync(join(dir, 'init.txt'), 'UNSTAGED_MARKER_BODY');
    const diff = await getCurrentDiff(dir, []);
    expect(diff).toContain('STAGED_MARKER_BODY');
    expect(diff).toContain('UNSTAGED_MARKER_BODY');
  });

  it('returns empty string when no changes', async () => {
    const dir = tracked(setupGitRepo());
    const diff = await getCurrentDiff(dir, []);
    expect(diff).toBe('');
  });

  it('returns plain text even when the repo forces color.diff=always', async () => {
    const dir = tracked(setupGitRepo());
    execSync('git config color.diff always', { cwd: dir, stdio: 'pipe' });
    writeFileSync(join(dir, 'init.txt'), 'changed');
    writeFileSync(join(dir, 'untracked.txt'), 'BRANDNEW');
    const diff = await getCurrentDiff(dir, ['untracked.txt']);
    const esc = String.fromCharCode(27);
    expect(diff).not.toContain(esc);
    expect(diff).toContain('changed');
    expect(diff).toContain('BRANDNEW');
  });

  it('diffs an untracked directory link by its target for both workspace comparisons', async () => {
    const dir = tracked(setupGitRepo());
    mkdirSync(join(dir, 'moved'));
    writeFileSync(join(dir, 'moved/null'), 'inside the directory');
    symlinkSync('moved', join(dir, 'old'));
    for (const diff of [
      await getCurrentDiff(dir, ['old']),
      await getDiffSince(dir, 'HEAD', ['old']),
    ]) {
      expect(diff).toContain('new file mode 120000');
      expect(diff).toContain('+moved');
      expect(diff).not.toContain('inside the directory');
    }
  });

  it('keeps the untracked diffs in input order beyond the launch pool', async () => {
    const dir = tracked(setupGitRepo());
    const files = Array.from(
      { length: 20 },
      (_, index) => `new-${String(index).padStart(2, '0')}.txt`,
    );
    for (const file of files) writeFileSync(join(dir, file), `BODY_${file}`);
    const diff = await getCurrentDiff(dir, files);
    const positions = files.map((file) => diff.indexOf(`BODY_${file}`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });
});

describe('getDiffSince', () => {
  it('includes both committed-since-base changes and untracked working-tree files', async () => {
    const dir = tracked(setupGitRepo());
    const base = execSync('git rev-parse HEAD', { cwd: dir }).toString().trim();
    writeFileSync(join(dir, 'committed.txt'), 'COMMITTED_BODY');
    execSync('git add committed.txt && git commit -m "feat(splitbrief): T001"', {
      cwd: dir,
      stdio: 'pipe',
    });
    writeFileSync(join(dir, 'untracked.txt'), 'UNTRACKED_BODY');

    const diff = await getDiffSince(dir, base, ['untracked.txt']);
    expect(diff).toContain('COMMITTED_BODY');
    expect(diff).toContain('UNTRACKED_BODY');
  });

  it('refuses an option-shaped base ref instead of letting git read it as a flag', async () => {
    const dir = tracked(setupGitRepo());
    const probe = join(dir, 'probe.txt');

    await expect(getDiffSince(dir, `--output=${probe}`, [])).rejects.toThrow(
      "a git ref cannot start with '-'",
    );
    expect(existsSync(probe)).toBe(false);
  });
});

describe('getCommittedFilesSince', () => {
  it('returns the committed path verbatim for a non-ASCII filename', async () => {
    const dir = tracked(setupGitRepo());
    const base = execSync('git rev-parse HEAD', { cwd: dir }).toString().trim();
    writeFileSync(join(dir, 'résumé.md'), 'body');
    execSync('git add "résumé.md" && git commit -m "feat(splitbrief): T001"', {
      cwd: dir,
      stdio: 'pipe',
    });

    const committed = await getCommittedFilesSince(dir, base);
    expect(committed).toContain('résumé.md');
  });
});
