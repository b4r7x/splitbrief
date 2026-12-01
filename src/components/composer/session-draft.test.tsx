import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { useAppKeys } from '../../app/keys.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { readSessionDraft, writeSessionDraft } from '../../core/sessions/draft.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import { loadOwnerWorkflowState } from '../../core/state/resume-hydration.js';
import { routerStore } from '../../stores/navigation/router.js';
import { handleSessionSelect, showRunAtRest } from '../../stores/navigation/session-select.js';
import { configStore } from '../../stores/project/config.js';
import { composerDraftStore } from '../../stores/ui/composer-draft.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import {
  draftRefusalStore,
  flushSessionDrafts,
  loadSessionDraft,
} from '../../stores/ui/session-drafts.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { stopStore } from '../../stores/workflow/stop.js';
import { departureStore } from '../../stores/workflow/departure.js';
import {
  activeApply,
  trackActiveApply,
} from '../../engine/orchestrator/session-lifecycle/shutdown.js';
import { createAbortHandlerScope } from '../../features/workflow/run-requests/registry.js';
import type { RunStatus } from '../../core/sessions/run/status.js';
import { sessionDir } from '../../core/paths.js';
import { TestComposer } from '#testing/helpers/composer.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

const mounted = new Set<() => void>();
const QUIT_HINT = 'Press ctrl+c again to quit';

function DraftKeys({ currentScreen }: { currentScreen: 'home' | 'workflow' }) {
  useAppKeys({ exit: () => {} });
  return (
    <TestComposer
      currentScreen={currentScreen}
      mode="normal"
      hint=""
      commands={[]}
      onRuntimeCommand={() => {}}
    />
  );
}

function mountComposer(
  ...args: Parameters<typeof renderFeature>
): ReturnType<typeof renderFeature> {
  const ui = renderFeature(...args);
  const unmount = () => {
    mounted.delete(unmount);
    ui.unmount();
  };
  mounted.add(unmount);
  return { ...ui, unmount };
}

function unmountComposers(): void {
  for (const unmount of mounted) unmount();
}

const document: DraftDocument = {
  version: 1,
  parts: [
    { kind: 'text', text: 'before\npasted one\npasted two\npasted three\n' },
    {
      kind: 'image',
      attachment: {
        id: 'image-1',
        kind: 'image',
        path: '/tmp/example.png',
        mimeType: 'image/png',
        sizeBytes: 123,
      },
    },
    { kind: 'text', text: 'after' },
  ],
};

describe('unsent session composer draft', () => {
  let projectDir: string;
  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('session-draft-');
  });
  afterEach(() => {
    unmountComposers();
    flushSessionDrafts();
    cleanupTempDir(projectDir);
  });

  function open(sessionId: string, status?: RunStatus) {
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({
        ref: { projectDir, sessionId },
        ...(status === undefined ? {} : { status }),
      }),
      execution: { kind: 'at-rest' },
    });
  }

  it.each([
    {
      state: 'a paused run with text',
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
        resumeAt: { kind: 'planner', call: 'plan' },
      },
      input: 'unsent words',
      visible: 'unsent words',
    },
    {
      state: 'a halted run with an image',
      status: {
        kind: 'open',
        stop: { kind: 'waiting-for-you', on: { kind: 'halt', issue: makeRecoveryIssue() } },
        resumeAt: { kind: 'planner', call: 'plan' },
      },
      input: null,
      visible: '[image #1]',
    },
    {
      state: 'a closed run with a folded paste',
      status: { kind: 'closed', as: 'ended' },
      input: 'first line\nsecond line\nthird line\nfourth line',
      visible: '[Pasted #1 +4 lines]',
    },
  ] satisfies { state: string; status: RunStatus; input: string | null; visible: string }[])(
    'Ctrl+C clears and persists an empty draft on $state',
    async ({ status, input, visible }) => {
      const ref = { projectDir, sessionId: 'one' };
      const otherRef = { projectDir, sessionId: 'two' };
      const other = createDraftDocument('another session draft');
      writeSessionDraft(otherRef, other);
      open(ref.sessionId, status);
      const ui = mountComposer(<DraftKeys currentScreen="workflow" />);
      await flushEffects();
      if (input !== null) ui.stdin.write(input);
      else
        composerDraftStore.requestDocument({
          ...document,
          parts: document.parts.filter((part) => part.kind === 'image'),
        });
      await flushEffects();
      expect(ui.lastFrame()).toContain(visible);
      flushSessionDrafts();
      expect(readSessionDraft(ref)).toEqual(composerLiveStore.get().document);

      ui.stdin.write('\x03');
      await flushEffects();
      expect(composerLiveStore.get().empty).toBe(true);
      expect(ui.lastFrame()).not.toContain(visible);
      expect(feedbackStore.get().message).not.toBe(QUIT_HINT);
      expect(readSessionDraft(ref)).toBeNull();

      routerStore.navigate({ to: 'home' });
      ui.unmount();
      open(ref.sessionId, status);
      const reopened = mountComposer(<DraftKeys currentScreen="workflow" />);
      await flushEffects();
      expect(composerLiveStore.get().empty).toBe(true);
      expect(reopened.lastFrame()).not.toContain(visible);
      expect(readSessionDraft(otherRef)).toEqual(other);
    },
  );

  it.each(['an in-flight stop', 'an active Apply'])(
    'Ctrl+C queues quit and keeps the draft on %s',
    async (state) => {
      open('one');
      const original = createDraftDocument('keep these words');
      writeSessionDraft({ projectDir, sessionId: 'one' }, original);
      const apply = Promise.withResolvers<void>();
      const tracked = state === 'an active Apply' ? trackActiveApply(apply.promise) : null;
      if (tracked === null) {
        stopStore.request('stop-now');
        stopStore.markSettling();
      }
      const ui = mountComposer(<DraftKeys currentScreen="workflow" />);
      try {
        await flushEffects();
        expect(composerLiveStore.get().document).toEqual(original);
        ui.stdin.write('\x03');
        await flushEffects();
        expect(departureStore.get()?.kind).toBe('quit');
        expect(composerLiveStore.get().document).toEqual(original);
        expect(feedbackStore.get().message).not.toBe(QUIT_HINT);
      } finally {
        if (tracked !== null) {
          apply.resolve();
          await activeApply();
        } else stopStore.fail('test cleanup');
      }
    },
  );

  it('Ctrl+C stops now and keeps the draft on a live run', async () => {
    const ref = { projectDir, sessionId: 'one' };
    const original = createDraftDocument('words typed during work');
    writeSessionDraft(ref, original);
    const abort = vi.fn();
    const registerAbort = createAbortHandlerScope();
    registerAbort(abort);
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({ ref, status: { kind: 'running' } }),
      execution: {
        kind: 'local',
        prepared: makePreparedExecution({ ...ref, feature: 'live run', config: makeConfig() }),
      },
    });
    const ui = mountComposer(<DraftKeys currentScreen="workflow" />);
    try {
      await flushEffects();
      expect(composerLiveStore.get().document).toEqual(original);
      ui.stdin.write('\x03');
      await flushEffects();
      expect(abort).toHaveBeenCalledTimes(1);
      expect(stopStore.get()).toMatchObject({ intent: 'stop-now', phase: 'requested' });
      expect(composerLiveStore.get().document).toEqual(original);
      expect(readSessionDraft(ref)).toEqual(original);
    } finally {
      registerAbort(null);
    }
  });

  it('Ctrl+C leaves the owner file alone on an observer route', async () => {
    const ref = { projectDir, sessionId: 'one' };
    const original = createDraftDocument('owner words');
    writeSessionDraft(ref, original);
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({
        ref,
        status: { kind: 'running' },
        owner: { kind: 'live', pid: process.pid + 1 },
      }),
      execution: { kind: 'at-rest', observing: true },
    });
    const ui = mountComposer(<DraftKeys currentScreen="workflow" />);
    await flushEffects();
    ui.stdin.write('viewer words');
    await flushEffects();
    expect(ui.lastFrame()).toContain('viewer words');
    ui.stdin.write('\x03');
    await flushEffects();
    expect(feedbackStore.get().message).toBe(QUIT_HINT);
    expect(ui.lastFrame()).toContain('viewer words');
    expect(readSessionDraft(ref)).toEqual(original);
  });

  it('keeps the owner draft untouched when an observer sees another terminal take over', async () => {
    const ref = { projectDir, sessionId: 'one' };
    const original = createDraftDocument('Owner draft');
    const released = makeRunRecord({ ref });
    const held = makeRunRecord({
      ref,
      owner: { kind: 'live', pid: process.pid + 1 },
      status: { kind: 'running' },
    });
    writeSessionDraft(ref, original);
    await showRunAtRest(held, {
      loadResumeState: loadOwnerWorkflowState,
      prepareResume: async () => ({ kind: 'aborted' }),
      hydrateRun: async () => {},
      applying: () => false,
    });
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={() => {}}
      />,
    );
    try {
      await flushEffects();
      routerStore.updateRun({ run: released });
      await flushEffects();
      composerDraftStore.requestDocument(createDraftDocument('Viewer changes'));
      await flushEffects();
      routerStore.updateRun({ run: held });
      await flushEffects();
      flushSessionDrafts();

      expect(readSessionDraft(ref)).toEqual(original);
    } finally {
      ui.unmount();
    }
  });

  it('restores full ordered content after leaving, isolates other sessions, and survives a disk reload without submitting', async () => {
    open('one');
    const onSubmit = vi.fn();
    const composer = (mode: 'normal' | 'question' = 'normal') => (
      <TestComposer
        currentScreen="workflow"
        mode={mode}
        questionEpoch={1}
        hint=""
        commands={[]}
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />
    );
    const ui = mountComposer(composer());
    await flushEffects();
    composerDraftStore.requestDocument(document);
    await flushEffects();
    flushSessionDrafts();
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(document);
    ui.rerender(composer('question'));
    await flushEffects();
    ui.rerender(composer());
    await flushEffects();
    expect(ui.lastFrame()).toContain('[image #1]');
    expect(ui.lastFrame()).toContain('after');
    routerStore.navigate({ to: 'home' });
    ui.unmount();
    await flushEffects();
    open('two');
    const other = mountComposer(composer());
    await flushEffects();
    expect(other.lastFrame()).not.toContain('after');
    other.unmount();
    await flushEffects();
    open('one');
    const restored = mountComposer(composer('question'));
    await flushEffects();
    expect(restored.lastFrame()).toContain('[image #1]');
    expect(restored.lastFrame()).toContain('pasted two');
    expect(onSubmit).not.toHaveBeenCalled();
    flushSessionDrafts();
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(document);
    restored.unmount();
  });

  it('keeps the draft behind a filled-in command when the session is left', async () => {
    open('one');
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    composerDraftStore.requestDocument(document);
    await flushEffects();
    composerDraftStore.requestCommand('/copy ');
    await flushEffects();
    expect(ui.lastFrame()).toContain('/copy');

    routerStore.navigate({ to: 'home' });
    ui.unmount();
    await flushEffects();
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(document);
  });

  it('keeps the text typed after a filled-in command, under the draft, when the session is left', async () => {
    open('one');
    const composer = () => (
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={() => {}}
      />
    );
    const ui = mountComposer(composer());
    await flushEffects();
    composerDraftStore.requestDocument(document);
    await flushEffects();
    composerDraftStore.requestCommand('/steer ');
    await flushEffects();
    ui.stdin.write('stop touching the header');
    await flushEffects();

    routerStore.navigate({ to: 'home' });
    ui.unmount();
    await flushEffects();
    const kept: DraftDocument = {
      version: 1,
      parts: [
        ...document.parts.slice(0, 2),
        { kind: 'text', text: 'after\n/steer stop touching the header' },
      ],
    };
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(kept);

    open('one');
    const restored = mountComposer(composer());
    await flushEffects();
    expect(restored.lastFrame()).toContain('[image #1]');
    expect(restored.lastFrame()).toContain('/steer stop touching the header');
    restored.unmount();
  });

  it('keeps only the draft behind a command edited back to its prefill when the session is left', async () => {
    open('one');
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    composerDraftStore.requestDocument(document);
    await flushEffects();
    composerDraftStore.requestCommand('/steer ');
    await flushEffects();
    ui.stdin.write('x');
    await flushEffects();
    ui.stdin.write('\b');
    await flushEffects();
    expect(ui.lastFrame()).toContain('/steer');
    expect(ui.lastFrame()).not.toContain('/steer x');

    routerStore.navigate({ to: 'home' });
    ui.unmount();
    await flushEffects();
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(document);
  });

  it('keeps typed edits with their session when switching a mounted composer', async () => {
    open('one');
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('first session');
    await flushEffects();
    flushSessionDrafts();
    open('two');
    await flushEffects();
    expect(ui.lastFrame()).not.toContain('first session');
    ui.stdin.write('second session');
    await flushEffects();
    open('one');
    await flushEffects();
    expect(ui.lastFrame()).toContain('first session');
    expect(ui.lastFrame()).not.toContain('second session');
    flushSessionDrafts();
    expect(readSessionDraft({ projectDir, sessionId: 'one' })).toEqual(
      createDraftDocument('first session'),
    );
    expect(readSessionDraft({ projectDir, sessionId: 'two' })).toEqual(
      createDraftDocument('second session'),
    );
    ui.unmount();
  });

  it('clears a submitted draft on disk so it does not replay on reopen', async () => {
    const ref = { projectDir, sessionId: 'one' };
    writeSessionDraft(ref, createDraftDocument('send this'));
    open('one');
    const onSubmit = vi.fn();
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ text: 'send this' }) }),
    );
    expect(readSessionDraft(ref)).toBeNull();
    ui.unmount();
  });

  it('clears a submitted planner answer on disk so it does not replay on reopen', async () => {
    const ref = { projectDir, sessionId: 'one' };
    writeSessionDraft(ref, createDraftDocument('planner answer'));
    open('one');
    const onSubmit = vi.fn();
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="question"
        questionEpoch={1}
        hint="Type your answer…"
        commands={[]}
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ text: 'planner answer' }) }),
    );
    expect(readSessionDraft(ref)).toBeNull();
    ui.unmount();
  });

  it('clears a submitted recovery note on disk so it does not replay on reopen', async () => {
    const ref = { projectDir, sessionId: 'one' };
    writeSessionDraft(ref, createDraftDocument('recovery note'));
    open('one');
    const onSubmit = vi.fn();
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="question"
        questionEpoch={1}
        hint="What should the fix change? (enter sends the review's findings alone)"
        commands={[]}
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ text: 'recovery note' }) }),
    );
    expect(readSessionDraft(ref)).toBeNull();
    ui.unmount();
  });

  it('keeps a whitespace-padded draft verbatim on disk when the submit trims it', async () => {
    const ref = { projectDir, sessionId: 'one' };
    open('one');
    const onSubmit = vi.fn();
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        submitKeepsDraft
        commands={[]}
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('  keep my spacing  ');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    flushSessionDrafts();

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ text: 'keep my spacing' }) }),
    );
    expect(readSessionDraft(ref)).toEqual(createDraftDocument('  keep my spacing  '));
    ui.unmount();
  });

  it('removes the draft of a consumed quit command before its handler exits', async () => {
    const ref = { projectDir, sessionId: 'one' };
    writeSessionDraft(ref, createDraftDocument('/quit'));
    open('one');
    const onRuntimeCommand = vi.fn(() => {
      flushSessionDrafts();
      expect(readSessionDraft(ref)).toBeNull();
    });
    const ui = mountComposer(
      <TestComposer
        currentScreen="workflow"
        mode="normal"
        hint=""
        commands={[]}
        onRuntimeCommand={onRuntimeCommand}
      />,
    );
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onRuntimeCommand).toHaveBeenCalledWith('/quit');
    ui.unmount();
  });

  it('names the whole file of a draft it could not save when another session is picked', async () => {
    const dir = sessionDir(projectDir, 'one');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o555);
    try {
      open('one');
      const ui = mountComposer(
        <TestComposer
          currentScreen="workflow"
          mode="normal"
          hint=""
          commands={[]}
          onRuntimeCommand={() => {}}
        />,
      );
      await flushEffects();
      ui.stdin.write('words with nowhere to go');
      await flushEffects();
      open('two');
      await flushEffects();

      expect(draftRefusalStore.get()?.message).toBe(
        'Draft not saved: permission denied · .splitbrief/sessions/one/draft.json',
      );
      expect(feedbackStore.get()).toEqual({ message: 'Draft not saved', severity: 'error' });
      ui.unmount();
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe('an emptied composer over an old draft that cannot be removed', () => {
  let projectDir: string;
  let dir: string;
  const NOTE =
    'Could not remove the old draft: permission denied · .splitbrief/sessions/one/draft.json · its text comes back when you restart SPLITBRIEF and open that run';
  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('session-draft-unremovable-');
    dir = sessionDir(projectDir, 'one');
    writeSessionDraft({ projectDir, sessionId: 'one' }, createDraftDocument('my unsent draft'));
    chmodSync(dir, 0o555);
  });
  afterEach(() => {
    unmountComposers();
    chmodSync(dir, 0o755);
    flushSessionDrafts();
    cleanupTempDir(projectDir);
  });

  function open(sessionId: string) {
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({ ref: { projectDir, sessionId } }),
      execution: { kind: 'at-rest' },
    });
  }
  const composer = () => (
    <TestComposer
      currentScreen="workflow"
      mode="normal"
      hint=""
      commands={[]}
      onRuntimeCommand={() => {}}
    />
  );

  async function emptyTheComposer() {
    open('one');
    const ui = mountComposer(composer());
    await flushEffects();
    expect(ui.lastFrame()).toContain('my unsent draft');
    composerDraftStore.requestDocument(createDraftDocument(''));
    await flushEffects();
    return ui;
  }

  it('Ctrl+C clears only the current process draft on a run whose file cannot be removed', async () => {
    const ref = { projectDir, sessionId: 'one' };
    open(ref.sessionId);
    const ui = mountComposer(<DraftKeys currentScreen="workflow" />);
    await flushEffects();
    expect(ui.lastFrame()).toContain('my unsent draft');
    ui.stdin.write('\x03');
    await flushEffects();
    expect(ui.lastFrame()).not.toContain('my unsent draft');
    expect(feedbackStore.get().message).toBeNull();
    expect(loadSessionDraft(ref)).toEqual(createDraftDocument(''));
    expect(readSessionDraft(ref)).toEqual(createDraftDocument('my unsent draft'));

    routerStore.navigate({ to: 'home' });
    ui.unmount();
    expect(feedbackStore.get()).toEqual({ message: NOTE, severity: 'error' });
    open(ref.sessionId);
    const reopened = mountComposer(<DraftKeys currentScreen="workflow" />);
    await flushEffects();
    expect(reopened.lastFrame()).not.toContain('my unsent draft');
  });

  it('names the file on home after /home and opens the run empty again', async () => {
    const ui = await emptyTheComposer();
    routerStore.navigate({ to: 'home' });
    ui.unmount();
    await flushEffects();

    expect(feedbackStore.get()).toEqual({ message: NOTE, severity: 'error' });
    expect(draftRefusalStore.get()).toBeNull();

    open('one');
    const reopened = mountComposer(composer());
    await flushEffects();
    expect(reopened.lastFrame()).not.toContain('my unsent draft');
    reopened.unmount();
  });

  it('names the file at the transcript tail when another session is picked', async () => {
    const ui = await emptyTheComposer();
    await handleSessionSelect(makeSession({ id: 'two' }), projectDir, {
      loadResumeState: loadOwnerWorkflowState,
      prepareResume: async () => {
        throw new Error('Resume preparation was not expected');
      },
      hydrateRun: async () => {},
      applying: () => false,
    });
    await flushEffects();

    const route = routerStore.get();
    expect(route.screen === 'workflow' && route.run.ref.sessionId).toBe('two');
    expect(draftRefusalStore.get()?.message).toBe(NOTE);
    expect(feedbackStore.get()).toEqual({
      message: 'Could not remove the old draft',
      severity: 'error',
    });
    ui.unmount();
  });

  it('names the file at the transcript tail when the session changes under the composer', async () => {
    const ui = await emptyTheComposer();
    open('two');
    await flushEffects();

    expect(draftRefusalStore.get()?.message).toBe(NOTE);
    expect(feedbackStore.get()).toEqual({
      message: 'Could not remove the old draft',
      severity: 'error',
    });
    ui.unmount();
  });

  it('names its own run when the note lands on that run again', async () => {
    const ui = await emptyTheComposer();
    open('one');
    await flushEffects();
    ui.unmount();
    await flushEffects();

    expect(draftRefusalStore.get()?.message).toBe(NOTE);
  });
});

describe('unsent home composer draft', () => {
  let projectDir: string;
  beforeEach(() => {
    resetAllStores();
    projectDir = createTempDir('home-draft-');
    configStore.__testReset({ projectDir });
  });
  afterEach(() => {
    unmountComposers();
    cleanupTempDir(projectDir);
  });

  const home = () => (
    <TestComposer
      currentScreen="home"
      mode="normal"
      hint=""
      submitKeepsDraft
      commands={[]}
      onRuntimeCommand={() => {}}
    />
  );

  function mountHome() {
    return mountComposer(home());
  }

  async function leaveForRunAndReturn(ui: ReturnType<typeof renderFeature>) {
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({ ref: { projectDir, sessionId: 'one' } }),
      execution: { kind: 'at-rest' },
    });
    ui.unmount();
    await flushEffects();
    routerStore.navigate({ to: 'home' });
    const back = mountHome();
    await flushEffects();
    return back;
  }

  it('Ctrl+C clears and stays empty on Home after navigation', async () => {
    const ui = mountComposer(<DraftKeys currentScreen="home" />);
    await flushEffects();
    ui.stdin.write('Home draft to clear');
    await flushEffects();
    expect(ui.lastFrame()).toContain('Home draft to clear');
    ui.stdin.write('\x03');
    await flushEffects();
    expect(ui.lastFrame()).not.toContain('Home draft to clear');
    expect(feedbackStore.get().message).not.toBe(QUIT_HINT);

    const back = await leaveForRunAndReturn(ui);
    expect(composerLiveStore.get().empty).toBe(true);
    expect(back.lastFrame()).not.toContain('Home draft to clear');
  });

  it('Ctrl+C discards the whole draft on Home with a prefilled command', async () => {
    const ui = mountComposer(<DraftKeys currentScreen="home" />);
    await flushEffects();
    ui.stdin.write('Home draft behind the command');
    await flushEffects();
    composerDraftStore.requestCommand('/crew ');
    await flushEffects();
    expect(ui.lastFrame()).toContain('/crew');

    ui.stdin.write('\x03');
    await flushEffects();
    expect(composerLiveStore.get().empty).toBe(true);
    expect(feedbackStore.get().message).not.toBe(QUIT_HINT);
    const back = await leaveForRunAndReturn(ui);
    expect(back.lastFrame()).not.toContain('Home draft behind the command');
  });

  it('comes back when home mounts again after a run was opened, for its own project only', async () => {
    const ui = mountHome();
    await flushEffects();
    ui.stdin.write('Home draft keep this');
    await flushEffects();

    const back = await leaveForRunAndReturn(ui);
    expect(back.lastFrame()).toContain('Home draft keep this');
    back.unmount();

    configStore.__testReset({ projectDir: join(projectDir, 'other') });
    const other = mountHome();
    await flushEffects();
    expect(other.lastFrame()).not.toContain('Home draft keep this');
    other.unmount();
  });

  it('keeps the draft behind a command taken from the palette, not the command', async () => {
    const ui = mountHome();
    await flushEffects();
    ui.stdin.write('Home draft keep this');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('Home draft keep this'));
    composerDraftStore.requestCommand('/crew ');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('/crew'));

    const back = await leaveForRunAndReturn(ui);
    expect(back.lastFrame()).toContain('Home draft keep this');
    expect(back.lastFrame()).not.toContain('/crew');
    back.unmount();
  });
});
