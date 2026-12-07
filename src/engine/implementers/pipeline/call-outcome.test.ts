import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { defaultContext, makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { createImplementerBase } from './run.js';

vi.mock('simple-git', () => ({ simpleGit: () => ({ checkIsRepo: async () => false }) }));

it.each([
  [
    'ran npm install with Bash. Retry the brief without that command. BUILD cannot install, remove or update packages.',
    '',
  ],
  ['wrote to ../note (outside the workspace) with Write', '.'],
  ['wrote to ../note (outside the workspace) with Bash: echo done!', ''],
  ['wrote to ../note (outside the workspace) with Bash: echo why?', ''],
  ['wrote to ../note (outside the workspace) with Bash: echo …', ''],
])('adds the checkout change as a sentence after "%s"', async (message, stop) => {
  const projectDir = createTempDir('audit-sentence');
  onTestFinished(() => cleanupTempDir(projectDir));
  const implementer = createImplementerBase({
    extractsCode: true,
    async invoke() {
      mkdirSync(join(projectDir, 'node_modules'));
      return makeRunnerCallResult({
        status: 'failed',
        text: '',
        error: { code: 'implementer-left-isolation', message },
      });
    },
  });
  const result = await implementer.implement({
    projectDir,
    fileIgnoreProjectDir: projectDir,
    config: makeConfig(),
    context: defaultContext,
    task: makeTask(),
    onOutput: vi.fn(),
  });

  expect(result).toMatchObject({
    outcome: 'implementer-left-isolation',
    error: `${message}${stop} Your checkout changed during the call (node_modules).`,
  });
});
