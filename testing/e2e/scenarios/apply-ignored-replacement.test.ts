import { appendFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
  readState,
} from '../helpers/stop-continue-fixture.js';

it.each(['workspace', 'checkout'] as const)(
  'review F1: Apply honors a reviewed deletion with an ignored replacement in the %s',
  async (side) => {
    const plan = JSON.stringify({
      result: {
        ...PLAN_ANSWER.result,
        tasks: PLAN_ANSWER.result.tasks.map((task) => ({
          ...task,
          suggestedFiles: [...task.suggestedFiles, 'legacy/old.txt'],
          steps: [...task.steps, 'Delete legacy/old.txt.'],
        })),
      },
    });
    const fixture = createStopContinueFixture(
      () => `import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
rmSync('legacy', { recursive: true, force: true });
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
      {
        isolation: 'worktree',
        builtCli: true,
        consult: () =>
          `(prompt) => prompt.includes('# Plan the change') ? ${JSON.stringify(plan)} : undefined`,
      },
    );
    try {
      const oldFile = join(fixture.projectDir, 'legacy/old.txt');
      mkdirSync(join(fixture.projectDir, 'legacy'));
      writeFileSync(oldFile, 'old\n');
      const started = await cli(fixture, ['start', 'smoke']);
      expect(started.exitCode, started.stdout + started.stderr).toBe(0);
      const sessionId = readActive(fixture.projectDir);
      if (sessionId === null) throw new Error('Missing run');
      const workspace = readState(fixture, sessionId).workspace;
      if (workspace === undefined) throw new Error('Missing workspace');
      appendFileSync(join(fixture.projectDir, '.git/info/exclude'), '\n/legacy\n!/legacy/\n');
      if (side === 'checkout') rmSync(join(fixture.projectDir, 'legacy'), { recursive: true });
      writeFileSync(
        join(side === 'checkout' ? fixture.projectDir : workspace.path, 'legacy'),
        'generated\n',
      );
      const applied = await cli(fixture, ['continue', sessionId, '--action', 'apply']);
      expect(applied.exitCode, applied.stdout + applied.stderr).toBe(0);
      expect(existsSync(oldFile)).toBe(false);
    } finally {
      cleanupTempDir(fixture.tmpDir);
    }
  },
);
