import { afterEach, describe, it, expect } from 'vitest';
import { gateChangedFiles } from './gate-files.js';
import type { GateChangedFilesInput } from './gate-files.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});
import type {
  TieredApprovalRequest,
  TieredApprovalResponse,
} from '../../../core/approval/types.js';
import { CONFIRM_PHRASE } from '../../../core/approval/types.js';
import { createInitialState } from '../../../core/state/machine.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { persistApprovalEvidence } from '../evidence/decisions.js';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { taskId } from '../../../core/schemas/task.js';
import { TaskSpecSchema } from '../../../core/schemas/plan.js';
import { taskFromSpec } from '../../spec/plan/tasks.js';
import { planConfirmations } from './confirm.js';

function makeInput(overrides: Partial<GateChangedFilesInput> = {}): GateChangedFilesInput {
  const { bus } = makeBusRecorder();
  const projectDir = createTempDir('splitbrief-test');
  dirs.push(projectDir);
  return {
    changedFiles: ['src/foo.ts'],
    projectDir,
    sessionId: 'sess-001',
    state: makeImplState([]),
    taskId: taskId('T001'),
    bus,
    callbacks: {
      onApprovalNeeded: async () => ({ approved: true }),
      onComplete: () => {},
    },
    ...overrides,
  };
}

describe('gateChangedFiles', () => {
  it('normalizes unsorted duplicate changed files and allows each write', async () => {
    const input = makeInput({
      changedFiles: ['src/z.ts', 'src/a.ts', 'src/z.ts'],
    });

    const result = await gateChangedFiles(input);

    expect(result.allow).toBe(true);
    expect(result.changedFiles).toEqual(['src/a.ts', 'src/z.ts']);
  });

  it('gates every file after a denial and names each denied path', async () => {
    const asked: string[] = [];
    const input = makeInput({
      changedFiles: ['package.json', '.env', 'go.mod'],
      callbacks: {
        onApprovalNeeded: async () => ({ approved: true }),
        onComplete: () => {},
        onTieredApproval: async (request): Promise<TieredApprovalResponse> => {
          asked.push(request.actionDescription);
          return request.actionDescription === 'write go.mod'
            ? { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'ok' }
            : { decision: 'deny', reason: 'no' };
        },
      },
    });

    const result = await gateChangedFiles(input);

    expect(asked).toEqual(['write .env', 'write go.mod', 'write package.json']);
    expect(result).toMatchObject({ allow: false, deniedFiles: ['.env', 'package.json'] });
  });

  it('returns the first rejected file and action when a later write is denied', async () => {
    const input = makeInput({
      changedFiles: ['package.json', '.env', 'package.json'],
      callbacks: {
        onApprovalNeeded: async () => ({ approved: true }),
        onComplete: () => {},
        onTieredApproval: async (request): Promise<TieredApprovalResponse> => {
          if (request.actionDescription === 'write .env') {
            return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'ok' };
          }
          return { decision: 'deny', reason: 'blocked manifest' };
        },
      },
    });

    const result = await gateChangedFiles(input);

    expect(result).toMatchObject({
      allow: false,
      deniedFiles: ['package.json'],
      actionDescription: 'write package.json',
      reason: 'blocked manifest',
    });
    expect(result.changedFiles).toEqual(['.env', 'package.json']);
  });

  it('saves each confirmation before opening the next prompt', async () => {
    let confirmIndex = 0;
    const reasons = ['config plane reason', 'package manifest reason'];
    const input = makeInput({
      changedFiles: ['package.json', '.splitbrief/config.yaml', 'package.json'],
      callbacks: {
        onApprovalNeeded: async () => ({ approved: true }),
        onComplete: () => {},
        onTieredApproval: async (): Promise<TieredApprovalResponse> => {
          if (confirmIndex === 1) {
            expect.soft(readEvidenceLedger(input)?.approvals).toEqual([
              expect.objectContaining({
                actionDescription: 'write .splitbrief/config.yaml',
                reason: 'config plane reason',
              }),
            ]);
          }
          const reason = reasons[confirmIndex] ?? 'fallback reason';
          confirmIndex++;
          return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason };
        },
      },
    });

    const result = await gateChangedFiles(input);

    expect(result.allow).toBe(true);
    expect(result.changedFiles).toEqual(['.splitbrief/config.yaml', 'package.json']);
    expect(readEvidenceLedger(input)?.approvals).toEqual([
      expect.objectContaining({
        actionDescription: 'write .splitbrief/config.yaml',
        reason: 'config plane reason',
      }),
      expect.objectContaining({
        actionDescription: 'write package.json',
        reason: 'package manifest reason',
      }),
    ]);
  });

  function recordingCallbacks(
    requests: TieredApprovalRequest[],
  ): GateChangedFilesInput['callbacks'] {
    return {
      onApprovalNeeded: async () => ({ approved: true }),
      onComplete: () => {},
      onTieredApproval: async (request): Promise<TieredApprovalResponse> => {
        requests.push(request);
        return { decision: 'deny', reason: 'denied' };
      },
    };
  }

  it('allows an ordinary path containing spaces', async () => {
    const requests: TieredApprovalRequest[] = [];
    const result = await gateChangedFiles(
      makeInput({
        changedFiles: ['src/my app.ts'],
        callbacks: recordingCallbacks(requests),
      }),
    );

    expect(result.allow).toBe(true);
    expect(requests).toEqual([]);
  });
});

describe('protected writes an approved plan lists', () => {
  it('lets the listed write pass without a prompt and still asks for an unlisted one', async () => {
    const asked: string[] = [];
    const input = makeInput({
      changedFiles: ['package.json', '.env'],
      callbacks: {
        onApprovalNeeded: async () => ({ approved: true }),
        onComplete: () => {},
        onTieredApproval: async (request): Promise<TieredApprovalResponse> => {
          asked.push(request.actionDescription);
          return { decision: 'deny', reason: 'no' };
        },
      },
    });
    const planned = makeTask({
      suggestedFiles: ['src/foo.ts'],
      protectedOperations: [{ path: 'package.json', operation: 'write' }],
    });
    persistApprovalEvidence({
      wctx: input,
      state: createInitialState('feature'),
      decision: { allow: true, confirmApprovals: planConfirmations([planned], input.projectDir) },
    });

    const result = await gateChangedFiles(input);

    expect(asked).toEqual(['write .env']);
    expect(result.allow).toBe(false);
    if (result.allow || result.cancelled) return;
    expect(result.deniedFiles).toEqual(['.env']);
  });

  it.each(['./package.json', 'src/../package.json'])(
    'matches a listed %s to the package.json the gate asks about',
    async (listed) => {
      const asked: string[] = [];
      const input = makeInput({
        changedFiles: ['package.json'],
        callbacks: {
          onApprovalNeeded: async () => ({ approved: true }),
          onComplete: () => {},
          onTieredApproval: async (request): Promise<TieredApprovalResponse> => {
            asked.push(request.actionDescription);
            return { decision: 'deny', reason: 'no' };
          },
        },
      });
      const planned = taskFromSpec(
        TaskSpecSchema.parse(
          makeTaskSpec({ protectedOperations: [{ path: listed, operation: 'write' }] }),
        ),
        input.projectDir,
      );
      persistApprovalEvidence({
        wctx: input,
        state: createInitialState('feature'),
        decision: { allow: true, confirmApprovals: planConfirmations([planned], input.projectDir) },
      });

      const result = await gateChangedFiles(input);

      expect(asked).toEqual([]);
      expect(result.allow).toBe(true);
    },
  );
});
