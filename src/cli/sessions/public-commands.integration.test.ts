import { publicationRecord, type Publication } from '../../utils/display-text/publication.js';
import type { SessionRef } from '../../core/types/session-ref.js';
import { describe, expect, it } from 'vitest';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import {
  applyCommand,
  continueRunCommand,
  formatResumeCommand,
} from '../../core/recovery/resume-command.js';
import { generateSessionId } from '../../core/sessions/id.js';
import { ensureSessionDir } from '../../core/sessions/spec-files.js';
import { sha256Hex } from '../../utils/sha256.js';
import {
  boundHeadlessJsonRecord,
  type HeadlessJsonRecord,
} from '../../engine/events/public-json.js';
import { parseContinueActionOption } from '../options/continue-action.js';
import { resolveSessionAlias } from './aliases.js';

const freshId = (projectDir: string) =>
  generateSessionId({
    projectDir,
    feature: 'Support HTTP Bearer',
    now: new Date('2026-11-20T00:00:00Z'),
  });

const secret = 'sk-abcdefghijklmnopqrst';

const readyCommand = (
  ref: SessionRef,
  command: Publication,
  override: boolean,
): HeadlessJsonRecord =>
  publicationRecord({
    type: 'ready_to_apply',
    sessionId: ref.sessionId,
    override,
    applyCommand: command,
    discardCommand: continueRunCommand(ref, 'discard', '--json'),
  });

function projectedCommand(record: HeadlessJsonRecord, key: 'apply' | 'discard' | 'resume') {
  const bounded = boundHeadlessJsonRecord(record);
  if (bounded.type === 'ready_to_apply') {
    return key === 'discard' ? bounded.discardCommand : bounded.applyCommand;
  }
  if (bounded.type === 'recovery_required' || bounded.type === 'input_required')
    return bounded.resumeCommand;
  if (bounded.type === 'event' && bounded.data.type === 'recovery_prompted')
    return bounded.data.resumeCommand;
  throw new Error(`Missing public command in ${bounded.type}`);
}

function recoveryCommand(ref: SessionRef, suffix: '' | '--action' | '--reviewer') {
  const issue = makeRecoveryIssue({
    recommendedAction: suffix === '' ? 'decide-for-me' : 'retry-same-worker',
    ...(suffix === '--reviewer' && { facts: { reviewSeatNoImages: true } }),
  });
  return publicationRecord({
    type: 'recovery_required' as const,
    sessionId: ref.sessionId,
    halt: 'needs-you' as const,
    reason: issue.reason,
    message: `Provider token ${secret}`,
    availableActions: issue.availableActions,
    recommendedAction: issue.recommendedAction,
    resumeCommand: formatResumeCommand(ref, issue),
  });
}

describe('public continue commands', () => {
  it.each([
    ['apply', 'apply', false],
    ['apply as-is', 'apply-as-is', true],
    ['discard', 'discard', false],
  ] as const)('selects a new Bearer run and parses %s', async (_name, action, override) => {
    await withTempDir('public-apply', async (projectDir) => {
      const sessionId = freshId(projectDir);
      ensureSessionDir(projectDir, sessionId);
      const state = makeImplState([], {
        ...(override && { acceptedAsIs: { at: '2026-11-20T00:00:00Z', findings: [] } }),
      });
      const record = readyCommand(
        { projectDir, sessionId },
        applyCommand({ projectDir, sessionId }, state, '--json'),
        override,
      );
      const command = projectedCommand(record, action === 'discard' ? 'discard' : 'apply');
      expect(command).toBe(
        `splitbrief continue run:${sha256Hex(sessionId)} --project ${projectDir} --action ${action} --json`,
      );
      const [, , reference, , , flag, value] = command?.split(' ') ?? [];
      expect(flag).toBe('--action');
      expect(await resolveSessionAlias(reference, projectDir)).toBe(sessionId);
      expect(parseContinueActionOption(value?.split(' ')[0] ?? '')).toEqual({ action });
    });
  });

  it.each([
    ['', 'retry-same-worker'],
    ['--action', 'retry-same-worker'],
    ['--reviewer', 'retry-same-worker'],
  ] as const)('projects saved recovery guidance with first flag %j', async (firstFlag, action) => {
    await withTempDir('public-recovery', async (projectDir) => {
      const sessionId = '2026-09-12-support-bearer';
      ensureSessionDir(projectDir, sessionId);
      const record = recoveryCommand({ projectDir, sessionId }, firstFlag);
      const command = projectedCommand(record, 'resume');
      const ref = `run:${sha256Hex(sessionId)}`;
      expect(command).toBe(record.resumeCommand.replace(sessionId, ref));
      if (firstFlag === '--reviewer')
        expect(command).toBe(`splitbrief continue ${ref} --project ${projectDir}`);
      expect(await resolveSessionAlias(ref, projectDir)).toBe(sessionId);
      if (firstFlag === '--action') {
        const [, value] = command?.split(' --action ') ?? [];
        expect(parseContinueActionOption(value?.split(' ')[0] ?? '')).toEqual({ action });
      }
      expect(JSON.stringify(boundHeadlessJsonRecord(record))).not.toContain(secret);
    });
  });

  it('projects a bare continue using the same reference as the opener', async () => {
    await withTempDir('public-continue', async (projectDir) => {
      const sessionId = freshId(projectDir);
      ensureSessionDir(projectDir, sessionId);
      const command = projectedCommand(
        publicationRecord({
          type: 'input_required',
          sessionId,
          call: 'plan',
          message: 'Choose a default',
          questions: [],
          resumeCommand: continueRunCommand({ projectDir, sessionId }),
        }),
        'resume',
      );
      const ref = `run:${sha256Hex(sessionId)}`;
      expect(command).toBe(String(continueRunCommand({ projectDir, sessionId: ref })));
      expect(boundHeadlessJsonRecord({ type: 'session', sessionId })).toEqual({
        type: 'session',
        sessionId: ref,
      });
      expect(await resolveSessionAlias(ref, projectDir)).toBe(sessionId);
    });
  });

  it('projects the command of a recovery_prompted event', async () => {
    await withTempDir('public-recovery-event', async (projectDir) => {
      const sessionId = freshId(projectDir);
      ensureSessionDir(projectDir, sessionId);
      const recovery = recoveryCommand({ projectDir, sessionId }, '--reviewer');
      const command = projectedCommand(
        {
          type: 'event',
          data: {
            type: 'recovery_prompted',
            ts: 1,
            phase: 'final-review',
            issueId: 'issue-1',
            reason: recovery.reason,
            files: [],
            affectedTaskIds: [],
            availableActions: recovery.availableActions,
            recommendedAction: recovery.recommendedAction,
            headline: recovery.message,
            resumeCommand: recovery.resumeCommand,
          },
        },
        'resume',
      );
      const ref = `run:${sha256Hex(sessionId)}`;
      expect(command).toBe(`splitbrief continue ${ref} --project ${projectDir}`);
      expect(await resolveSessionAlias(ref, projectDir)).toBe(sessionId);
    });
  });

  it('selects the collision-suffixed run instead of the first run', async () => {
    await withTempDir('public-collision', async (projectDir) => {
      const first = freshId(projectDir);
      ensureSessionDir(projectDir, first);
      const sessionId = freshId(projectDir);
      ensureSessionDir(projectDir, sessionId);
      const record = readyCommand(
        { projectDir, sessionId },
        continueRunCommand({ projectDir, sessionId }, 'discard', '--json'),
        false,
      );
      const command = projectedCommand(record, 'discard');
      expect(sessionId).toBe(`${first}-2`);
      expect(command).toBe(
        `splitbrief continue ${sessionId} --project ${projectDir} --action discard --json`,
      );
      const [, , reference, , , , action] = command?.split(' ') ?? [];
      expect(await resolveSessionAlias(reference, projectDir)).toBe(sessionId);
      expect(parseContinueActionOption(action ?? '')).toEqual({ action: 'discard' });
    });
  });

  it('keeps an existing credential-shaped ID private in an executable command', async () => {
    await withTempDir('public-secret', async (projectDir) => {
      const sessionId = `2026-09-12-${secret}`;
      ensureSessionDir(projectDir, sessionId);
      const record = recoveryCommand({ projectDir, sessionId }, '--action');
      const command = projectedCommand(record, 'resume');
      expect(command).toBe(
        `splitbrief continue run:${sha256Hex(sessionId)} --project ${projectDir} --action retry --json`,
      );
      const [, , reference, , , , action] = command?.split(' ') ?? [];
      expect(await resolveSessionAlias(reference, projectDir)).toBe(sessionId);
      expect(parseContinueActionOption(action ?? '')).toEqual({ action: 'retry-same-worker' });
      expect(JSON.stringify(boundHeadlessJsonRecord(record))).not.toContain(secret);
    });
  });
});
