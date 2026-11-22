import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { installCompatibleCliShim } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { readCliPrompt } from '#testing/helpers/prompt-cli-script.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { PLAN_FILE, PLAN_JSON_FILE, TASKS_FILE, sessionsRoot } from '../../../src/core/paths.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';

it.each([
  { repo: 'fresh', terminal: false },
  { repo: 'configured', terminal: false },
  { repo: 'configured', terminal: true },
])(
  'spec admits the selected planner in a $repo repo (terminal auth retry: $terminal)',
  async ({ repo, terminal }) => {
    await withTempDir('spec-unverified-auth', async (root) => {
      const project = join(root, 'project');
      const bin = join(root, 'bin');
      mkdirSync(bin);
      createTestGitRepo(project);
      if (repo === 'configured') {
        writeConfig(project, makeConfig({ planner: { kind: 'cli', tool: 'codex' } }));
      }
      installCompatibleCliShim({ directory: bin, tool: 'codex' });

      const plan = makePlanProposal();
      const shim = installCompatibleCliShim({
        directory: bin,
        tool: 'claude-code',
        authProbe: 'unverified',
        invocation: {
          stdoutLines: [
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: '',
              structured_output: { result: plan },
            }),
          ],
        },
      });
      const argvPath = join(root, 'planner-args');
      let script = readFileSync(shim.path, 'utf8');
      if (terminal) {
        const firstProbe = shellQuoteArg(join(root, 'first-auth-probe'));
        script = script.replace(
          "  printf 'authenticated\\n'",
          [
            `  if [ ! -e ${firstProbe} ]; then`,
            `    : > ${firstProbe}`,
            "    printf 'not signed in\\n'",
            '    exit 1',
            '  fi',
            '$&',
          ].join('\n'),
        );
      }
      writeFileSync(
        shim.path,
        script.replace(readCliPrompt(), `$&\nprintf '%s\\n' "$@" > ${shellQuoteArg(argvPath)}`),
      );
      const nodeArgs = terminal
        ? ['--import', 'data:text/javascript,process.stdin.isTTY=true']
        : [];
      const cli = (...flags: string[]) =>
        spawnSync(
          process.execPath,
          [
            ...nodeArgs,
            'dist/cli.js',
            'spec',
            '--project',
            project,
            '--planner',
            'claude-code',
            '--planner-model',
            'sonnet',
            ...flags,
            'add a greeting helper',
          ],
          {
            cwd: resolve(import.meta.dirname, '../../..'),
            env: {
              ...safeChildEnvironment(shim.sessionStateHome, [bin]),
              XDG_STATE_HOME: join(root, 'state'),
            },
            input: '',
            encoding: 'utf8',
            timeout: 30_000,
          },
        );

      let completed = cli();
      if (terminal) {
        expect(completed.stderr.split('\n').filter((line) => line.includes('sign-in'))).toEqual([
          expect.stringContaining('Claude Code CLI sign-in status is unknown.'),
        ]);
      } else {
        expect(completed.status, completed.stdout + completed.stderr).toBe(1);
        expect(completed.stdout, completed.stdout + completed.stderr).toContain(
          'Claude Code CLI sign-in status is unknown.',
        );
        const remedyFlag = completed.stdout.match(/pass (--allow-unverified-auth)/)?.[1];
        if (remedyFlag === undefined) throw new Error(completed.stdout + completed.stderr);
        completed = cli(remedyFlag);
      }

      expect(completed.status, completed.stdout + completed.stderr).toBe(0);
      expect(completed.stdout).toContain('Planning complete.');
      expect(readFileSync(argvPath, 'utf8')).toMatch(/^--model\nsonnet$/m);
      expect(loadConfig(project).config.planner).toMatchObject({ tool: 'codex' });
      const sessions = readdirSync(sessionsRoot(project), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      expect(sessions).toHaveLength(1);
      const [id] = sessions;
      if (id === undefined) throw new Error(completed.stdout + completed.stderr);
      const path = join(sessionsRoot(project), id);
      expect(JSON.parse(readFileSync(join(path, PLAN_JSON_FILE), 'utf8'))).toEqual(plan);
      expect(readFileSync(join(path, PLAN_FILE), 'utf8')).toContain(plan.summary);
      expect(readFileSync(join(path, TASKS_FILE), 'utf8')).toContain(plan.tasks[0]?.title);
    });
  },
);
