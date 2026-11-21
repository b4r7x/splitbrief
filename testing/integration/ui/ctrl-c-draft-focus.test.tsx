import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { renderThroughFilteredStdin } from '#testing/helpers/filtered-stdin-harness.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { HomeScreen } from '../../../src/app/screens/home.js';
import { WorkflowScreen } from '../../../src/app/screens/workflow.js';
import { useAppKeys } from '../../../src/app/keys.js';
import { WorkflowFooter } from '../../../src/features/workflow/components/chrome.js';
import { Composer } from '../../../src/components/composer/view.js';
import { taskId } from '../../../src/core/schemas/task.js';
import { readSessionDraft, writeSessionDraft } from '../../../src/core/sessions/draft.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import {
  cancelSessionPreparation,
  continueRunInPlace,
} from '../../../src/stores/navigation/session-select.js';
import { configStore } from '../../../src/stores/project/config.js';
import { sessionsStore } from '../../../src/stores/project/sessions.js';
import { closeApprovalPrompt, openApprovalPrompt } from '../../../src/stores/prompts/approval.js';
import { composerDraftStore } from '../../../src/stores/ui/composer-draft.js';
import { composerLiveStore } from '../../../src/stores/ui/composer-live.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { overlayStore } from '../../../src/stores/ui/overlay.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import type { PreparationOutcome } from '../../../src/engine/runners/prepare-execution/prepared.js';

const viewport = { cols: 120, rows: 52 };
const hint = 'Press ctrl+c again to quit';
const words = 'keep my draft';
const draft = createDraftDocument(words);
const approval = {
  tier: 'confirm',
  actionClass: 'package_change',
  actionDescription: 'Write package.json',
  phase: 'implementing',
} as const;
const listProjectFiles = async () => [];

let projectDir: string;
beforeEach(() => {
  resetAllStores();
  projectDir = createTempDir('ctrl-c-draft-focus');
  configStore.__testReset({ config: makeConfig(), projectDir });
  terminalSizeStore.__testReset(viewport);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(1000);
});
afterEach(() => {
  vi.useRealTimers();
  resetAllStores();
  cleanupTempDir(projectDir);
});

function AppKeys({ exit, children }: { exit: () => void; children: ReactNode }) {
  useAppKeys({ exit });
  return children;
}

const composerProps = { commands: [], onRuntimeCommand: () => {}, listProjectFiles };

function mount(screen: ReactElement) {
  const exit = vi.fn();
  const ui = renderThroughFilteredStdin(<AppKeys exit={exit}>{screen}</AppKeys>, viewport);
  onTestFinished(ui.unmount);
  return {
    ...ui,
    exit,
    write: async (key: string) => {
      await ui.settled();
      ui.pressBytes(key);
      await ui.settled();
    },
  };
}

it.each(['help', 'command-palette', 'recent sessions', 'preparation approval'] as const)(
  'Ctrl+C protects the Home draft while %s has the keys',
  async (focus) => {
    routerStore.navigate({ to: 'home' });
    const ui = mount(<HomeScreen {...composerProps} />);
    await ui.settled();
    sessionsStore.__testReset({ sessions: [makeSession()], totalCount: 1 });
    await ui.write(words);
    expect(composerLiveStore.get().text).toBe(words);
    if (focus === 'recent sessions') await ui.write('\x12');
    else if (focus === 'preparation approval') void openApprovalPrompt(approval);
    else overlayStore.open(focus);

    await ui.write('\x03');
    expect(ui.exit).not.toHaveBeenCalled();
    expect(composerLiveStore.get().text).toBe(words);
    expect(feedbackStore.get().message).toBe(hint);

    vi.advanceTimersByTime(2000);
    if (focus === 'recent sessions') await ui.write('\x1b[27u');
    else if (focus === 'preparation approval') closeApprovalPrompt();
    else overlayStore.close();
    await ui.write('\x03');
    expect(ui.exit).not.toHaveBeenCalled();
    expect(composerLiveStore.get().empty).toBe(true);
    expect(feedbackStore.get().message).not.toBe(hint);
  },
);

it.each([
  'help',
  'command-palette',
  'stop-sheet',
  'preparation approval',
  'approval',
  'result',
] as const)('Ctrl+C protects the saved draft at rest while %s has the keys', async (focus) => {
  const ref = { projectDir, sessionId: 'parked-draft' };
  const state = makeWorkflowState({ phase: 'implementing' });
  const record = makeRunRecord({
    ref,
    hydration: { kind: 'loaded', state },
    status:
      focus === 'result'
        ? { kind: 'ready-to-apply', override: false }
        : {
            kind: 'open',
            stop: { kind: 'stopped', on: { kind: 'paused', at: 'mid-step' } },
            resumeAt: { kind: 'brief', taskId: taskId('T001'), attempt: 0 },
          },
  });
  writeSessionDraft(ref, draft);
  routerStore.navigate({ to: 'workflow', run: record, execution: { kind: 'at-rest' } });
  const ui = mount(<WorkflowScreen {...composerProps} />);
  await ui.settled();
  expect(composerLiveStore.get().text).toBe(words);

  if (focus === 'preparation approval') {
    const pending = Promise.withResolvers<PreparationOutcome>();
    const preparing = continueRunInPlace({
      record,
      state,
      deps: {
        applying: () => false,
        loadResumeState: () => ({ kind: 'loaded', state }),
        prepareResume: () => pending.promise,
        hydrateRun: async () => {},
      },
    });
    onTestFinished(async () => {
      cancelSessionPreparation({ restoreOrigin: false });
      pending.resolve({ kind: 'aborted' });
      await preparing;
    });
    void openApprovalPrompt(approval);
  } else if (focus === 'approval') {
    void openApprovalPrompt(approval);
    await ui.write('\t');
  } else if (focus === 'result') {
    await ui.write('\t');
  } else overlayStore.open(focus);

  await ui.write('\x03');
  expect(ui.exit).not.toHaveBeenCalled();
  expect(composerLiveStore.get().text).toBe(words);
  expect(readSessionDraft(ref)).toEqual(draft);
  expect(feedbackStore.get().message).toBe(hint);

  vi.advanceTimersByTime(2000);
  if (focus === 'preparation approval') cancelSessionPreparation();
  else if (focus === 'approval') closeApprovalPrompt();
  else if (focus === 'result') await ui.write('\t');
  else overlayStore.close();
  await ui.write('\x03');
  expect(ui.exit).not.toHaveBeenCalled();
  expect(composerLiveStore.get().empty).toBe(true);
  expect(readSessionDraft(ref)).toBeNull();
  expect(feedbackStore.get().message).not.toBe(hint);
});

it.each(['recovery', 'question'] as const)(
  'Ctrl+C leaves the saved draft while the workflow footer gives the keys to %s',
  async (focus) => {
    const ref = { projectDir, sessionId: 'parked-draft' };
    writeSessionDraft(ref, draft);
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({ ref }),
      execution: { kind: 'at-rest' },
    });
    const ui = mount(
      <WorkflowFooter
        {...composerProps}
        handleInput={() => {}}
        mode="question"
        inputHint=""
        disabled={false}
        menuFocused={focus === 'recovery'}
        questionPanelFocused={focus === 'question'}
      />,
    );
    await ui.settled();
    await ui.write('extra');
    expect(composerLiveStore.get().text).toBe(words);
    await ui.write('\x03');
    expect(ui.exit).not.toHaveBeenCalled();
    expect(readSessionDraft(ref)).toEqual(draft);
    expect(composerLiveStore.get().text).toBe(words);
    expect(feedbackStore.get().message).toBe(hint);
  },
);

it.each(['foreign session', 'review comment'] as const)(
  'Ctrl+C leaves the saved draft on a %s',
  async (owner) => {
    const ref = { projectDir, sessionId: 'parked-draft' };
    writeSessionDraft(ref, draft);
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({
        ref,
        ...(owner === 'foreign session' && {
          status: { kind: 'running' },
          owner: { kind: 'live', pid: process.pid + 1 },
        }),
      }),
      execution: { kind: 'at-rest' },
    });
    const ui = mount(
      <Composer
        {...composerProps}
        currentScreen="workflow"
        mode={owner === 'review comment' ? 'review' : 'normal'}
        hint=""
      />,
    );
    await ui.settled();
    composerDraftStore.request('local words');
    await ui.settled();
    expect(composerLiveStore.get().text).toBe('local words');
    await ui.write('\x03');
    expect(ui.exit).not.toHaveBeenCalled();
    expect(readSessionDraft(ref)).toEqual(draft);
    expect(composerLiveStore.get().text).toBe('local words');
    expect(feedbackStore.get().message).toBe(hint);
  },
);
