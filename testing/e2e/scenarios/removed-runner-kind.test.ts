import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';

it('directs a project with a removed planner kind to CLI or API configuration', async () => {
  await withTempDir('removed-runner-kind', async (root) => {
    const project = join(root, 'project');
    const home = join(root, 'home');
    mkdirSync(home);
    createTestGitRepo(project);
    const configDir = join(project, '.splitbrief');
    mkdirSync(configDir);
    writeFileSync(
      join(configDir, 'config.yaml'),
      'version: 3\nplanner:\n  kind: agent-sdk\n  model: claude-sonnet-4-6\n',
    );

    const result = spawnSync(process.execPath, ['dist/cli.js', 'doctor', '--project', project], {
      cwd: resolve(import.meta.dirname, '../../..'),
      env: { ...safeChildEnvironment(home, []), FORCE_COLOR: '0' },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toContain(
      'Runner kind "agent-sdk" was removed. Use kind: cli or kind: api.',
    );
  });
});
