import type { ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { writeConfig } from '../../../src/core/config/load/io.js';
import { parseJsonlLine } from '../../../src/lib/fs/read.js';
import { createLineBuffer } from '../../../src/lib/process/line-buffer.js';
import * as processLifecycle from '../../../src/lib/process/spawn/lifecycle.js';
import type { SpawnPipeOptions } from '../../../src/lib/process/spawn/types.js';
import { groupExists } from '../../../src/lib/process/termination.js';
import { writeFakeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

const VERSION = '2.0.429';
const CLI = fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));
const VARIANT_WARNING = {
  id: 'runners.reviewer.variant-not-applied',
  severity: 'warning',
  stateId: null,
  summary: `REVIEW: the variant setting is not applied: OpenCode CLI ${VERSION} takes a variant only with a model.`,
  remediation:
    'Choose a model for REVIEW in Settings > Crew > REVIEW, or set a default model in OpenCode CLI.',
};

const ReadinessRecordSchema = z.object({
  type: z.literal('readiness_report'),
  report: z.object({
    status: z.string(),
    checks: z.array(
      z.object({
        id: z.string(),
        severity: z.string(),
        stateId: z.string().nullable(),
        summary: z.string(),
        remediation: z.string().nullable(),
      }),
    ),
  }),
});

function runCli(
  projectDir: string,
  stateHome: string,
  command: 'doctor' | 'start',
  args: string[],
  signal: AbortSignal,
) {
  let stdout = '';
  let stderr = '';
  let readiness: z.infer<typeof ReadinessRecordSchema> | undefined;
  const stop = new AbortController();
  const reportReceived = Symbol('readiness_report');
  const json = args.includes('--json');
  const lines = createLineBuffer((line) => {
    if (readiness !== undefined) return;
    const parsed = parseJsonlLine(line);
    if (parsed.kind !== 'value') return;
    const record = ReadinessRecordSchema.safeParse(parsed.value);
    if (!record.success) return;
    readiness = record.data;
    if (command === 'start') stop.abort(reportReceived);
  });
  const result = (exitCode: number | null) => ({ exitCode, stdout, stderr, readiness });

  return processLifecycle
    .spawnPipe({
      command: process.execPath,
      args: [CLI, command, ...args, '--project', projectDir],
      env: { ...process.env, XDG_STATE_HOME: stateHome },
      detached: true,
      signal,
      settlementSignal: command === 'start' ? stop.signal : undefined,
      onStdout: (chunk) => {
        stdout += chunk;
        if (json) lines.push(chunk);
      },
      onStderr: (chunk) => {
        stderr += chunk;
      },
      onClose: (exitCode, exitSignal) => {
        if (command === 'start' && readiness === undefined) {
          const cause = exitSignal === null ? `exit code ${exitCode}` : `signal ${exitSignal}`;
          throw new Error(
            `start exited before emitting readiness_report (${cause})\n${stdout}${stderr}`,
          );
        }
        return result(exitCode);
      },
    })
    .catch((error: unknown) => {
      if (error !== reportReceived) throw error;
      return result(null);
    });
}

const FIXTURE_RECORD = {
  type: 'readiness_report',
  report: { status: 'ready-with-warnings', checks: [VARIANT_WARNING] },
};
const FIXTURE_LINE = JSON.stringify(FIXTURE_RECORD);
const HOLD_PROCESS = 'setInterval(() => {}, 2 ** 30);';
const spawnPipe = processLifecycle.spawnPipe;

function redirectCli(
  script: string,
  fixture: {
    onStdout?: (options: SpawnPipeOptions<unknown>, chunk: string) => void;
    backupSignal?: AbortSignal;
  } = {},
) {
  const child = Promise.withResolvers<ChildProcess>();
  const stub = vi.spyOn(processLifecycle, 'spawnPipe').mockImplementationOnce((options) => {
    const signals = [options.signal, fixture.backupSignal].filter((signal) => signal !== undefined);
    return spawnPipe({
      ...options,
      args: ['-e', script],
      signal: AbortSignal.any(signals),
      onSpawned: (proc) => {
        child.resolve(proc);
        options.onSpawned?.(proc);
      },
      onStdout: (chunk) => {
        if (fixture.onStdout === undefined) return options.onStdout(chunk);
        fixture.onStdout(options, chunk);
        return undefined;
      },
    });
  });
  onTestFinished(() => {
    stub.mockRestore();
  });
  return { child: child.promise, stub };
}

async function expectReaped(child: Promise<ChildProcess>) {
  const { pid } = await child;
  if (pid === undefined) throw new Error('The fixture CLI did not spawn');
  expect(groupExists(pid)).toBe(false);
}

it.for([
  { mode: 'human', args: [], line: 'Ready with warnings' },
  { mode: 'JSON', args: ['--json'], line: FIXTURE_LINE },
])('waits for $mode doctor to exit on the scenario signal', async ({ args, line }, { signal }) => {
  const { child, stub } = redirectCli(
    `console.log(${JSON.stringify(line)}); process.exitCode = 7;`,
  );

  const result = await runCli('.', '.', 'doctor', args, signal);

  expect(result).toMatchObject({ exitCode: 7, stdout: `${line}\n` });
  expect(stub.mock.calls[0]?.[0].signal).toBe(signal);
  await expectReaped(child);
});

it('waits for a complete readiness record across stdout writes before stopping start', async ({
  signal,
}) => {
  const stoppedBeforeNewline: boolean[] = [];
  const { child } = redirectCli(`process.stdout.write('emit'); ${HOLD_PROCESS}`, {
    onStdout: (options) => {
      for (const part of [
        '{"type":"other"}\n',
        FIXTURE_LINE.slice(0, 12),
        FIXTURE_LINE.slice(12),
      ]) {
        options.onStdout(part);
        stoppedBeforeNewline.push(options.settlementSignal?.aborted ?? false);
      }
      options.onStdout('\n');
    },
  });

  const result = await runCli('.', '.', 'start', ['--json'], signal);

  expect(result.readiness).toEqual(FIXTURE_RECORD);
  expect(stoppedBeforeNewline).toEqual([false, false, false]);
  await expectReaped(child);
});

it('reports and reaps a start that exits before a complete readiness record', async ({
  signal,
}) => {
  const { child } = redirectCli(
    `process.stdout.write(${JSON.stringify(FIXTURE_LINE)}); process.exitCode = 7;`,
  );

  await expect(runCli('.', '.', 'start', ['--json'], signal)).rejects.toThrow(
    'start exited before emitting readiness_report (exit code 7)',
  );
  await expectReaped(child);
});

it('reaps start when the scenario is cancelled while waiting for readiness', async () => {
  const scenario = new AbortController();
  const backup = new AbortController();
  const reason = new Error('scenario cancelled');
  const { child } = redirectCli(`process.stdout.write('waiting'); ${HOLD_PROCESS}`, {
    backupSignal: backup.signal,
    onStdout: () => {
      scenario.abort(reason);
      backup.abort(new Error('child ignored scenario cancellation'));
    },
  });

  await expect(runCli('.', '.', 'start', ['--json'], scenario.signal)).rejects.toBe(reason);
  await expectReaped(child);
});

it('doctor and start JSON report an unapplied variant on OpenCode 2.0.429', async ({ signal }) => {
  const tmp = createTempDir('e2e-readiness-version');
  const projectDir = join(tmp, 'project');
  const stateHome = join(tmp, 'state');
  const home = useTrustHome('e2e-readiness-429-home');
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  const restorePath = activateSafeCliShimPath(bin);
  let running: ReturnType<typeof runCli> | undefined;
  const run = (command: 'doctor' | 'start', args: string[]) => {
    running = runCli(projectDir, stateHome, command, args, signal);
    return running;
  };
  onTestFinished(async () => {
    await running?.then(
      () => undefined,
      () => undefined,
    );
    restorePath();
    home.restore();
    cleanupTempDir(tmp);
  });
  createTestGitRepo(projectDir);

  writeFakeCli(
    bin,
    'opencode',
    `case "$*" in
  --version) printf '%s\\n' '${VERSION}' ;;
  'auth list --standalone --format json')
    printf '%s\\n' '[{"id":"opencode-go","name":"OpenCode Go","connections":[{"type":"credential"}]}]' ;;
  'api GET /api/model --standalone'*) printf '%s\\n' '{"data":[]}' ;;
  *) printf 'Unexpected OpenCode arguments: %s\\n' "$*" >&2; exit 1 ;;
esac
`,
  );
  const opencode = { kind: 'cli', tool: 'opencode', contextLength: 200_000 } as const;
  writeConfig(
    projectDir,
    makeConfig({
      planner: opencode,
      implementer: opencode,
      reviewer: { ...opencode, variant: 'high' },
      validation: { endChecks: false, testCommand: 'node --version' },
      workflow: { approve: 'none' },
    }),
  );

  const human = await run('doctor', []);
  expect(human.exitCode, human.stdout + human.stderr).toBe(0);
  const humanText = stripVTControlCharacters(human.stdout);
  expect(humanText).toContain(`warning  ${VARIANT_WARNING.summary}`);
  expect(humanText).toContain(`Fix: ${VARIANT_WARNING.remediation}`);

  const doctor = await run('doctor', ['--json']);
  expect(doctor.exitCode, doctor.stdout + doctor.stderr).toBe(0);
  const start = await run('start', ['Add a greeting helper', '--json']);
  const checks = [doctor, start].map(({ readiness, stdout, stderr }) => {
    if (readiness === undefined) throw new Error(`Missing readiness_report\n${stdout}${stderr}`);
    const { report } = readiness;
    expect(report.status).toBe('ready-with-warnings');
    return report.checks.find(({ id }) => id === VARIANT_WARNING.id);
  });
  expect(checks).toEqual([VARIANT_WARNING, VARIANT_WARNING]);
});
