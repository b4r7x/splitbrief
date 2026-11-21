import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { entryStoreDir } from '../../isolation/entry-snapshot.js';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeCallbacks,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import {
  cannotConsult,
  consultCallAnswering,
  guidanceConsult,
} from '#testing/helpers/typed-planner.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeImplStateWithMetadata as implementingState } from '#testing/helpers/factories/workflow-state.js';
import { makeAttemptBrief } from '#testing/helpers/factories/attempt-brief.js';
import { readCliPrompt } from '#testing/helpers/prompt-cli-script.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { withLocalCatalog } from '#testing/helpers/faux/local-catalog.js';
import { CONFIRM_PHRASE } from '../../../../core/approval/types.js';
import { WORKFLOW_CANCEL_REASON_USER } from '../../../events/workflow-cancel.js';
import type { OrchestratorCallbacks } from '../../types.js';
import type { Config } from '../../../../core/schemas/config.js';
import type { Task } from '../../../../core/schemas/task.js';
import { readEvidenceLedger } from '../../../../core/evidence/ledger-storage.js';
import type { Implementer, ImplementerOptions } from '../../../implementers/types.js';
import { createCommandImplementer } from '../../../implementers/command-invoke.js';
import { createApiImplementer } from '../../../implementers/api.js';
import { getChangedFilesSnapshot } from '../../approval/file-snapshots/capture.js';
import { getChangedFilesSinceSnapshot } from '../../approval/file-snapshots/changed-since.js';
import { createRunIsolation } from '../../isolation/create.js';
import { processError } from '../../../../lib/process/errors.js';
import * as commandRunner from '../../../../lib/process/spawn/run-command.js';
import { gateAttemptChanges } from './attempt.js';
import { runSingleTask } from '../step.js';

const SECRET = '.env.local';
const ORIGINAL = 'MODE=original\n';
const LEAKED = 'MODE=leaked\n';
const HELLO = 'src/hello.ts';
const HELLO_TEXT = 'export const hello = 1;\n';
const EARLIER = 'src/earlier.ts';
const EARLIER_TEXT = 'export const earlier = true;\n';

const BASE_CONFIG = {
  approval: { feedRejectionsToPlanner: true },
  validation: { endChecks: false, testCommand: 'noop' },
  workflow: { review: 'task' },
} as const;

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) await dispose();
  cleanupTaskProjects();
});

function writeBoth(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, HELLO), HELLO_TEXT);
  writeFileSync(join(dir, SECRET), LEAKED);
}

function directWriter(): Implementer {
  const write = async ({ projectDir }: ImplementerOptions) => {
    writeBoth(projectDir);
    return { success: true as const, output: 'ok', usage: { inputTokens: 10, outputTokens: 5 } };
  };
  return makeImplementer({
    capabilities: { writesFiles: 'direct' },
    implement: vi.fn().mockImplementation(write),
    retry: vi.fn().mockImplementation(write),
  });
}

function bundleResponse(files: Array<{ path: string; action: string; content: string }>) {
  return makeOpenAiSseResponse([{ content: JSON.stringify({ version: 1, files }) }]);
}

type Transport = {
  name: 'cli' | 'agent' | 'api' | 'shell';
  /** The writer asks before it writes, so a denied file never lands and the brief does not finish. */
  confirmsBeforeWrite: boolean;
  task: Task;
  build: () => { config: Config; implementer: Implementer };
};

const helloTask = makeTask({
  id: 'T001',
  action: 'create',
  suggestedFiles: [HELLO, SECRET],
  scope: { inBounds: [HELLO, SECRET] },
});

const TRANSPORTS: Transport[] = [
  {
    name: 'cli',
    confirmsBeforeWrite: false,
    task: helloTask,
    build: () => ({ config: makeConfig(BASE_CONFIG), implementer: directWriter() }),
  },
  {
    name: 'agent',
    confirmsBeforeWrite: false,
    task: helloTask,
    build: () => {
      const config = makeConfig({
        ...BASE_CONFIG,
        implementer: {
          model: 'test',
          contextLength: 8192,
          temperature: 0.3,
          kind: 'agent',
          command: 'bash',
          args: [
            '-c',
            `${readCliPrompt()}\nmkdir -p src && printf '${HELLO_TEXT.trimEnd()}\\n' > ${HELLO} && printf '${LEAKED.trimEnd()}\\n' > ${SECRET}`,
          ],
        },
      });
      return {
        config,
        implementer: createCommandImplementer(config, 'agent', executableReceipt('/bin/bash')),
      };
    },
  },
  {
    name: 'api',
    confirmsBeforeWrite: true,
    task: helloTask,
    build: () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          withLocalCatalog(['qwen2.5-coder:7b'], () =>
            bundleResponse([
              { path: HELLO, action: 'create', content: HELLO_TEXT },
              { path: SECRET, action: 'modify', content: LEAKED },
            ]),
          ),
        ),
      );
      const config = makeConfig(BASE_CONFIG);
      return { config, implementer: createApiImplementer(config) };
    },
  },
  {
    name: 'shell',
    confirmsBeforeWrite: true,
    task: makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: [SECRET],
      scope: { inBounds: [SECRET] },
    }),
    build: () => {
      const config = makeConfig({
        ...BASE_CONFIG,
        implementer: {
          model: 'test',
          contextLength: 8192,
          temperature: 0.3,
          kind: 'shell',
          command: '/bin/sh',
          args: ['-c', `cat >/dev/null; printf '\`\`\`\\n${LEAKED.trimEnd()}\\n\`\`\`\\n'`],
          outputFormat: 'text',
        },
      });
      return {
        config,
        implementer: createCommandImplementer(config, 'shell', executableReceipt('/bin/sh')),
      };
    },
  },
];

async function runInWorkspace(opts: {
  task: Task;
  config: Config;
  implementer: Implementer;
  /** The brief check: it reads the workspace it runs in and passes or fails. */
  check: (projectDir: string) => boolean;
  approve?: boolean;
  onApproval?: OrchestratorCallbacks['onTieredApproval'];
  seededFiles?: Record<string, string>;
}) {
  const task: Task = {
    ...opts.task,
    checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
  };
  vi.spyOn(commandRunner, 'runCommand').mockImplementation(async (_cmd, _args, options) => {
    if (opts.check(options?.cwd ?? '')) return { stdout: '', stderr: '', code: 0 };
    throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'hello is 0', output: '' });
  });
  const { projectDir, sessionId } = setupTaskProject({ [SECRET]: ORIGINAL, ...opts.seededFiles });
  const isolation = createRunIsolation({
    projectDir,
    sessionId,
    strategy: 'worktree',
    onFallback: () => {},
  });
  disposers.push(() => isolation.dispose());
  const workspaceDir = (await isolation.open({ config: opts.config })).projectDir;
  // An earlier brief's accepted output, still only in the run workspace.
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  writeFileSync(join(workspaceDir, EARLIER), EARLIER_TEXT);

  const onTieredApproval = vi.fn<NonNullable<OrchestratorCallbacks['onTieredApproval']>>(
    opts.onApproval ??
      (async () =>
        opts.approve === true
          ? { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'needed' }
          : { decision: 'deny', reason: 'no' }),
  );
  const { callbacks } = makeCallbacks({ onTieredApproval });
  let consults = 0;
  const state = await runSingleTask({
    wctx: makeTaskWorkflowContext({
      projectDir,
      sessionId,
      workspaceDir,
      callbacks,
      implementer: opts.implementer,
      planner: makePlanner({
        typedCall: consultCallAnswering(() =>
          ++consults === 1 ? guidanceConsult() : cannotConsult(),
        ),
      }),
      config: opts.config,
      isolation,
    }),
    task,
    index: 0,
    totalTasks: 1,
    state: implementingState([task]),
    taskBreakdowns: [],
    setTrackedState: vi.fn(),
    setCurrentTask: vi.fn(),
  });
  return { projectDir, sessionId, workspaceDir, state, onTieredApproval };
}

function read(dir: string, file: string): string {
  return readFileSync(join(dir, file), 'utf8');
}

describe('gateAttemptChanges', () => {
  it.each(TRANSPORTS)(
    '$name: protected file edited, approval denied, bytes restored before validation, earlier accepted changes kept',
    { timeout: 60_000 },
    async (transport) => {
      const seen: Array<{ secret: string; earlier: string }> = [];
      const check = (projectDir: string) => {
        seen.push({ secret: read(projectDir, SECRET), earlier: read(projectDir, EARLIER) });
        return true;
      };
      const { config, implementer } = transport.build();

      const run = await runInWorkspace({
        task: transport.task,
        config,
        implementer,
        check,
      });

      expect(run.onTieredApproval).toHaveBeenCalledTimes(1);
      expect(run.onTieredApproval).toHaveBeenCalledWith(
        expect.objectContaining({ actionDescription: `write ${SECRET}` }),
      );
      expect(seen).toEqual(
        transport.confirmsBeforeWrite ? [] : [{ secret: ORIGINAL, earlier: EARLIER_TEXT }],
      );
      expect(read(run.workspaceDir, SECRET)).toBe(ORIGINAL);
      expect(read(run.workspaceDir, EARLIER)).toBe(EARLIER_TEXT);
      expect(read(run.projectDir, SECRET)).toBe(ORIGINAL);
      if (!transport.confirmsBeforeWrite) {
        expect(read(run.workspaceDir, HELLO)).toBe(HELLO_TEXT);
        expect(run.state.tasks[0]?.status).toBe('done');
      }
      expect(readEvidenceLedger(run)?.rejections).toContainEqual(
        expect.objectContaining({ actionDescription: `write ${SECRET}` }),
      );
    },
  );

  it('direct writer gates the observed changes after the call', { timeout: 60_000 }, async () => {
    let runDir = '';
    const implement = vi.fn<Implementer['implement']>(async ({ projectDir }) => {
      mkdirSync(join(projectDir, 'src'), { recursive: true });
      writeFileSync(join(projectDir, HELLO), 'export const hello = 0;\n');
      return { success: true, output: 'first pass' };
    });
    const retry = vi.fn<Implementer['retry']>(async ({ projectDir }) => {
      runDir = projectDir;
      writeBoth(projectDir);
      return { success: true, output: 'retry' };
    });
    const seen: string[] = [];
    const run = await runInWorkspace({
      task: helloTask,
      config: makeConfig(BASE_CONFIG),
      implementer: makeImplementer({ implement, retry, capabilities: { writesFiles: 'direct' } }),
      check: (projectDir) => {
        seen.push(read(projectDir, SECRET));
        return seen.length > 1;
      },
      onApproval: async () => {
        expect(read(runDir, SECRET)).toBe(LEAKED);
        return { decision: 'deny', reason: 'keep settings' };
      },
    });
    expect(run.onTieredApproval).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([ORIGINAL, ORIGINAL]);
    expect(read(run.workspaceDir, HELLO)).toBe(HELLO_TEXT);
    expect(read(run.workspaceDir, EARLIER)).toBe(EARLIER_TEXT);
    expect(run.state.tasks[0]?.status).toBe('done');
  });

  it.each([
    ['shell', 'allow'],
    ['shell', 'deny'],
    ['shell', 'cancel'],
    ['api', 'allow'],
    ['api', 'deny'],
    ['api', 'cancel'],
  ] as const)(
    '%s retry asks while the protected path still has its old bytes: %s',
    { timeout: 60_000 },
    async (name, answer) => {
      const later = '.env.test';
      const transport = TRANSPORTS.find((entry) => entry.name === name);
      if (transport === undefined) throw new Error('missing test transport');
      const { config, implementer } = transport.build();
      if (name === 'api') {
        vi.stubGlobal(
          'fetch',
          vi.fn(
            withLocalCatalog(['qwen2.5-coder:7b'], () =>
              bundleResponse([
                { path: SECRET, action: 'modify', content: LEAKED },
                { path: later, action: 'modify', content: LEAKED },
              ]),
            ),
          ),
        );
      }
      let runDir = '';
      const stagedRetry = vi.fn<Implementer['retry']>(async (opts) => {
        runDir = opts.projectDir;
        return implementer.retry(opts);
      });
      const seen: Array<[string, string]> = [];
      let checks = 0;
      const run = await runInWorkspace({
        task: makeTask({
          action: 'modify',
          suggestedFiles: name === 'shell' ? [SECRET] : [SECRET, later],
        }),
        config,
        implementer: {
          ...implementer,
          retry: stagedRetry,
          implement: async () => ({ success: true, output: 'first pass' }),
        },
        seededFiles: { [later]: ORIGINAL },
        check: () => ++checks > 1,
        onApproval: async ({ actionDescription }) => {
          const file = actionDescription.replace('write ', '');
          seen.push([file, read(runDir, file)]);
          if (answer === 'allow' || (name === 'api' && file === SECRET && answer === 'deny')) {
            return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'needed' };
          }
          return {
            decision: 'deny',
            reason: answer === 'cancel' ? WORKFLOW_CANCEL_REASON_USER : 'keep the original',
          };
        },
      });

      const promptPaths = name === 'api' && answer !== 'cancel' ? [SECRET, later] : [SECRET];
      expect(seen).toEqual(promptPaths.map((file) => [file, ORIGINAL]));
      expect(run.onTieredApproval).toHaveBeenCalledTimes(promptPaths.length);
      expect(stagedRetry).toHaveBeenCalledTimes(1);
      expect(read(run.workspaceDir, SECRET)).toBe(
        answer === 'allow' ? (name === 'shell' ? LEAKED.trimEnd() : LEAKED) : ORIGINAL,
      );
      expect(checks).toBe(answer === 'allow' ? 2 : 1);
      if (answer === 'allow') expect(run.state.tasks[0]?.status).toBe('done');
      if (answer === 'deny') {
        expect(run.state.pendingRecovery?.reason).toBe('approval-denied');
        if (name === 'api') {
          const result = await stagedRetry.mock.results[0]?.value;
          expect(result?.applyResult).toMatchObject({
            status: 'rejected',
            code: 'denied',
            applied: [],
          });
          expect(readEvidenceLedger(run)?.tasks[0]?.apiApply).toMatchObject({
            status: 'rejected',
            code: 'denied',
            candidatePaths: [SECRET, later],
            applied: [],
          });
          expect(read(run.workspaceDir, later)).toBe(ORIGINAL);
        }
      }
      if (answer === 'cancel') {
        expect(run.state.pendingRecovery).toBeUndefined();
        expect(run.state.interruptedStep?.step).toMatchObject({ kind: 'brief', taskId: 'T001' });
      }
    },
  );

  it('api: every file a bundle confirmed before the write is not asked again', {
    timeout: 60_000,
  }, async () => {
    const SECOND = '.env.test';
    vi.stubGlobal(
      'fetch',
      vi.fn(
        withLocalCatalog(['qwen2.5-coder:7b'], () =>
          bundleResponse([
            { path: SECRET, action: 'modify', content: LEAKED },
            { path: SECOND, action: 'create', content: LEAKED },
          ]),
        ),
      ),
    );
    const config = makeConfig(BASE_CONFIG);
    const task = makeTask({
      id: 'T001',
      action: 'modify',
      suggestedFiles: [SECRET, SECOND],
      scope: { inBounds: [SECRET, SECOND] },
    });

    const run = await runInWorkspace({
      task,
      config,
      implementer: createApiImplementer(config),
      check: () => true,
      approve: true,
    });

    expect(run.onTieredApproval).toHaveBeenCalledTimes(2);
    expect(run.state.tasks[0]?.status).toBe('done');
  });

  it('staged copy: a mode-only change to a protected file is asked about', async () => {
    const CI_FILE = '.gitlab-ci.yml';
    const { projectDir, sessionId } = setupTaskProject({ [CI_FILE]: 'stages: []\n' });
    const config = makeConfig(BASE_CONFIG);
    const isolation = createRunIsolation({
      projectDir,
      sessionId,
      strategy: 'staged-copy',
      onFallback: () => {},
    });
    disposers.push(() => isolation.dispose());
    const workspace = await isolation.acquire({
      role: 'implementer',
      config,
      brief: makeAttemptBrief(),
    });
    chmodSync(join(workspace.projectDir, CI_FILE), 0o755);
    const onTieredApproval = vi.fn().mockResolvedValue({ decision: 'deny', reason: 'no' });
    const task = makeTask({ id: 'T001', action: 'modify', suggestedFiles: [CI_FILE] });

    const gate = await gateAttemptChanges({
      wctx: makeTaskWorkflowContext({
        projectDir,
        sessionId,
        workspaceDir: workspace.projectDir,
        callbacks: makeCallbacks({ onTieredApproval }).callbacks,
        config,
        isolation,
      }),
      task,
      state: implementingState([task]),
      workspace,
      preApprovedFiles: [],
    });

    expect(onTieredApproval).toHaveBeenCalledWith(
      expect.objectContaining({ actionDescription: `write ${CI_FILE}` }),
    );
    expect(gate.outcome).toBe('denied');
  });

  it('an unsuccessful attempt that cannot be discarded blocks the next attempt', async () => {
    const { projectDir, sessionId } = setupTaskProject({ [HELLO]: HELLO_TEXT });
    const config = makeConfig(BASE_CONFIG);
    const isolation = createRunIsolation({
      projectDir,
      sessionId,
      strategy: 'staged-copy',
      onFallback: () => {},
    });
    disposers.push(() => isolation.dispose());
    const failed = await isolation.acquire({
      role: 'implementer',
      config,
      brief: makeAttemptBrief(),
    });
    writeFileSync(join(failed.projectDir, HELLO), 'export const hello = "failed";\n');
    rmSync(entryStoreDir({ projectDir, sessionId }), { recursive: true, force: true });

    failed.cleanup();

    await expect(
      isolation.acquire({ role: 'implementer', config, brief: makeAttemptBrief() }),
    ).rejects.toMatchObject({
      kind: 'isolation-cleanup-failed',
    });
  });

  it('a denied file that cannot be restored discards the attempt and stops before validation', async () => {
    const { projectDir, sessionId } = setupTaskProject({ [SECRET]: ORIGINAL });
    const snapshot = await getChangedFilesSnapshot(projectDir);
    writeFileSync(join(projectDir, SECRET), LEAKED);
    const failure = new Error('restore failed');
    const cleanup = vi.fn();
    const onTieredApproval = vi.fn().mockResolvedValue({ decision: 'deny', reason: 'no' });

    await expect(
      gateAttemptChanges({
        wctx: makeTaskWorkflowContext({
          projectDir,
          sessionId,
          callbacks: makeCallbacks({ onTieredApproval }).callbacks,
          config: makeConfig(BASE_CONFIG),
        }),
        task: makeTask({ id: 'T001', action: 'modify', suggestedFiles: [SECRET] }),
        state: implementingState([]),
        workspace: {
          projectDir,
          sandboxEnv: {},
          snapshot,
          targetBaseline: undefined,
          changedFiles: () => getChangedFilesSinceSnapshot(projectDir, snapshot),
          cleanup,
          revert: vi.fn(),
          discard: () => Promise.reject(failure),
        },
        preApprovedFiles: [],
      }),
    ).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledWith();
  });

  it('neither asks about nor attributes checkout edits when the attempt changed nothing', async () => {
    const { projectDir, sessionId } = setupTaskProject({ [SECRET]: ORIGINAL, [HELLO]: HELLO_TEXT });
    const config = makeConfig(BASE_CONFIG);
    const isolation = createRunIsolation({
      projectDir,
      sessionId,
      strategy: 'worktree',
      onFallback: () => {},
    });
    disposers.push(() => isolation.dispose());
    const workspace = await isolation.acquire({
      role: 'implementer',
      config,
      brief: makeAttemptBrief(),
    });
    writeFileSync(join(projectDir, SECRET), LEAKED);
    writeFileSync(join(projectDir, HELLO), 'export const hello = "operator";\n');
    const onTieredApproval = vi.fn();

    const gate = await gateAttemptChanges({
      wctx: makeTaskWorkflowContext({
        projectDir,
        sessionId,
        workspaceDir: workspace.projectDir,
        isolation,
        config,
        callbacks: makeCallbacks({ onTieredApproval }).callbacks,
      }),
      task: helloTask,
      state: implementingState([helloTask]),
      workspace,
      preApprovedFiles: [],
    });

    expect(gate).toEqual({ outcome: 'allow', approvedFiles: [] });
    expect(onTieredApproval).not.toHaveBeenCalled();
    expect(readFileSync(join(projectDir, SECRET), 'utf8')).toBe(LEAKED);
  });
});
