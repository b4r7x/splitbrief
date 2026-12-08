import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTask } from '#testing/helpers/factories/task.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../../core/paths.js';
import { continueRunCommand } from '../../../../core/recovery/resume-command.js';
import type { RecoveryIssue } from '../../../../core/schemas/recovery/schemas.js';
import { taskId } from '../../../../core/schemas/task.js';
import { createInitialState } from '../../../../core/state/machine.js';
import { boundEngineEventForConsumer } from '../../../../engine/events/bound.js';
import { createEventBus } from '../../../../engine/events/bus.js';
import { readRunEvents } from '../../../../engine/events/replay.js';
import type { EngineEvent, EngineEventOf } from '../../../../engine/events/types.js';
import {
  stagedWorkspaceRoot,
  workspaceDirectoryIdentity,
  writeRetainedWorkspace,
} from '../../../../engine/orchestrator/isolation/retention.js';
import { publishRecoveryActionFailed } from '../../../../engine/orchestrator/publish/recovery.js';
import { applySkipCurrentTaskRecoveryAction } from '../../../../engine/orchestrator/recovery/actions/skip-task.js';
import { createRecoveryBus } from '../../../../engine/orchestrator/recovery/bus.js';
import { publication } from '../../../../utils/display-text/publication.js';
import { DEFAULT_REDACTION_MARKER, redactSecrets } from '../../../../utils/redact/secrets.js';
import { rowLeadingCells } from '../row-format/markers.js';
import type { ConversationRowBlock } from '../types.js';
import { recoveryActionFailedRowBlock } from './recovery.js';

const CREDENTIAL = 'Bearer mF_9.B5f-4.1JqM';
const MASKED_CREDENTIAL = `Bearer ${DEFAULT_REDACTION_MARKER}`;
const PROJECT_NAMES = [
  'project',
  'Bearer Foundation',
  'password=fixtures',
  'sk-learn-classification-examples',
  'token:',
] as const;

const ISSUE: RecoveryIssue = {
  id: 'rec-1',
  taskId: taskId('T001'),
  reason: 'retry-exhausted',
  phase: 'implementing',
  status: 'awaiting-user',
  message: 'T001 failed',
  files: [],
  affectedTaskIds: [taskId('T001')],
  details: [],
  availableActions: ['skip-current-task', 'end-run'],
  recommendedAction: 'skip-current-task',
  createdAt: '2026-10-11T00:00:00.000Z',
};

let rootDir: string | undefined;

afterEach(() => {
  if (rootDir !== undefined) {
    cleanupTempDir(rootDir);
    rootDir = undefined;
  }
});

function shellArgv(command: string): string[] {
  const output = execFileSync('/bin/sh', {
    input: 'set -eu\nsplitbrief() { printf "%s\\0" splitbrief "$@"; }\n' + command,
    encoding: 'utf8',
  });
  return output.split('\0').slice(0, -1);
}

function wrappedLines(block: ConversationRowBlock | null): string[] {
  if (block === null) return [];
  return block
    .createRows(0, block.rowCount)
    .map((row) => row.segments.map((segment) => segment.text).join(''));
}

function joinWrappedRows(block: ConversationRowBlock | null): string {
  return wrappedLines(block).reduce(
    (acc, line) => (acc === '' ? line : acc + (/[ /]$/.test(acc) ? '' : ' ') + line),
    '',
  );
}

function expectRenderedProtectedCommand(
  rendered: string,
  ref: { projectDir: string; sessionId: string },
  commandText: string,
): void {
  const extracted = /Open (.+?) in a terminal to decide\./.exec(rendered)?.[1];
  expect(extracted).toBe(commandText);
  expect(shellArgv(extracted ?? '')).toEqual([
    'splitbrief',
    'continue',
    ref.sessionId,
    '--project',
    ref.projectDir,
  ]);
}

describe('recoveryActionFailedRowBlock', () => {
  it.each(PROJECT_NAMES)(
    'keeps the real project in a live recovery_action_failed row while masking prose and plain events for %s',
    (name) => {
      rootDir = createTempDir('recovery-row-live');
      const projectDir = join(rootDir, 'projects', name);
      const ref = { projectDir, sessionId: 'saved-run' };
      const command = continueRunCommand(ref);
      const commandText = String(command);

      const events: EngineEvent[] = [];
      const bus = createEventBus();
      bus.subscribe((event) => events.push(event));
      publishRecoveryActionFailed({
        bus,
        phase: 'implementing',
        issue: ISSUE,
        action: 'skip-current-task',
        message: publication(
          `SPLITBRIEF could not tell who wrote these protected files in ${projectDir}/workspace (${CREDENTIAL}): requirements.txt. Open `,
          command,
          ` in a terminal to decide. Plain copy: ${commandText}.`,
        ),
      });

      const live = events.find(
        (event): event is EngineEventOf<'recovery_action_failed'> =>
          event.type === 'recovery_action_failed',
      );
      if (!live) throw new Error('Missing live recovery_action_failed event');
      const bounded = boundEngineEventForConsumer(live, 'tui');
      if (bounded.type !== 'recovery_action_failed') throw new Error('Unexpected bounded event');

      for (const width of [1200, 80]) {
        const rendered = joinWrappedRows(recoveryActionFailedRowBlock('live', bounded, width));
        expectRenderedProtectedCommand(rendered, ref, commandText);
        expect(rendered).not.toContain(CREDENTIAL);
        expect(rendered).toContain(MASKED_CREDENTIAL);
        expect(rendered).toContain(redactSecrets(`Plain copy: ${commandText}.`));
        expect(rendered.slice(rendered.indexOf('SPLITBRIEF'), rendered.indexOf('Open '))).toBe(
          redactSecrets(
            `SPLITBRIEF could not tell who wrote these protected files in ${projectDir}/workspace (${CREDENTIAL}): requirements.txt. `,
          ),
        );
      }

      const ordinaryEvent: EngineEventOf<'recovery_action_failed'> = {
        ...bounded,
        message: live.message,
      };
      const ordinaryRendered = joinWrappedRows(
        recoveryActionFailedRowBlock('ordinary', ordinaryEvent, 1200),
      );
      expect(ordinaryRendered).toContain(redactSecrets(live.message));
      if (name === 'Bearer Foundation' || name === 'sk-learn-classification-examples') {
        expect(ordinaryRendered).not.toContain(commandText);
      }
    },
  );

  it.each(PROJECT_NAMES)(
    'rebuilds the real project in a reopened Skip row from the gate record while keeping plain journal rows masked for %s',
    async (name) => {
      rootDir = realpathSync(createTempDir('recovery-row-reopen'));
      const projectDir = join(rootDir, 'projects', name);
      const ref = { projectDir, sessionId: 'saved-run' };
      const sd = sessionDir(projectDir, ref.sessionId);
      mkdirSync(sd, { recursive: true });
      const leaf = 'stage-' + 'f'.repeat(32);
      const stagedRoot = stagedWorkspaceRoot(ref, leaf);
      const workspaceDir = join(stagedRoot, 'workspace');
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(join(workspaceDir, 'requirements.txt'), 'operator change');

      const workspace = {
        kind: 'staged-copy' as const,
        path: workspaceDir,
        base: { snapshotId: 'base', head: null },
      };
      const directory = await workspaceDirectoryIdentity(workspaceDir);
      const rootDirectory = await workspaceDirectoryIdentity(stagedRoot);
      if (directory === null || rootDirectory === null)
        throw new Error('Missing workspace directory identity');
      await writeRetainedWorkspace(ref, {
        ...ref,
        version: 1,
        retained: true,
        owner: { runId: ref.sessionId, buildSeat: 'test' },
        directory,
        location: {
          kind: 'staged-copy',
          leaf,
          rootDirectory,
        },
        snapshot: {
          head: '',
          files: [],
          dirtyFileContents: {},
          baselineFileHashes: {},
          restoreFiles: ['requirements.txt'],
        },
        targetFiles: {},
      });

      const state = {
        ...createInitialState('install dependencies'),
        phase: 'implementing' as const,
        workspace,
        tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
        currentTaskIndex: 0,
        pendingRecovery: ISSUE,
      };
      const liveEvents: EngineEvent[] = [];
      const bus = createRecoveryBus(ref);
      bus.subscribe((event) => liveEvents.push(event));
      const result = await applySkipCurrentTaskRecoveryAction(
        { ...ref, state, bus, action: 'skip-current-task' },
        ISSUE,
      );
      expect(result).toMatchObject({ ok: false, code: 'unconfirmed-workspace-writes' });
      const liveEvent = liveEvents.find(
        (event): event is EngineEventOf<'recovery_action_failed'> =>
          event.type === 'recovery_action_failed',
      );
      if (!liveEvent) throw new Error('Missing live recovery_action_failed event');
      const liveSkip = boundEngineEventForConsumer(liveEvent, 'tui');
      if (liveSkip.type !== 'recovery_action_failed') throw new Error('Unexpected bounded event');

      const commandText = String(continueRunCommand(ref));
      const gatedDir = `${workspaceDir} (${CREDENTIAL}) ${commandText}`;
      const logPath = join(sd, SESSION_LOG_FILE);
      // Append an identical ordinary string without a gate record, and a gate record with a credential in dir.
      appendFileSync(
        logPath,
        JSON.stringify({
          kind: 'event',
          ts: new Date(1_764_000_000_000).toISOString(),
          type: 'recovery_action_failed',
          phase: 'implementing',
          data: {
            issueId: ISSUE.id,
            reason: ISSUE.reason,
            action: 'skip-current-task',
            message: `${result.ok ? '' : result.message} (${CREDENTIAL})`,
          },
        }) +
          '\n' +
          JSON.stringify({
            kind: 'event',
            ts: new Date(1_764_000_000_001).toISOString(),
            type: 'recovery_action_failed',
            phase: 'implementing',
            data: {
              issueId: ISSUE.id,
              reason: ISSUE.reason,
              action: 'skip-current-task',
              message: 'stale text',
              gate: {
                kind: 'unconfirmed-workspace-writes',
                dir: gatedDir,
                files: ['requirements.txt'],
              },
            },
          }) +
          '\n',
      );

      const { events } = await readRunEvents(ref);
      const failed = events.filter(
        (event): event is EngineEventOf<'recovery_action_failed'> =>
          event.type === 'recovery_action_failed',
      );
      expect(failed).toHaveLength(3);
      const [fromSkip, ordinarySaved, gatedWithCredential] = failed;
      if (!fromSkip || !ordinarySaved || !gatedWithCredential)
        throw new Error('Missing replayed recovery_action_failed events');

      const expectedGatedProse = redactSecrets(
        `SPLITBRIEF could not tell who wrote these protected files in ${gatedDir}: requirements.txt. `,
      );
      for (const width of [1200, 80]) {
        const renderedSkip = joinWrappedRows(
          recoveryActionFailedRowBlock('reopen', fromSkip, width),
        );
        expectRenderedProtectedCommand(renderedSkip, ref, commandText);
        expect(renderedSkip).toBe(
          joinWrappedRows(recoveryActionFailedRowBlock('live', liveSkip, width)),
        );
        if (name === 'Bearer Foundation' || name === 'sk-learn-classification-examples') {
          expect(renderedSkip.slice(0, renderedSkip.indexOf('Open '))).toContain(
            DEFAULT_REDACTION_MARKER,
          );
        }

        const renderedGated = joinWrappedRows(
          recoveryActionFailedRowBlock('reopen-cred', gatedWithCredential, width),
        );
        expectRenderedProtectedCommand(renderedGated, ref, commandText);
        expect(renderedGated).not.toContain(CREDENTIAL);
        expect(renderedGated).toContain(MASKED_CREDENTIAL);
        const gatedProse = renderedGated.slice(
          renderedGated.indexOf('SPLITBRIEF'),
          renderedGated.indexOf('Open '),
        );
        expect(gatedProse).toBe(expectedGatedProse);
        if (name === 'Bearer Foundation' || name === 'sk-learn-classification-examples') {
          expect(gatedProse).not.toContain(commandText);
        }
      }

      const renderedOrdinary = joinWrappedRows(
        recoveryActionFailedRowBlock('reopen-ordinary', ordinarySaved, 1200),
      );
      expect(renderedOrdinary).not.toContain(CREDENTIAL);
      expect(renderedOrdinary).toContain(MASKED_CREDENTIAL);
      if (name === 'Bearer Foundation' || name === 'sk-learn-classification-examples') {
        expect(renderedOrdinary).not.toContain(commandText);
      }
    },
  );

  it('keeps a middle dot of the project in the wrapped Skip folder and command while dropping a wrapped prose separator, live and reopened', async () => {
    rootDir = realpathSync(createTempDir('recovery-row-dot'));
    const projectDir = join(rootDir, 'projects', 'Reports · Europe');
    const ref = { projectDir, sessionId: 'saved-run' };
    const sd = sessionDir(projectDir, ref.sessionId);
    mkdirSync(sd, { recursive: true });
    const leaf = 'stage-' + 'e'.repeat(32);
    const stagedRoot = stagedWorkspaceRoot(ref, leaf);
    const workspaceDir = join(stagedRoot, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'requirements.txt'), 'operator change');

    const directory = await workspaceDirectoryIdentity(workspaceDir);
    const rootDirectory = await workspaceDirectoryIdentity(stagedRoot);
    if (directory === null || rootDirectory === null)
      throw new Error('Missing workspace directory identity');
    await writeRetainedWorkspace(ref, {
      ...ref,
      version: 1,
      retained: true,
      owner: { runId: ref.sessionId, buildSeat: 'test' },
      directory,
      location: { kind: 'staged-copy', leaf, rootDirectory },
      snapshot: {
        head: '',
        files: [],
        dirtyFileContents: {},
        baselineFileHashes: {},
        restoreFiles: ['requirements.txt'],
      },
      targetFiles: {},
    });

    const state = {
      ...createInitialState('install dependencies'),
      phase: 'implementing' as const,
      workspace: {
        kind: 'staged-copy' as const,
        path: workspaceDir,
        base: { snapshotId: 'base', head: null },
      },
      tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
      currentTaskIndex: 0,
      pendingRecovery: ISSUE,
    };
    const liveEvents: EngineEvent[] = [];
    const bus = createRecoveryBus(ref);
    bus.subscribe((event) => liveEvents.push(event));
    const result = await applySkipCurrentTaskRecoveryAction(
      { ...ref, state, bus, action: 'skip-current-task' },
      ISSUE,
    );
    expect(result).toMatchObject({ ok: false, code: 'unconfirmed-workspace-writes' });

    const liveEvent = liveEvents.find(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    if (!liveEvent) throw new Error('Missing live recovery_action_failed event');
    const liveBounded = boundEngineEventForConsumer(liveEvent, 'tui');
    if (liveBounded.type !== 'recovery_action_failed') throw new Error('Unexpected bounded event');

    const { events: replayedEvents } = await readRunEvents(ref);
    const reopenedEvent = replayedEvents.find(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    if (!reopenedEvent) throw new Error('Missing reopened recovery_action_failed event');

    const command = continueRunCommand(ref);
    const commandText = String(command);
    const cardLeading = rowLeadingCells('card');

    for (const [label, event] of [
      ['live', liveBounded],
      ['reopened', reopenedEvent],
    ] as const) {
      const wide = joinWrappedRows(recoveryActionFailedRowBlock(`${label}-wide`, event, 1200));
      expectRenderedProtectedCommand(wide, ref, commandText);

      const dotOffset = wide.indexOf(' · Europe');
      expect(dotOffset).toBeGreaterThan(0);
      expect(dotOffset).toBeLessThan(wide.indexOf('Open '));
      for (const width of [dotOffset + cardLeading, dotOffset + 2 + cardLeading, 80]) {
        const lines = wrappedLines(recoveryActionFailedRowBlock(`${label}-${width}`, event, width));
        expect(lines.length).toBeGreaterThan(1);
        const rendered = joinWrappedRows(
          recoveryActionFailedRowBlock(`${label}-${width}`, event, width),
        );
        expectRenderedProtectedCommand(rendered, ref, commandText);
        expect(rendered.slice(0, rendered.indexOf('Open '))).toContain(
          `in ${workspaceDir}: requirements.txt.`,
        );
      }
      const folderBreak = wrappedLines(
        recoveryActionFailedRowBlock(`${label}-folder-break`, event, dotOffset + cardLeading),
      );
      expect(folderBreak[0]?.endsWith('/projects/Reports')).toBe(true);
      expect(folderBreak[1]?.startsWith('· Europe/.splitbrief/')).toBe(true);
    }
    for (const width of [1200, 80]) {
      expect(joinWrappedRows(recoveryActionFailedRowBlock('reopened', reopenedEvent, width))).toBe(
        joinWrappedRows(recoveryActionFailedRowBlock('live', liveBounded, width)),
      );
    }

    const pathProseEvents: EngineEvent[] = [];
    const pathProseBus = createEventBus();
    pathProseBus.subscribe((event) => pathProseEvents.push(event));
    publishRecoveryActionFailed({
      bus: pathProseBus,
      phase: 'implementing',
      issue: ISSUE,
      action: 'skip-current-task',
      message: publication(
        'Check test/member.test.js · passed · Open ',
        command,
        ' in a terminal to decide.',
      ),
    });
    const pathProseEvent = pathProseEvents.find(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    if (!pathProseEvent) throw new Error('Missing path-shaped prose event');
    const pathProseWide = joinWrappedRows(
      recoveryActionFailedRowBlock('path-prose-wide', pathProseEvent, 1200),
    );
    const pathProseDot = pathProseWide.indexOf(' · passed');
    expect(pathProseDot).toBeGreaterThan(0);
    const pathProseLines = wrappedLines(
      recoveryActionFailedRowBlock('path-prose', pathProseEvent, pathProseDot + cardLeading),
    );
    expect(pathProseLines[0]).toBe('Recovery  Skip brief blocked: Check test/member.test.js');
    expect(pathProseLines[1]?.startsWith('passed · Open ')).toBe(true);

    // A fixed project, so the command wraps at the same cells on every OS temp folder.
    const proseRef = {
      projectDir: '/home/reports-team/workspace/projects/Reports · Europe',
      sessionId: 'saved-run',
    };
    const proseCommand = continueRunCommand(proseRef);
    const proseCommandText = String(proseCommand);
    const proseEvents: EngineEvent[] = [];
    const proseBus = createEventBus();
    proseBus.subscribe((event) => proseEvents.push(event));
    publishRecoveryActionFailed({
      bus: proseBus,
      phase: 'implementing',
      issue: ISSUE,
      action: 'skip-current-task',
      message: publication(
        'Protected files blocked · Open ',
        proseCommand,
        ' in a terminal to decide.',
      ),
    });
    const proseEvent = proseEvents.find(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    if (!proseEvent) throw new Error('Missing prose-separator event');
    const proseWide = joinWrappedRows(recoveryActionFailedRowBlock('prose-wide', proseEvent, 1200));
    expect(proseWide).toContain('Protected files blocked · Open ');
    expectRenderedProtectedCommand(proseWide, proseRef, proseCommandText);

    const proseDotOffset = proseWide.indexOf(' · Open ');
    expect(proseDotOffset).toBeGreaterThan(0);
    for (const width of [proseDotOffset + cardLeading, proseDotOffset + 2 + cardLeading]) {
      const lines = wrappedLines(recoveryActionFailedRowBlock(`prose-${width}`, proseEvent, width));
      expect(lines[0]).toBe('Recovery  Skip brief blocked: Protected files blocked');
      expect(lines[1]?.startsWith('Open ')).toBe(true);
      expect(lines).toContain("'/home/reports-team/workspace/projects/Reports ·");
      const rendered = joinWrappedRows(
        recoveryActionFailedRowBlock(`prose-${width}`, proseEvent, width),
      );
      expect(rendered).toBe(
        `Recovery  Skip brief blocked: Protected files blocked Open ${proseCommandText} in a terminal to decide.`,
      );
      expectRenderedProtectedCommand(rendered, proseRef, proseCommandText);
    }
  });

  it('keeps the combining-accent spelling of a Bearer Foundation command while masking prose, live and reopened', async () => {
    rootDir = realpathSync(createTempDir('recovery-row-nfd'));
    const projectDir = join(rootDir, 'Cafe\u0301', 'Bearer Foundation');
    expect(projectDir).toContain('Cafe\u0301');
    expect(projectDir).not.toContain('Caf\u00e9');

    const ref = { projectDir, sessionId: 'saved-run' };
    const sd = sessionDir(projectDir, ref.sessionId);
    mkdirSync(sd, { recursive: true });
    const leaf = 'stage-' + 'd'.repeat(32);
    const stagedRoot = stagedWorkspaceRoot(ref, leaf);
    const workspaceDir = join(stagedRoot, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'requirements.txt'), 'operator change');

    const directory = await workspaceDirectoryIdentity(workspaceDir);
    const rootDirectory = await workspaceDirectoryIdentity(stagedRoot);
    if (directory === null || rootDirectory === null)
      throw new Error('Missing workspace directory identity');
    await writeRetainedWorkspace(ref, {
      ...ref,
      version: 1,
      retained: true,
      owner: { runId: ref.sessionId, buildSeat: 'test' },
      directory,
      location: { kind: 'staged-copy', leaf, rootDirectory },
      snapshot: {
        head: '',
        files: [],
        dirtyFileContents: {},
        baselineFileHashes: {},
        restoreFiles: ['requirements.txt'],
      },
      targetFiles: {},
    });

    const state = {
      ...createInitialState('install dependencies'),
      phase: 'implementing' as const,
      workspace: {
        kind: 'staged-copy' as const,
        path: workspaceDir,
        base: { snapshotId: 'base', head: null },
      },
      tasks: [makeTask({ id: 'T001', status: 'in_progress' })],
      currentTaskIndex: 0,
      pendingRecovery: ISSUE,
    };
    const liveEvents: EngineEvent[] = [];
    const bus = createRecoveryBus(ref);
    bus.subscribe((event) => liveEvents.push(event));
    const result = await applySkipCurrentTaskRecoveryAction(
      { ...ref, state, bus, action: 'skip-current-task' },
      ISSUE,
    );
    expect(result).toMatchObject({ ok: false, code: 'unconfirmed-workspace-writes' });

    const liveEvent = liveEvents.find(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    if (!liveEvent) throw new Error('Missing live NFD recovery_action_failed event');
    const liveBounded = boundEngineEventForConsumer(liveEvent, 'tui');
    if (liveBounded.type !== 'recovery_action_failed') throw new Error('Unexpected bounded event');

    const commandText = String(continueRunCommand(ref));
    const logPath = join(sd, SESSION_LOG_FILE);
    appendFileSync(
      logPath,
      JSON.stringify({
        kind: 'event',
        ts: new Date(1_764_000_000_002).toISOString(),
        type: 'recovery_action_failed',
        phase: 'implementing',
        data: {
          issueId: ISSUE.id,
          reason: ISSUE.reason,
          action: 'skip-current-task',
          message: `${result.ok ? '' : result.message} (${CREDENTIAL})`,
        },
      }) + '\n',
    );

    const { events: replayedEvents } = await readRunEvents(ref);
    const failed = replayedEvents.filter(
      (event): event is EngineEventOf<'recovery_action_failed'> =>
        event.type === 'recovery_action_failed',
    );
    expect(failed).toHaveLength(2);
    const [reopenedEvent, ordinarySaved] = failed;
    if (!reopenedEvent || !ordinarySaved) throw new Error('Missing replayed NFD events');

    const cardLeading = rowLeadingCells('card');
    const wideLive = joinWrappedRows(
      recoveryActionFailedRowBlock('nfd-live-wide', liveBounded, 1200),
    );
    const accentBreakWidth =
      wideLive.indexOf('Open ') +
      'Open '.length +
      commandText.indexOf('Bearer Foundation') +
      'Bearer'.length +
      cardLeading;

    for (const [label, event] of [
      ['live', liveBounded],
      ['reopened', reopenedEvent],
    ] as const) {
      for (const width of [1200, accentBreakWidth, 80]) {
        const rendered = joinWrappedRows(
          recoveryActionFailedRowBlock(`nfd-${label}-${width}`, event, width),
        );
        expectRenderedProtectedCommand(rendered, ref, commandText);
        expect(rendered.slice(0, rendered.indexOf('Open '))).toContain(DEFAULT_REDACTION_MARKER);
      }
    }
    for (const width of [1200, accentBreakWidth, 80]) {
      expect(
        joinWrappedRows(recoveryActionFailedRowBlock('nfd-reopened', reopenedEvent, width)),
      ).toBe(joinWrappedRows(recoveryActionFailedRowBlock('nfd-live', liveBounded, width)));
    }

    const ordinaryRendered = joinWrappedRows(
      recoveryActionFailedRowBlock('nfd-ordinary', ordinarySaved, 1200),
    );
    expect(ordinaryRendered).not.toContain(CREDENTIAL);
    expect(ordinaryRendered).toContain(MASKED_CREDENTIAL);
    expect(ordinaryRendered).not.toContain(commandText);
  });
});
