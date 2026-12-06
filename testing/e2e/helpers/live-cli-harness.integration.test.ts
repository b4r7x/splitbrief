import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { copyScenarioFixture } from '../../../evals/runner.js';
import { addTestScenario } from '../../../evals/scenarios/add-test.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { seedLiveProject } from './live-cli-harness.js';

it('ignores the fixture build output and dependency symlink while keeping source changes visible', () => {
  const { projectDir, tmpDir } = copyScenarioFixture(addTestScenario, 'baseline');
  try {
    const seat = { tool: 'codex', model: 'test' };
    seedLiveProject({
      projectDir,
      tmpDir,
      files: {},
      crew: { plan: seat, build: seat, review: seat },
    });
    expect(readFileSync(join(projectDir, '.gitignore'), 'utf8').split('\n')).toContain('dist/');

    mkdirSync(join(projectDir, 'dist'), { recursive: true });
    writeFileSync(join(projectDir, 'dist/email.js'), '');
    const ignored = execFileSync(
      'git',
      ['check-ignore', '--', 'dist/email.js', 'node_modules', 'src/email.ts'],
      {
        cwd: projectDir,
        encoding: 'utf8',
      },
    );
    expect(ignored.trimEnd().split('\n')).toEqual(['dist/email.js', 'node_modules']);
  } finally {
    cleanupTempDir(tmpDir);
  }
});
