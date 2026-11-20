import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import type { ReviewVerdict } from '../../../src/core/schemas/review/verdict.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';

const FINDING = 'The change drops the final line.';
const verdict: ReviewVerdict = {
  tasks: [],
  criteria: [],
  findings: [
    {
      id: 'F1',
      kind: 'defect',
      severity: 'blocking',
      taskId: null,
      file: 'init.txt',
      line: 1,
      text: FINDING,
      acceptance: null,
      checkIds: null,
      criterionId: null,
    },
  ],
};

it('a shell distinguishes review rejection, reviewer failure and probe failure', async () => {
  await withTempDir('standalone-command-exit-codes', async (root) => {
    const project = join(root, 'project');
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const stateHome = join(root, 'state');
    for (const dir of [home, bin, stateHome]) mkdirSync(dir);
    createTestGitRepo(project);
    writeFileSync(join(project, 'init.txt'), 'changed\n');
    writeFakeNodeCli(
      bin,
      CLI_TOOL_CATALOG['command-code'].command,
      [
        "require('node:fs').readFileSync(0, 'utf8');",
        "console.error('Insufficient balance: the account has no credits.');",
        'process.exitCode = 7;',
      ].join('\n'),
    );
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, ['dist/cli.js', ...args, '--project', project], {
        cwd: resolve(import.meta.dirname, '../../..'),
        env: { ...safeChildEnvironment(home, [bin]), XDG_STATE_HOME: stateHome, FORCE_COLOR: '0' },
        encoding: 'utf8',
        timeout: 30_000,
      });
    const review = (status: number) => {
      writeConfig(
        project,
        makeConfig({
          planner: { kind: 'cli', tool: 'command-code' },
          implementer: { kind: 'cli', tool: 'command-code' },
          reviewer: {
            kind: 'shell',
            command: process.execPath,
            args: [
              '-e',
              [
                "require('node:fs').readFileSync(0, 'utf8');",
                `console.log(${JSON.stringify(JSON.stringify(verdict))});`,
                `process.exitCode = ${status};`,
              ].join('\n'),
            ],
          },
        }),
      );
      return cli('review', '--allow-repo-runners');
    };

    const rejected = review(0);
    const reviewerFailed = review(7);
    const probeFailed = cli('doctor', '--probe-seat', 'plan');

    expect(rejected.stdout, rejected.stderr).toContain('Verdict: fail');
    expect(rejected.stdout).toContain(`critical: ${FINDING}`);
    expect(reviewerFailed.stderr).toContain('exited with code 7');
    expect(reviewerFailed.stdout).not.toContain('Verdict:');
    expect(probeFailed.stdout, probeFailed.stderr).toContain('Seat probe PLAN: account');
    expect(probeFailed.stdout).toContain('First error: Insufficient balance');
    expect.soft(rejected.status, rejected.stdout + rejected.stderr).toBe(2);
    expect.soft(reviewerFailed.status, reviewerFailed.stdout + reviewerFailed.stderr).toBe(1);
    expect.soft(probeFailed.status, probeFailed.stdout + probeFailed.stderr).toBe(1);
  });
});
