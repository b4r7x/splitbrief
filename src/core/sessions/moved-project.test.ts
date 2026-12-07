import {
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { STATE_FILE, sessionDir } from '../paths.js';
import type { RetainedWorkspace } from '../schemas/retained-workspace.js';
import { taskId } from '../schemas/task.js';
import type { WorkflowState } from '../schemas/workflow/state.js';
import { boundEngineEventForConsumer } from '../../engine/events/bound.js';
import { retentionError } from '../../engine/orchestrator/isolation/retention.js';
import { installDiagnosticSink, warnStderr } from '../../lib/warn.js';
import { publishTerminalDiagnostic } from '../../utils/display-text/diagnostic.js';
import { publication, publicationRecord } from '../../utils/display-text/publication.js';
import { DEFAULT_REDACTION_MARKER } from '../../utils/redact/secrets.js';
import { errorText, toErrorMessage } from '../../utils/format/errors.js';
import { movedProjectMessage, movedProjectOrigin } from './moved-project.js';
import { readRunRecord } from './run/record-io.js';

const SENSITIVE_FOLDERS = ['sk-learn-classification-examples', 'Bearer Foundation'] as const;
const ADJACENT_CREDENTIAL = 'Bearer mF_9.B5f-4.1JqM';
const MASKED_CREDENTIAL = `Bearer ${DEFAULT_REDACTION_MARKER}`;
const SESSION_ID = '2026-12-08-moved';
const STEP = { kind: 'brief', taskId: taskId('T001'), attempt: 0 } as const;

let rootDir = '';

afterEach(() => {
  if (rootDir !== '') cleanupTempDir(rootDir);
  rootDir = '';
});

function createRoot(): string {
  rootDir = realpathSync(createTempDir('moved-project-test-'));
  return rootDir;
}

function writeRetainedRecord(
  projectDir: string,
  originalDir: string,
  kind: 'worktree' | 'staged-copy',
): void {
  const record: RetainedWorkspace = {
    version: 1,
    retained: true,
    projectDir: originalDir,
    sessionId: SESSION_ID,
    owner: { runId: SESSION_ID, buildSeat: 'a'.repeat(64) },
    location:
      kind === 'worktree'
        ? { kind: 'worktree' }
        : {
            kind: 'staged-copy',
            leaf: 'stage-0123456789abcdef0123456789abcdef',
            rootDirectory: { dev: 1, ino: 2, birthtimeMs: 3 },
          },
    directory: { dev: 1, ino: 4, birthtimeMs: 5 },
    snapshot: { head: '', files: [], dirtyFileContents: {} },
    targetFiles: {},
  };
  writeFileSync(
    join(sessionDir(projectDir, SESSION_ID), 'retained-workspace.json'),
    JSON.stringify(record),
  );
}

function seedRun(
  root: string,
  folder: string,
  kind: 'checkout' | 'worktree' | 'staged-copy',
  extraState: Partial<WorkflowState> = {},
): { originalDir: string; movedDir: string } {
  const originalDir = join(root, folder);
  const movedDir = join(root, 'moved-project');
  mkdirSync(sessionDir(originalDir, SESSION_ID), { recursive: true });
  const workspacePath =
    kind === 'checkout'
      ? originalDir
      : kind === 'worktree'
        ? join(root, 'isolated-worktree')
        : join(
            sessionDir(originalDir, SESSION_ID),
            'stage-0123456789abcdef0123456789abcdef',
            'workspace',
          );
  const state = makeWorkflowState({
    phase: 'implementing',
    workspace: { kind, path: workspacePath, base: { snapshotId: 'base', head: null } },
    ...extraState,
  });
  writeFileSync(join(sessionDir(originalDir, SESSION_ID), STATE_FILE), JSON.stringify(state));
  if (kind !== 'checkout') writeRetainedRecord(originalDir, originalDir, kind);
  return { originalDir, movedDir };
}

describe('movedProjectOrigin', () => {
  it('keeps the saved checkout name when the old folder becomes a symlink', () => {
    const { originalDir, movedDir } = seedRun(createRoot(), 'Reports', 'checkout');
    const originFrom = (projectDir: string) =>
      movedProjectOrigin(readRunRecord({ projectDir, sessionId: SESSION_ID }, false));

    renameSync(originalDir, movedDir);
    symlinkSync(movedDir, originalDir);
    expect(originFrom(movedDir)).toBe(originalDir);
    expect(originFrom(originalDir)).toBe(originalDir);

    unlinkSync(originalDir);
    renameSync(movedDir, originalDir);
    expect(originFrom(originalDir)).toBeUndefined();
    symlinkSync(originalDir, movedDir);
    expect(originFrom(movedDir)).toBeUndefined();
  });

  it.each([
    { kind: 'checkout' as const, folder: 'sk-learn-classification-examples' },
    { kind: 'checkout' as const, folder: 'Bearer Foundation' },
    { kind: 'worktree' as const, folder: 'sk-learn-classification-examples' },
    { kind: 'worktree' as const, folder: 'Bearer Foundation' },
    { kind: 'staged-copy' as const, folder: 'sk-learn-classification-examples' },
    { kind: 'staged-copy' as const, folder: 'Bearer Foundation' },
  ])(
    'reads the typed $kind origin for $folder across move and restore even with a masked saved failure',
    ({ kind, folder }) => {
      const root = createRoot();
      const { originalDir, movedDir } = seedRun(root, folder, kind, {
        lastFailure: {
          step: STEP,
          message: `This run started in ${join(root, 'sk-***REDACTED***')}. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`,
          at: '2026-12-08T00:00:00.000Z',
        },
      });

      renameSync(originalDir, movedDir);
      const movedRecord = readRunRecord({ projectDir: movedDir, sessionId: SESSION_ID }, false);
      expect(movedProjectOrigin(movedRecord)).toBe(originalDir);

      renameSync(movedDir, originalDir);
      const restoredRecord = readRunRecord(
        { projectDir: originalDir, sessionId: SESSION_ID },
        false,
      );
      expect(movedProjectOrigin(restoredRecord)).toBeUndefined();
    },
  );

  it.each(['worktree', 'staged-copy'] as const)(
    'does not treat an isolated %s workspace.path as the project origin when no retained record exists',
    (kind) => {
      const root = createRoot();
      const projectDir = join(root, 'ordinary-project');
      mkdirSync(sessionDir(projectDir, SESSION_ID), { recursive: true });
      const state = makeWorkflowState({
        phase: 'implementing',
        workspace: {
          kind,
          path: join(root, 'different-isolated-dir'),
          base: { snapshotId: 'base', head: null },
        },
      });
      writeFileSync(join(sessionDir(projectDir, SESSION_ID), STATE_FILE), JSON.stringify(state));

      const record = readRunRecord({ projectDir, sessionId: SESSION_ID }, false);
      expect(movedProjectOrigin(record)).toBeUndefined();
    },
  );
});

describe('movedProjectMessage publication', () => {
  it.each(SENSITIVE_FOLDERS)(
    'keeps %s whole through real error formatting, diagnostics, bounded events, and a second publication pass while masking adjacent credentials',
    (folder) => {
      const originalDir = `/Users/example/work/${folder}`;
      const expected = `This run started in ${originalDir}. Move the project back to that folder and start SPLITBRIEF there to continue the run, or end the run.`;

      const err = retentionError.moved(originalDir);
      expect(toErrorMessage(err)).toBe(expected);

      const firstPass = publishTerminalDiagnostic(errorText(err));
      expect(String(firstPass)).toBe(expected);

      const secondPass = publishTerminalDiagnostic(firstPass);
      expect(String(secondPass)).toBe(expected);

      const diagnostics: string[] = [];
      const release = installDiagnosticSink((message) => diagnostics.push(message));
      try {
        warnStderr(movedProjectMessage(originalDir), 'at-exit');
      } finally {
        release();
      }
      expect(diagnostics).toEqual([expected]);

      const adjacent = publication(`${ADJACENT_CREDENTIAL}\n`, movedProjectMessage(originalDir));
      const firstAdjacent = publishTerminalDiagnostic(adjacent, { preserveLineBreaks: true });
      expect(String(firstAdjacent)).toBe(`${MASKED_CREDENTIAL}\n${expected}`);
      expect(String(publishTerminalDiagnostic(firstAdjacent, { preserveLineBreaks: true }))).toBe(
        `${MASKED_CREDENTIAL}\n${expected}`,
      );

      const bounded = boundEngineEventForConsumer(
        publicationRecord({
          type: 'error' as const,
          ts: 1,
          phase: 'implementing' as const,
          message: adjacent,
        }),
        'tui',
      );
      expect(bounded.type === 'error' ? bounded.message : '').toBe(
        `${MASKED_CREDENTIAL}\n${expected}`,
      );
      const repassed = boundEngineEventForConsumer(bounded, 'session-log');
      expect(repassed.type === 'error' ? repassed.message : '').toBe(
        `${MASKED_CREDENTIAL}\n${expected}`,
      );

      // Ordinary prose naming the same characters without typed path provenance stays masked.
      expect(String(publishTerminalDiagnostic(`Refused ${originalDir}.`))).toContain(
        DEFAULT_REDACTION_MARKER,
      );
    },
  );
});
