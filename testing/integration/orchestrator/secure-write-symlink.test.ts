import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { makeSummary } from '#testing/helpers/factories/summary.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  recordClipboardEntry,
  registerClipboardProject,
} from '../../../src/core/attachments/clipboard-retention.js';
import { createEvidenceLedger } from '../../../src/core/evidence/ledger-state.js';
import {
  evidenceLedgerPath,
  writeEvidenceLedger,
} from '../../../src/core/evidence/ledger-storage.js';
import {
  appendReviewChanges,
  REVIEW_CHANGES_FILE,
} from '../../../src/core/evidence/review-changes.js';
import { markHooksConfigTrusted } from '../../../src/core/hooks/trust.js';
import {
  READINESS_FILE,
  reviewPacketJsonPath,
  reviewPacketMarkdownPath,
  sessionDir,
  SPLITBRIEF_DIR,
  SUMMARY_FILE,
} from '../../../src/core/paths.js';
import { taskId } from '../../../src/core/schemas/task.js';
import { saveSummary } from '../../../src/core/sessions/io.js';
import {
  createSessionPreparationCandidate,
  prepareNewSession,
} from '../../../src/core/sessions/prepare.js';
import { recordRunnerPid, RUNNER_PIDS_FILE } from '../../../src/core/sessions/runner-pids.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import { resolveTrustStorePath } from '../../../src/core/trust/receipt-store.js';
import { analyzeBriefDrift } from '../../../src/engine/orchestrator/drift/analyze.js';
import { driftReportPath, writeDriftReport } from '../../../src/engine/orchestrator/drift/io.js';
import { writeReviewPacket } from '../../../src/engine/orchestrator/evidence/review-packet/build.js';
import {
  clearWorkspaceRecord,
  recordPath,
} from '../../../src/engine/orchestrator/isolation/retention.js';
import { NULL_CACHE } from '../../../src/engine/providers/model/runtime-snapshot.js';
import { confinedWriteFile } from '../../../src/lib/fs/confined.js';

vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

it('preserves symlink refusal at every other secure write call site', async () => {
  const home = useTrustHome('secure-write-symlink');
  try {
    const root = realpathSync(home.home);
    const projectDir = join(root, 'project');
    const ref = { projectDir, sessionId: 'secure-write-refusal' };
    const session = sessionDir(projectDir, ref.sessionId);
    mkdirSync(session, { recursive: true });
    await registerClipboardProject(projectDir);
    const keeper = join(session, 'keeper');
    writeFileSync(keeper, 'keep these bytes');
    const refusal = /refusing to write through symlink/iu;
    const sessionRefusal = /refusing to read through symlink/iu;
    const clipboardName = 'a'.repeat(64) + '.png';
    const jsonPacketRef = { ...ref, sessionId: 'secure-write-packet-json' };
    const markdownPacketRef = { ...ref, sessionId: 'secure-write-packet-markdown' };
    const writePacket = (sessionId: string) =>
      writeReviewPacket({
        ...ref,
        sessionId,
        workspaceDir: projectDir,
        state: createInitialState('Preserve the secure write policy'),
        summary: makeSummary(),
        finalReviewStatus: 'written',
        modelCache: NULL_CACHE,
      });
    const rows: ReadonlyArray<{
      path: string;
      write: () => unknown;
      failure?: RegExp;
      returned?: null;
    }> = [
      {
        path: join(session, RUNNER_PIDS_FILE),
        write: () => recordRunnerPid(ref, 123, null),
        failure: refusal,
      },
      {
        path: join(session, SUMMARY_FILE),
        write: () => saveSummary(ref, makeSession({ id: ref.sessionId })),
        failure: /Could not save the run summary.*refusing to write through symlink/iu,
      },
      {
        path: resolveTrustStorePath('hooks.json'),
        write: () => markHooksConfigTrusted(projectDir, {}),
        returned: null,
      },
      {
        path: join(session, REVIEW_CHANGES_FILE),
        write: () =>
          appendReviewChanges(ref, [
            {
              kind: 'unknown',
              taskId: taskId('T001'),
              briefHash: 'abc',
              path: 'app.ts',
              reason: 'capture-failed',
            },
          ]),
        failure: sessionRefusal,
      },
      {
        path: evidenceLedgerPath(ref),
        write: () =>
          writeEvidenceLedger(
            ref,
            createEvidenceLedger({
              sessionId: ref.sessionId,
              feature: 'Keep the ledger',
              tasks: [],
            }),
          ),
        failure: refusal,
      },
      {
        path: join(root, SPLITBRIEF_DIR, 'clipboard-retention', 'images', clipboardName),
        write: () => recordClipboardEntry(root, clipboardName, statSync(keeper, { bigint: true })),
      },
      {
        path: join(projectDir, recordPath(ref)),
        write: () => clearWorkspaceRecord(ref),
        failure: sessionRefusal,
      },
      {
        path: driftReportPath(ref),
        write: () =>
          writeDriftReport(
            ref,
            analyzeBriefDrift({ tasks: [], changedFiles: [], preRunChangedFiles: [] }),
          ),
        failure: refusal,
      },
      {
        path: join(projectDir, 'confined.txt'),
        write: () => confinedWriteFile(projectDir, 'confined.txt', 'replacement'),
        failure: refusal,
      },
      {
        path: reviewPacketJsonPath(jsonPacketRef),
        write: () => writePacket(jsonPacketRef.sessionId),
        failure: refusal,
      },
      {
        path: reviewPacketMarkdownPath(markdownPacketRef),
        write: () => writePacket(markdownPacketRef.sessionId),
        failure: refusal,
      },
    ];

    for (const { path, write, failure, returned } of rows) {
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(keeper, path);
      const result = Promise.resolve().then(write);
      if (failure === undefined) await expect.soft(result, path).resolves.toBe(returned);
      else await expect.soft(result, path).rejects.toThrow(failure);
      expect.soft(lstatSync(path).isSymbolicLink(), path).toBe(true);
      expect.soft(readFileSync(keeper, 'utf8'), path).toBe('keep these bytes');
    }

    const feature = 'Keep readiness evidence';
    const candidate = createSessionPreparationCandidate({ projectDir, feature });
    const readinessNonce = 'd9c75d5d-91af-47f0-bc3e-f7b39d3efd9a';
    const temporary = join(
      sessionDir(projectDir, candidate.sessionId),
      `.${READINESS_FILE}.${readinessNonce}.tmp`,
    );
    expect
      .soft(() =>
        prepareNewSession({
          projectDir,
          feature,
          config: makeConfig(),
          candidate,
          report: {
            generatedAt: '2026-11-22T10:00:00.000Z',
            projectDir,
            status: 'ready',
            counts: { ok: 0, info: 0, warning: 0, blocker: 0 },
            nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
            sections: [],
            metadata: {},
          },
          _beforeMutation: (boundary) => {
            if (boundary !== 'readiness') return;
            symlinkSync(keeper, temporary);
            vi.mocked(randomUUID).mockReturnValueOnce(readinessNonce);
          },
        }),
      )
      .toThrow(/Could not save the readiness report.*refusing to write through symlink/iu);
    expect(readFileSync(keeper, 'utf8')).toBe('keep these bytes');
  } finally {
    home.restore();
  }
});
