import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { readRunSnapshotLedger } from '../../snapshots/run/ledger.js';
import { acceptRunSnapshot, rejectRunSnapshot } from '../../snapshots/run/lifecycle.js';
import { listSnapshotIds, listSnapshots, readManifest } from '../../snapshots/manifest.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { snapshotFilesDir } from '../../../core/paths.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { runCodeDir } from '../kept-work.js';
import {
  ensureRunBaselineSnapshot,
  recordCheckoutRunSnapshot,
  recordRunSnapshotForRun,
} from './snapshots.js';

const sessionId = 'sess-run-snapshots';
let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'splitbrief-run-snapshots-'));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function captureBaseline(): Promise<void> {
  const { bus } = makeBusRecorder();
  await ensureRunBaselineSnapshot({ projectDir: tmp, sessionId, bus, phase: 'implementing' });
}

async function recordRun(sourceDir = tmp): Promise<void> {
  const { bus } = makeBusRecorder();
  const input = { projectDir: tmp, sessionId, bus, phase: 'final-review' as const, sourceDir };
  await recordRunSnapshotForRun(input);
}

async function lastRecordedFile(projectDir: string, path: string): Promise<string> {
  const ledger = await readRunSnapshotLedger(projectDir, sessionId);
  const id = ledger?.runSnapshotIds.at(-1);
  if (id === undefined) throw new Error('Missing run checkpoint');
  const manifest = await readManifest(projectDir, sessionId, id);
  const entry = manifest.fileEntries.find((file) => file.path === path);
  if (entry === undefined) throw new Error(`Missing blob for ${path}`);
  return readFile(join(snapshotFilesDir({ projectDir, sessionId }, id), entry.encodedName), 'utf8');
}

describe('ensureRunBaselineSnapshot', () => {
  it('captures the baseline once per run', async () => {
    await writeFile(join(tmp, 'feature.ts'), 'baseline');
    const first = makeBusRecorder();
    await ensureRunBaselineSnapshot({
      projectDir: tmp,
      sessionId,
      bus: first.bus,
      phase: 'implementing',
    });
    expect(first.events.filter((event) => event.type === 'snapshot_created')).toHaveLength(1);

    await writeFile(join(tmp, 'feature.ts'), 'implementer wrote this');
    const second = makeBusRecorder();
    await ensureRunBaselineSnapshot({
      projectDir: tmp,
      sessionId,
      bus: second.bus,
      phase: 'implementing',
    });

    // Re-entry (resume, rewind) must not re-baseline onto the implementer's work.
    expect(second.events.filter((event) => event.type === 'snapshot_created')).toHaveLength(0);
    expect((await listSnapshots(tmp, sessionId)).manifests).toHaveLength(0);
  });

  it('warns instead of failing the run when the snapshot cannot be written', async () => {
    await writeFile(join(tmp, 'blocker'), 'a file where the project dir should be');
    const { bus, events } = makeBusRecorder();

    await expect(
      ensureRunBaselineSnapshot({
        projectDir: join(tmp, 'blocker'),
        sessionId,
        bus,
        phase: 'implementing',
      }),
    ).resolves.toBeUndefined();

    const warning = events.find((event) => event.type === 'warning');
    expect(warning?.type === 'warning' && warning.message).toContain('snapshot (run-baseline)');
  });
});

describe('recordRunSnapshotForRun', () => {
  it.each(['explicit', 'legacy'] as const)(
    '%s checkout records one checkpoint with the checkout bytes',
    async (mode) => {
      await writeFile(join(tmp, 'feature.ts'), 'baseline');
      await captureBaseline();
      const other = join(tmp, 'other');
      await mkdir(other);
      await writeFile(join(other, 'feature.ts'), 'workspace bytes');
      await writeFile(join(tmp, 'feature.ts'), 'checkout bytes');
      const checkout = {
        kind: 'checkout',
        path: tmp,
        base: { snapshotId: 'base', head: null },
      } as const;

      const workspace = mode === 'explicit' ? checkout : undefined;
      await recordRun(runCodeDir(tmp, workspace));

      const ledger = await readRunSnapshotLedger(tmp, sessionId);
      expect(ledger?.runSnapshotIds).toHaveLength(1);
      await expect(lastRecordedFile(tmp, 'feature.ts')).resolves.toBe('checkout bytes');
    },
  );

  it('storage and ledger stay under the session project', async () => {
    const projectDir = join(tmp, 'project');
    const sourceDir = join(tmp, 'workspace');
    await mkdir(projectDir);
    await mkdir(sourceDir);
    const { bus } = makeBusRecorder();
    const ctx = { projectDir, sessionId, bus, phase: 'final-review' as const };
    await writeFile(join(projectDir, 'feature.ts'), 'baseline');
    await ensureRunBaselineSnapshot(ctx);
    await writeFile(join(projectDir, 'feature.ts'), 'result');
    await writeFile(join(sourceDir, 'feature.ts'), 'result');

    const input = { ...ctx, sourceDir };
    await recordRunSnapshotForRun(input);

    await expect(lastRecordedFile(projectDir, 'feature.ts')).resolves.toBe('result');
    await expect(readRunSnapshotLedger(sourceDir, sessionId)).resolves.toBeNull();
    await expect(listSnapshotIds(sourceDir, sessionId)).resolves.toEqual([]);
  });

  it('an unreadable pre-review source warns once and does not publish a substitute checkpoint', async () => {
    await writeFile(join(tmp, 'feature.ts'), 'baseline');
    const sourceDir = join(tmp, 'workspace');
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, 'feature.ts'), 'workspace bytes');
    const { bus, events } = makeBusRecorder();
    const input = { projectDir: tmp, sessionId, bus, phase: 'final-review' as const, sourceDir };
    await ensureRunBaselineSnapshot(input, { sourceDir });
    await rm(sourceDir, { recursive: true });
    await writeFile(join(tmp, 'feature.ts'), 'later checkout bytes');

    await recordRunSnapshotForRun(input);

    expect(events.filter((event) => event.type === 'warning')).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('snapshot (pre-final-review) failed'),
      }),
    ]);
    await expect(readRunSnapshotLedger(tmp, sessionId)).resolves.toBeNull();
    expect((await listSnapshots(tmp, sessionId)).manifests).toEqual([]);
  });

  it('records exactly one non-accepted run snapshot in the ledger', async () => {
    await writeFile(join(tmp, 'feature.ts'), 'baseline');
    await captureBaseline();
    await writeFile(join(tmp, 'feature.ts'), 'implementer wrote this');

    await recordRun();

    const ledger = await readRunSnapshotLedger(tmp, sessionId);
    expect(ledger?.runSnapshotIds).toHaveLength(1);
    expect(ledger?.accepted).toBe(false);
    expect(ledger?.rejected).toBe(false);
    const recordedId = ledger?.runSnapshotIds[0] ?? '';
    expect(ledger?.runSnapshotKinds?.[recordedId]).toBe('pre-final-review');
  });

  it('lets /run reject restore the baseline the run started from', async () => {
    await writeFile(join(tmp, 'kept.ts'), 'kept');
    await writeFile(join(tmp, 'edited.ts'), 'baseline');
    await captureBaseline();

    await writeFile(join(tmp, 'edited.ts'), 'implementer wrote this');
    await writeFile(join(tmp, 'created.ts'), 'implementer created this');
    await recordRun();

    const result = await rejectRunSnapshot(tmp, sessionId);

    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.restoredPaths).toEqual(['edited.ts']);
    expect(result.deletedPaths).toEqual(['created.ts']);
    expect(result.conflictedPaths).toEqual([]);
    expect(result.missingSnapshotFiles).toEqual([]);
    await expect(readFile(join(tmp, 'edited.ts'), 'utf-8')).resolves.toBe('baseline');
    await expect(readFile(join(tmp, 'kept.ts'), 'utf-8')).resolves.toBe('kept');
  });

  it('leaves an accepted run sealed against rejection', async () => {
    await writeFile(join(tmp, 'edited.ts'), 'baseline');
    await captureBaseline();
    await writeFile(join(tmp, 'edited.ts'), 'implementer wrote this');
    await recordRun();

    await acceptRunSnapshot(tmp, sessionId);
    const result = await rejectRunSnapshot(tmp, sessionId);

    expect(result.status).toBe('accepted');
    await expect(readFile(join(tmp, 'edited.ts'), 'utf-8')).resolves.toBe('implementer wrote this');
  });
});

describe('recordCheckoutRunSnapshot', () => {
  function runIn(kind: NonNullable<WorkflowState['workspace']>['kind']): WorkflowState {
    return makeWorkflowState({
      phase: 'implementing',
      currentTaskIndex: 1,
      workspace: { kind, path: tmp, base: { snapshotId: 'base', head: null } },
    });
  }

  it('post-task checkpoints stay checkout-only', async () => {
    await writeFile(join(tmp, 'feature.ts'), 'baseline');
    await captureBaseline();
    await writeFile(join(tmp, 'feature.ts'), 'implementer wrote this');
    const { bus } = makeBusRecorder();

    await recordCheckoutRunSnapshot({ projectDir: tmp, sessionId, bus, state: runIn('checkout') });
    for (const kind of ['worktree', 'staged-copy'] as const) {
      await recordCheckoutRunSnapshot({ projectDir: tmp, sessionId, bus, state: runIn(kind) });
    }

    const ledger = await readRunSnapshotLedger(tmp, sessionId);
    expect(ledger?.runSnapshotIds).toHaveLength(1);
    const recordedId = ledger?.runSnapshotIds.at(-1) ?? '';
    expect(ledger?.runSnapshotKinds?.[recordedId]).toBe('post-task');
    await expect(lastRecordedFile(tmp, 'feature.ts')).resolves.toBe('implementer wrote this');
    const result = await rejectRunSnapshot(tmp, sessionId);
    expect(result).toMatchObject({ status: 'rejected', restoredPaths: ['feature.ts'] });
  });

  it.each(['worktree', 'staged-copy'] as const)(
    'records nothing for a %s run, which never writes the project',
    async (kind) => {
      await writeFile(join(tmp, 'feature.ts'), 'baseline');
      await captureBaseline();
      const { bus } = makeBusRecorder();

      await recordCheckoutRunSnapshot({ projectDir: tmp, sessionId, bus, state: runIn(kind) });

      await expect(readRunSnapshotLedger(tmp, sessionId)).resolves.toBeNull();
    },
  );
});
