import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';
import { useAppKeys } from './keys.js';
import {
  flushEffects,
  renderFeature,
  tick,
  type RenderFeatureResult,
} from '#testing/helpers/ink.js';
import { resetAllStores, setRunHalt } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import {
  parsePreparedConfig,
  type PreparationOutcome,
  type PreparedExecution,
} from '../engine/runners/prepare-execution/prepared.js';
import { createInitialState } from '../core/state/machine.js';
import { routerStore } from '../stores/navigation/router.js';
import { lifecycleStore } from '../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../stores/workflow/run-view.js';
import { stopStore } from '../stores/workflow/stop.js';
import { composerLiveStore } from '../stores/ui/composer-live.js';
import { createDraftDocument } from '../core/composer/document.js';
import type {
  ClipboardImageResult,
  readClipboardImage as readSystemClipboardImage,
} from '../core/attachments/clipboard-image.js';
import { overlayStore } from '../stores/ui/overlay.js';
import { feedbackStore } from '../stores/ui/feedback.js';
import { completionStore } from '../stores/ui/completion.js';
import { controlsStore } from '../stores/ui/controls.js';
import { cancelEscapeAction } from '../lib/terminal/escape-debounce.js';
import * as handlers from '../features/workflow/run-requests/registry.js';
import {
  activeApply,
  trackActiveApply,
} from '../engine/orchestrator/session-lifecycle/shutdown.js';
import { approvalPromptStore, openApprovalPrompt } from '../stores/prompts/approval.js';
import { continueRunInPlace, sessionSelectStore } from '../stores/navigation/session-select.js';
import { preparationStore } from '../stores/navigation/preparation.js';
import { configStore } from '../stores/project/config.js';
import { skillsStore } from '../stores/project/skills.js';
import { SessionPreparation } from './session-preparation.js';
import { TestComposer } from '#testing/helpers/composer.js';
import { composerDraftStore } from '../stores/ui/composer-draft.js';
import { reviewKeysStore } from '../stores/ui/review-keys.js';
import { recoveryNoticeStore } from '../stores/workflow/recovery-notice.js';
import { departureStore } from '../stores/workflow/departure.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { preparedGates, testCliSeats } from '#testing/helpers/runner-gate.js';
import { questionPromptStore } from '../stores/prompts/question.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../lib/terminal/typeahead-grace.js';
import { useRuntimeCommands } from './command-context.js';

// Comfortably past the escape-debounce defer (DEFAULT_DELAY_MS in escape-debounce.ts)
// so the deferred arm flushes without copying that module-private literal here.
const PAST_DEBOUNCE_MS = 100;
// Past the hold of a lone ESC in the input bridge (BARE_ESCAPE_PREFIX_FLUSH_MS in escape.ts): a
// user's ESC reaches the app when that hold ends.
const PAST_ESC_HOLD_MS = 100;

function localExecution(feature: string): { kind: 'local'; prepared: PreparedExecution } {
  const projectDir = '/tmp/splitbrief-app-keys';
  const preparationId = 'app-keys-preparation';
  const sessionId = 'app-keys-session';
  const active = {
    version: 1 as const,
    sessionId,
    generation: '11111111-1111-4111-8111-111111111111',
  };
  const config = parsePreparedConfig(
    makeConfig({
      planner: {
        kind: 'api',
        provider: 'custom-endpoint',
        service: 'custom-endpoint',
        offering: 'payg',
        model: 'test-planner',
        apiBase: 'https://api.example.test/v1',
        apiKey: 'test-key',
        contextLength: 32_768,
      },
    }),
  );

  const gates = preparedGates(config, 'new-workflow', preparationId);
  return {
    kind: 'local',
    prepared: {
      purpose: 'new-workflow',
      config,
      sourceConfig: config,
      preparationId,
      report: {
        generatedAt: '2026-08-04T00:00:00.000Z',
        projectDir,
        status: 'ready',
        counts: { ok: 2, info: 0, warning: 0, blocker: 0 },
        nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
        sections: [
          {
            id: 'runners',
            title: 'Runners',
            checks: [
              { id: 'runner.planner', severity: 'ok', summary: 'Planner ready' },
              {
                id: 'runner.implementer.default',
                severity: 'ok',
                summary: 'Implementer ready',
              },
            ],
          },
        ],
        metadata: {},
      },
      gates,
      cliSeats: testCliSeats(gates),
      session: {
        kind: 'new',
        ref: { projectDir, sessionId },
        ownership: active,
        active,
      },
      runtime: {
        feature,
        allowRepoRunners: false,
        allowHooks: false,
      },
    },
  };
}

function Harness({ exit }: { exit: () => void }) {
  useAppKeys({ exit });
  return (
    <Box>
      <Text>ready</Text>
    </Box>
  );
}

function DraftKeys({
  exit,
  screen = 'home',
  commandsOnly,
  readClipboardImage,
}: {
  exit: () => void;
  screen?: 'home' | 'workflow';
  commandsOnly?: boolean;
  readClipboardImage?: typeof readSystemClipboardImage;
}) {
  useAppKeys({
    exit,
    deps: {
      requestQuit: (finish) => finish(),
      requestStopNow: vi.fn(),
      refreshSkills: async () => {},
    },
  });
  return (
    <TestComposer
      currentScreen={screen}
      commandsOnly={commandsOnly}
      readClipboardImage={readClipboardImage}
      mode="normal"
      hint=""
      commands={[]}
      onRuntimeCommand={() => {}}
      listProjectFiles={listDraftProjectFiles}
    />
  );
}

async function listDraftProjectFiles() {
  return [];
}

function SessionPreparationKeysHarness({ exit }: { exit: () => void }) {
  useAppKeys({ exit });
  return <SessionPreparation />;
}

function RuntimeComposerKeys({ exit }: { exit: () => void }) {
  useAppKeys({ exit });
  const { commands, handleRuntimeCommand } = useRuntimeCommands({ exit, phase: 'idle' });
  return (
    <TestComposer
      currentScreen="workflow"
      mode="normal"
      hint=""
      commands={commands}
      onRuntimeCommand={(raw) => handleRuntimeCommand(raw, 'workflow')}
      listProjectFiles={listDraftProjectFiles}
    />
  );
}

async function writeCtrlC(ui: { stdin: { write: (d: string) => void } }) {
  await flushEffects();
  ui.stdin.write('\x03');
}

// Each ESC of `chunk` is one key. The app takes the keys before the last one at once, and the last
// one when the bridge ends its hold.
async function writeEsc(ui: RenderFeatureResult, chunk = '\x1b') {
  await flushEffects();
  const given = ui.turns();
  ui.stdin.write(chunk);
  await tick();
  vi.advanceTimersByTime(PAST_ESC_HOLD_MS);
  await flushEffects();
  expect(ui.turns()).toBe(given + chunk.length);
}

async function writeKey(ui: { stdin: { write: (d: string) => void } }, chars: string) {
  await flushEffects();
  ui.stdin.write(chars);
}

const STOP_LADDER_SETUP = () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(1000);
  resetAllStores();
  handlers.clearAllHandlers();
  routerStore.navigate({
    to: 'workflow',
    run: makeRunRecord(),
    execution: localExecution('test'),
  });
  runViewStore.__testReset({ phase: 'implementing' });
  lifecycleStore.__testReset({ status: 'running' });
};

const STOP_LADDER_TEARDOWN = () => {
  cancelEscapeAction();
  completionStore.reset();
  handlers.clearAllHandlers();
  stopStore.__testReset();
  lifecycleStore.__testReset();
  vi.useRealTimers();
};

describe('useAppKeys: Ctrl+C', () => {
  beforeEach(STOP_LADDER_SETUP);
  afterEach(STOP_LADDER_TEARDOWN);

  const quitHint = 'Press ctrl+c again to quit';

  function mountKeys(element: ReactElement) {
    const ui = renderFeature(element);
    onTestFinished(ui.unmount);
    return {
      ...ui,
      write: async (keys: string) => {
        await flushEffects();
        ui.stdin.write(keys);
        await flushEffects();
      },
    };
  }

  function openDraft(screen: 'home' | 'workflow') {
    if (screen === 'home') routerStore.navigate({ to: 'home' });
    else
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
  }

  async function homeWithDraft() {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = renderFeature(<DraftKeys exit={exit} />);
    onTestFinished(ui.unmount);
    await writeKey(ui, 'unsent text');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('unsent text');
    return { ui, exit };
  }

  it('Ctrl+C clears, arms, then quits on a Home draft', async () => {
    const { ui, exit } = await homeWithDraft();
    await writeCtrlC(ui);
    await flushEffects();
    expect(composerLiveStore.get().empty).toBe(true);
    expect(feedbackStore.get().message).toBeNull();
    await writeCtrlC(ui);
    expect(feedbackStore.get().message).toBe(quitHint);
    expect(exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1900);
    await writeCtrlC(ui);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+C clears and arms on two coalesced presses over a Home draft', async () => {
    openDraft('home');
    const exit = vi.fn();
    const ui = mountKeys(<DraftKeys exit={exit} />);
    await ui.write('unsent text');
    await ui.write('\x03\x03');
    await flushEffects();
    expect(composerLiveStore.get().empty).toBe(true);
    expect(feedbackStore.get().message).toBe(quitHint);
    expect(exit).not.toHaveBeenCalled();
    await ui.write('\x03');
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+C clears, arms, then quits on three coalesced presses over a Home draft', async () => {
    openDraft('home');
    const exit = vi.fn();
    const ui = mountKeys(<DraftKeys exit={exit} />);
    await ui.write('unsent text');
    let emptyAtExit: boolean | undefined;
    exit.mockImplementation(() => {
      emptyAtExit = composerLiveStore.get().empty;
    });
    await ui.write('\x03\x03\x03');
    expect(exit).toHaveBeenCalledTimes(1);
    expect(emptyAtExit).toBe(true);
  });

  it.each(['intervening input', 'timeout'])(
    'Ctrl+C re-arms on a cleared draft after %s',
    async (cancel) => {
      openDraft('home');
      const exit = vi.fn();
      const ui = mountKeys(<DraftKeys exit={exit} />);
      await ui.write('unsent text');
      await ui.write('\x03\x03');
      expect(exit).not.toHaveBeenCalled();
      expect(feedbackStore.get().message).toBe(quitHint);
      if (cancel === 'timeout') vi.advanceTimersByTime(2001);
      else await ui.write('\x1b[D');
      expect(feedbackStore.get().message).toBeNull();
      await ui.write('\x03');
      expect(feedbackStore.get().message).toBe(quitHint);
      expect(exit).not.toHaveBeenCalled();
      await ui.write('\x03');
      expect(exit).toHaveBeenCalledTimes(1);
    },
  );

  it('Ctrl+C arms then quits on the Setup prompt', async () => {
    routerStore.navigate({ to: 'home' });
    routerStore.navigate({ to: 'setup' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    onTestFinished(ui.unmount);
    await writeCtrlC(ui);
    expect(feedbackStore.get().message).toBe(quitHint);
    expect(exit).not.toHaveBeenCalled();
    await writeCtrlC(ui);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+C inside an incomplete bracketed paste leaves the Home draft alone', async () => {
    openDraft('home');
    const exit = vi.fn();
    const ui = mountKeys(<DraftKeys exit={exit} />);
    await ui.write('unsent text');
    await ui.write('\x1b[200~\x03\x03');
    expect(ui.filtered.isPasteActive()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).toBeNull();
    expect(composerLiveStore.get().text).toBe('unsent text');
  });

  it('Ctrl+C shows the copy receipt and keeps the draft on a terminal selection', async () => {
    openDraft('home');
    const exit = vi.fn();
    const ui = mountKeys(<DraftKeys exit={exit} />);
    await ui.write('unsent text');
    ui.filtered.stdin.emit('selection-copy', Promise.resolve('native'));
    await flushEffects();
    expect(feedbackStore.get().message).toBe('Copied (native)');
    expect(composerLiveStore.get().text).toBe('unsent text');
    expect(exit).not.toHaveBeenCalled();
  });

  it('ctrl+c performs stop now without arming', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeCtrlC(ui);
    await tick();

    expect(abort).toHaveBeenCalledTimes(1);
    expect(stopStore.get()).toMatchObject({ intent: 'stop-now', phase: 'requested' });
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('queues the quit on the first press while this process applies the run, with no hint', async () => {
    routerStore.navigate({
      to: 'workflow',
      run: makeRunRecord({ status: { kind: 'running' } }),
      execution: { kind: 'at-rest' },
    });
    const apply = Promise.withResolvers<void>();
    void trackActiveApply(apply.promise);
    onTestFinished(async () => {
      apply.resolve();
      await activeApply();
    });
    const exit = vi.fn();
    const deps = { requestQuit: vi.fn(), requestStopNow: vi.fn(), refreshSkills: vi.fn() };
    function ApplyHarness() {
      useAppKeys({ exit, deps });
      return <Text>ready</Text>;
    }
    const ui = renderFeature(<ApplyHarness />);
    await tick();

    await writeCtrlC(ui);
    await tick();

    expect(deps.requestQuit).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    expect(deps.requestStopNow).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).not.toBe('Press ctrl+c again to quit');
    ui.unmount();
  });

  it('a second ctrl+c waits for one stop to finish and exits once', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeCtrlC(ui);
    await tick();
    await writeCtrlC(ui);
    await tick();

    expect(abort).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    stopStore.markSettling();
    expect(exit).not.toHaveBeenCalled();
    stopStore.park('mid-brief', null, null);
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    await writeCtrlC(ui);
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it.each([
    'home',
    'idle',
    'parked',
    'parked with the session options',
    'parked without the session options',
  ] as const)('requires two Ctrl+C presses within two seconds when %s', async (state) => {
    if (state === 'home') routerStore.navigate({ to: 'home' });
    if (state === 'idle' || state.startsWith('parked '))
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
    if (state === 'parked') stopStore.park('mid-brief', null, null);
    if (state.startsWith('parked ')) {
      stopStore.request('stop-now');
      stopStore.park('mid-brief', null, null);
    }
    if (state === 'parked with the session options') overlayStore.open('stop-sheet');
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeCtrlC(ui);
    await tick();
    expect(exit).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).toBe('Press ctrl+c again to quit');
    vi.advanceTimersByTime(1900);
    await writeCtrlC(ui);
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(stopStore.get().intent).not.toBe('end-run');
    ui.unmount();
  });

  it.each(['parked with the session options', 'parked without the session options'] as const)(
    're-arms quit after a Ctrl+C press outside the two-second window when %s',
    async (state) => {
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
      stopStore.request('stop-now');
      stopStore.park('mid-brief', null, null);
      if (state === 'parked with the session options') overlayStore.open('stop-sheet');
      const exit = vi.fn();
      const ui = renderFeature(<Harness exit={exit} />);
      await tick();
      await writeCtrlC(ui);
      await tick();
      expect(exit).not.toHaveBeenCalled();

      vi.advanceTimersByTime(2001);
      await writeCtrlC(ui);
      await tick();
      expect(exit).not.toHaveBeenCalled();
      expect(feedbackStore.get().message).toBe('Press ctrl+c again to quit');

      vi.advanceTimersByTime(1900);
      await writeCtrlC(ui);
      await tick();
      expect(exit).toHaveBeenCalledTimes(1);
      expect(stopStore.get().intent).not.toBe('end-run');
      ui.unmount();
    },
  );

  it.each([
    'home',
    'at rest',
    'parked with the session options',
    'parked without the session options',
  ] as const)('quits on two Ctrl+C presses read in one chunk when %s', async (state) => {
    if (state === 'home') routerStore.navigate({ to: 'home' });
    else
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
    if (state.startsWith('parked')) {
      stopStore.request('stop-now');
      stopStore.park('mid-brief', null, null);
    }
    if (state === 'parked with the session options') overlayStore.open('stop-sheet');
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('\x03\x03');
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('stops now on the first of two Ctrl+C presses read in one chunk and quits once it settles', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('\x03\x03');
    await tick();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(stopStore.get().intent).toBe('stop-now');
    expect(exit).not.toHaveBeenCalled();
    stopStore.park('mid-brief', null, null);
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('reads two Kitty-encoded Ctrl+C presses in one chunk as two presses', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('\x1b[99;5u\x1b[99;5u');
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  describe.each(['home', 'workflow'] as const)('Ctrl+C draft input on %s', (screen) => {
    it.each([
      {
        name: 'text before two coalesced presses',
        keys: ['fix\x03\x03'],
        draft: '',
        hint: quitHint,
      },
      {
        name: 'text before two separate presses',
        keys: ['fix', '\x03', '\x03'],
        draft: '',
        hint: quitHint,
      },
      {
        name: 'text between presses over an empty draft',
        keys: ['\x03fix\x03'],
        draft: '',
        hint: null,
      },
      {
        name: 'text after presses over a draft',
        keys: ['\x03\x03fix'],
        initial: 'old text',
        draft: 'fix',
        hint: null,
      },
      {
        name: 'text between presses over a draft',
        keys: ['\x03fix\x03'],
        initial: 'old text',
        draft: '',
        hint: null,
      },
      {
        name: 'text before two encoded presses',
        keys: ['fix\x1b[99;5u\x1b[99;5u'],
        draft: '',
        hint: quitHint,
      },
    ])('processes $name in order', async ({ keys, initial, draft, hint }) => {
      openDraft(screen);
      const exit = vi.fn();
      const ui = mountKeys(<DraftKeys exit={exit} screen={screen} />);
      if (initial) await ui.write(initial);
      for (const read of keys) await ui.write(read);
      expect(exit).not.toHaveBeenCalled();
      expect(composerLiveStore.get().text).toBe(draft);
      expect(feedbackStore.get().message).toBe(hint);
    });

    it.each([
      { text: '/help', expectedExits: 0 },
      { text: 'prose', expectedExits: 1 },
    ])(
      'counts only accepted commands-only input before Ctrl+C ($text)',
      async ({ text, expectedExits }) => {
        openDraft(screen);
        const exit = vi.fn();
        const ui = mountKeys(<DraftKeys exit={exit} screen={screen} commandsOnly />);
        await ui.write(text + '\x03\x03');
        expect(exit).toHaveBeenCalledTimes(expectedExits);
        expect(composerLiveStore.get().empty).toBe(true);
        expect(feedbackStore.get().message).toBe(expectedExits === 0 ? quitHint : null);
      },
    );

    it.each([
      { kind: 'plain text', text: 'new clipboard text', visible: 'new clipboard text' },
      { kind: 'folded text', text: 'one\ntwo\nthree\nfour', visible: '[Pasted #1 +4 lines]' },
      { kind: 'file drop', text: '', visible: '[image #1]' },
      { kind: 'clipboard image', text: 'clipboard image placeholder', visible: '[image #1]' },
    ])('cancels armed quit on completed $kind paste', async ({ kind, text, visible }) => {
      const projectDir = createTempDir('ctrl-c-paste');
      onTestFinished(() => cleanupTempDir(projectDir));
      const image = join(projectDir, 'shot.png');
      const usesImage = kind === 'file drop' || kind === 'clipboard image';
      if (usesImage) {
        writeFileSync(image, 'image');
        configStore.__testReset({
          projectDir,
          config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
        });
      }
      const clipboard = Promise.withResolvers<ClipboardImageResult>();
      openDraft(screen);
      const exit = vi.fn();
      const ui = mountKeys(
        <DraftKeys exit={exit} screen={screen} readClipboardImage={() => clipboard.promise} />,
      );
      await ui.write('\x03');
      expect(feedbackStore.get().message).toBe(quitHint);
      vi.advanceTimersByTime(1900);
      await ui.write(`\x1b[200~${kind === 'file drop' ? image : text}\x1b[201~`);
      if (kind === 'clipboard image') {
        clipboard.resolve({ ok: true, path: image });
        await flushEffects();
      }
      expect(ui.lastFrame()).toContain(visible);
      await ui.write('\x03');
      expect(exit).not.toHaveBeenCalled();
      expect(composerLiveStore.get().empty).toBe(true);
      expect(feedbackStore.get().message).not.toBe(quitHint);
    });

    it.each([
      { kind: 'bracketed text', keys: '\x1b[200~new words\x1b[201~', visible: 'new words' },
      { kind: 'clipboard image', keys: '\x16', visible: '[image #1]' },
    ])('disarms quit when a pending $kind paste inserts', async ({ keys, visible }) => {
      const projectDir = createTempDir('ctrl-c-pending-paste');
      onTestFinished(() => cleanupTempDir(projectDir));
      const image = join(projectDir, 'shot.png');
      writeFileSync(image, 'image');
      configStore.__testReset({
        projectDir,
        config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
      });
      const clipboard = Promise.withResolvers<ClipboardImageResult>();
      const readClipboardImage = vi.fn(() => clipboard.promise);
      openDraft(screen);
      const exit = vi.fn();
      const ui = mountKeys(
        <DraftKeys exit={exit} screen={screen} readClipboardImage={readClipboardImage} />,
      );

      await ui.write('\x03');
      expect(feedbackStore.get().message).toBe(quitHint);
      await ui.write(keys);
      expect(readClipboardImage).toHaveBeenCalledTimes(1);
      expect(composerLiveStore.get().empty).toBe(true);
      await ui.write('\x03');
      expect(feedbackStore.get().message).toBe(quitHint);

      clipboard.resolve(
        keys === '\x16' ? { ok: true, path: image } : { ok: false, reason: 'no-image' },
      );
      await flushEffects();
      expect(ui.lastFrame()).toContain(visible);
      expect(feedbackStore.get().message).not.toBe(quitHint);
      await ui.write('\x03');
      expect(exit).not.toHaveBeenCalled();
      expect(composerLiveStore.get().empty).toBe(true);
      expect(feedbackStore.get().message).not.toBe(quitHint);
    });

    it('keeps the hint during paste and clears the pasted draft after the window expires', async () => {
      openDraft(screen);
      const exit = vi.fn();
      const ui = mountKeys(<DraftKeys exit={exit} screen={screen} />);
      await ui.write('\x03');
      await ui.write('\x1b[200~kept during paste\x03');
      expect(feedbackStore.get().message).toBe(quitHint);
      expect(composerLiveStore.get().empty).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(feedbackStore.get().message).toBeNull();
      await ui.write('\x1b[201~');
      expect(composerLiveStore.get().text).toBe('kept during paste');
      await ui.write('\x03');
      expect(exit).not.toHaveBeenCalled();
      expect(composerLiveStore.get().empty).toBe(true);
    });
  });

  it('stops now on typed text and two Ctrl+C presses read in one chunk and quits once it settles', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('fix\x03\x03');
    await tick();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    stopStore.park('mid-brief', null, null);
    await tick();
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('stops now on a Ctrl+C read in one chunk before typed text', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('\x03fix');
    await tick();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(stopStore.get()).toMatchObject({ intent: 'stop-now', phase: 'requested' });
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('cancels the quit confirmation with text read between two Ctrl+C presses in one chunk', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = mountKeys(<Harness exit={exit} />);
    await tick();
    await ui.write('\x03fix\x03');
    await tick();
    expect(exit).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).toBe('Press ctrl+c again to quit');
    ui.unmount();
  });

  it('expires the idle quit hint after two seconds', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeCtrlC(ui);
    await tick();
    vi.advanceTimersByTime(2001);
    expect(feedbackStore.get().message).not.toBe('Press ctrl+c again to quit');
    await writeCtrlC(ui);
    await tick();
    expect(exit).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).toBe('Press ctrl+c again to quit');
    ui.unmount();
  });

  it('cancels the idle quit confirmation on other input', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeCtrlC(ui);
    await tick();
    await writeKey(ui, 'x');
    await tick();
    expect(feedbackStore.get().message).not.toBe('Press ctrl+c again to quit');
    await writeCtrlC(ui);
    await tick();
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('preserves the second Ctrl+C confirmation when stopping settles at rest', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeCtrlC(ui);
    await tick();
    stopStore.park('mid-brief', null, null);
    const route = routerStore.get();
    if (route.screen !== 'workflow') throw new Error('expected workflow');
    routerStore.updateRun({ run: route.run, execution: { kind: 'at-rest' } });
    await tick();
    await writeCtrlC(ui);
    await tick();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it.each(['another session', 'resumed work'] as const)(
    'clears an armed confirmation on %s without changing screens',
    async (transition) => {
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
      const exit = vi.fn();
      const ui = renderFeature(<Harness exit={exit} />);
      await tick();
      await writeCtrlC(ui);
      await tick();
      const abort = vi.fn();
      if (transition === 'resumed work') {
        handlers.createAbortHandlerScope()(abort);
        routerStore.navigate({
          to: 'workflow',
          run: makeRunRecord(),
          execution: localExecution('resumed'),
        });
      } else {
        routerStore.navigate({
          to: 'workflow',
          run: makeRunRecord({ ref: { projectDir: '/tmp/other-run', sessionId: 'other-run' } }),
          execution: { kind: 'at-rest' },
        });
      }
      await tick();
      expect(feedbackStore.get().message).not.toBe('Press ctrl+c again to quit');
      await writeCtrlC(ui);
      await tick();
      expect(exit).not.toHaveBeenCalled();
      if (transition === 'resumed work') expect(abort).toHaveBeenCalledTimes(1);
      ui.unmount();
    },
  );

  it('clears the confirmation when navigation opens a run', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeCtrlC(ui);
    await tick();
    routerStore.navigate({ to: 'workflow', run: makeRunRecord(), execution: { kind: 'at-rest' } });
    await tick();
    expect(feedbackStore.get().message).not.toBe('Press ctrl+c again to quit');
    await writeCtrlC(ui);
    await tick();
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });
});

describe('useAppKeys: ESC stop ladder', () => {
  beforeEach(STOP_LADDER_SETUP);
  afterEach(STOP_LADDER_TEARDOWN);

  it('esc opens the menu without touching the run or draft', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    composerLiveStore.setDraft(createDraftDocument('draft'));
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(overlayStore.get().active).toBe('stop-sheet');
    expect(abort).not.toHaveBeenCalled();
    expect(stopStore.get().intent).toBe('none');
    expect(lifecycleStore.get().cancelled).toBe(false);
    expect(composerLiveStore.get().empty).toBe(false);
    ui.unmount();
  });

  it('esc on an empty composer opens the stop sheet', async () => {
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(overlayStore.get().active).toBe('stop-sheet');
    expect(stopStore.get().intent).toBe('none');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('esc on question opens sheet', async () => {
    controlsStore.setInputMode('question');
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(overlayStore.get().active).toBe('stop-sheet');
    expect(lifecycleStore.get().cancelled).toBe(false);
    ui.unmount();
  });

  it('Escape closes the question panel over a draft, then opens the stop sheet', async () => {
    controlsStore.setInputMode('question');
    const ui = renderFeature(<DraftKeys exit={vi.fn()} screen="workflow" />);
    onTestFinished(ui.unmount);
    await writeKey(ui, 'keep this reply');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('keep this reply');

    questionPromptStore.setQuestions([{ id: 'scope', type: 'input', text: 'Which files?' }]);
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS);
    await writeEsc(ui);
    await flushEffects();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await flushEffects();

    expect(questionPromptStore.get().questions).toEqual([]);
    expect(questionPromptStore.get().focus).toBe('composer');
    expect(overlayStore.get().active).toBe('none');
    expect(composerLiveStore.get().text).toBe('keep this reply');

    await writeEsc(ui);
    await flushEffects();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await flushEffects();

    expect(overlayStore.get().active).toBe('stop-sheet');
    expect(composerLiveStore.get().text).toBe('keep this reply');
  });

  it('esc in the plan card comment returns to the card rows, and the next esc opens the sheet', async () => {
    runViewStore.__testReset({ phase: 'reviewing-plan' });
    lifecycleStore.__testReset({ status: 'running' });
    controlsStore.setInputMode('review');
    const exit = vi.fn();
    const ui = renderFeature(
      <>
        <Harness exit={exit} />
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="review"
          hint=""
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      </>,
    );
    await tick();
    composerDraftStore.request('comment drop T003');
    await flushEffects();
    expect(reviewKeysStore.get().commenting).toBe(true);

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await flushEffects();

    expect(overlayStore.get().active).toBe('none');
    expect(composerLiveStore.get().empty).toBe(true);
    expect(reviewKeysStore.get().commenting).toBe(false);

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(overlayStore.get().active).toBe('stop-sheet');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('esc ends an empty Request changes and hands the keys back to the card rows', async () => {
    runViewStore.__testReset({ phase: 'reviewing-plan' });
    lifecycleStore.__testReset({ status: 'running' });
    controlsStore.setInputMode('review');
    const ui = renderFeature(
      <>
        <Harness exit={vi.fn()} />
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="review"
          hint=""
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      </>,
    );
    await tick();
    reviewKeysStore.requestComment();
    await flushEffects();
    expect(reviewKeysStore.get().commenting).toBe(true);

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await flushEffects();

    expect(overlayStore.get().active).toBe('none');
    expect(reviewKeysStore.get()).toEqual({ commenting: false, requested: false });
    ui.unmount();
  });

  it.each([
    ['two presses', ['\x1b', '\x1b']],
    ['one chunk', ['\x1b\x1b']],
  ])(
    'a double esc (%s) in the plan card comment clears the comment and opens the sheet',
    async (_name, chunks) => {
      runViewStore.__testReset({ phase: 'reviewing-plan' });
      lifecycleStore.__testReset({ status: 'running' });
      controlsStore.setInputMode('review');
      const ui = renderFeature(
        <>
          <Harness exit={vi.fn()} />
          <TestComposer
            commands={[]}
            currentScreen="workflow"
            mode="review"
            hint=""
            onSubmit={() => {}}
            onRuntimeCommand={() => {}}
          />
        </>,
      );
      await tick();
      composerDraftStore.request('comment drop T003');
      await flushEffects();

      // Two presses inside the debounce read as the slow sequence: the first cancels the comment,
      // the second opens the sheet. Neither is lost and neither stops the run.
      for (const chunk of chunks) {
        await writeEsc(ui, chunk);
        await tick();
      }
      vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
      await flushEffects();

      expect(composerLiveStore.get().empty).toBe(true);
      expect(overlayStore.get().active).toBe('stop-sheet');
      expect(stopStore.get().intent).toBe('none');
      ui.unmount();
    },
  );

  it('a split escape sequence in the plan card comment keeps the comment', async () => {
    runViewStore.__testReset({ phase: 'reviewing-plan' });
    lifecycleStore.__testReset({ status: 'running' });
    controlsStore.setInputMode('review');
    const ui = renderFeature(
      <>
        <Harness exit={vi.fn()} />
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="review"
          hint=""
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      </>,
    );
    await tick();
    composerDraftStore.request('comment drop T003');
    await flushEffects();

    await writeEsc(ui);
    await tick();
    await writeKey(ui, '[A');
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await flushEffects();

    expect(composerLiveStore.get().text).toContain('comment drop T003');
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it('esc during validating-task opens sheet', async () => {
    runViewStore.__testReset({ phase: 'validating-task' });
    lifecycleStore.__testReset({ status: 'running' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(overlayStore.get().active).toBe('stop-sheet');
    ui.unmount();
  });

  it('esc on a continued run that has not reached its first call opens the stop sheet', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'paused' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(routerStore.get().screen).toBe('workflow');
    expect(overlayStore.get().active).toBe('stop-sheet');
    ui.unmount();
  });

  // A run halted on Apply or on a failed final review has completed its phases, yet the panel
  // waiting on it is part of the run: esc answers it as on a halt in the middle of a build.
  it.each([
    { reason: 'apply-conflict', at: { kind: 'apply' } },
    { reason: 'review-failed', at: { kind: 'review', cycle: 0 } },
  ] as const)(
    'esc on the $reason halt panel of a completed run opens the stop sheet',
    async ({ reason, at }) => {
      runViewStore.__testReset({ phase: 'complete' });
      lifecycleStore.__testReset({ status: 'complete' });
      setRunHalt({
        issue: makeRecoveryIssue({
          reason,
          phase: 'complete',
          taskId: undefined,
          taskTitle: undefined,
          availableActions: ['retry-same-worker', 'end-run'],
          recommendedAction: 'retry-same-worker',
        }),
        at,
      });
      recoveryNoticeStore.open();
      const exit = vi.fn();
      const ui = renderFeature(<Harness exit={exit} />);
      await tick();

      await writeEsc(ui);
      await tick();
      vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

      expect(routerStore.get().screen).toBe('workflow');
      expect(overlayStore.get().active).toBe('stop-sheet');
      ui.unmount();
    },
  );

  it('parked Escape returns home even with an unsent draft', async () => {
    stopStore.park('mid-brief', null, null);
    composerLiveStore.setDraft(createDraftDocument('draft'));
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    expect(routerStore.get().screen).toBe('home');
    expect(composerLiveStore.get().empty).toBe(false);
    expect(stopStore.get().intent).not.toBe('end-run');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('queues home on a third Escape until the original stop settles', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();
    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await tick();
    await writeEsc(ui);
    await tick();
    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(routerStore.get().screen).toBe('workflow');
    stopStore.markSettling();
    expect(routerStore.get().screen).toBe('workflow');
    stopStore.park('mid-brief', null, null);
    await tick();
    expect(routerStore.get().screen).toBe('home');
    expect(stopStore.get().intent).toBe('stop-now');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('a split escape sequence (ESC then an arrow tail) does not open the sheet', async () => {
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    // ESC arrives first (deferred), then the rest of an Up-arrow sequence over a slow link.
    await writeEsc(ui);
    await tick();
    await writeKey(ui, '[A');
    await tick();

    vi.advanceTimersByTime(50);
    expect(overlayStore.get().active).toBe('none');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('esc after the run was cancelled navigates home', async () => {
    lifecycleStore.__testReset({ cancelled: true });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(routerStore.get().screen).toBe('home');
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it('a split escape sequence in the cancelled state does not navigate home', async () => {
    lifecycleStore.__testReset({ cancelled: true });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    // ESC arrives first (deferred), then the rest of an Up-arrow sequence over a slow link.
    await writeEsc(ui);
    await tick();
    await writeKey(ui, '[A');
    await tick();

    // The non-ESC tail cancels the deferred navigate before its deadline.
    vi.advanceTimersByTime(50);
    expect(routerStore.get().screen).toBe('workflow');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('ESC never exits the app on the home screen', async () => {
    routerStore.navigate({ to: 'home' });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    await writeEsc(ui);
    await tick();

    expect(exit).not.toHaveBeenCalled();
    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it('session preparation owns Escape and shortcuts while returning to the run it came from', async () => {
    const record = makeRunRecord({
      ref: { projectDir: '/tmp/session-preparation-keys', sessionId: 'resume-from-run' },
      status: {
        kind: 'open',
        stop: { kind: 'stopped', on: { kind: 'interrupted' } },
        resumeAt: { kind: 'planner', call: 'tasks' },
      },
    });
    routerStore.navigate({ to: 'workflow', run: record, execution: { kind: 'at-rest' } });
    const exactRoute = routerStore.get();
    const resumeState = {
      ...createInitialState('resume from run'),
      phase: 'implementing' as const,
    };
    const pending = Promise.withResolvers<PreparationOutcome>();
    const selection = continueRunInPlace({
      record,
      state: resumeState,
      deps: {
        applying: () => false,
        loadResumeState: () => ({ kind: 'loaded', state: resumeState }),
        prepareResume: () => pending.promise,
        hydrateRun: async () => {},
      },
    });
    const exit = vi.fn();
    const ui = renderFeature(<SessionPreparationKeysHarness exit={exit} />);
    await tick();

    expect(sessionSelectStore.get().preparation.kind).toBe('preparing');
    // The routine check takes no page: the run stays on its screen and this owner paints nothing.
    expect(ui.lastFrame() ?? '').toBe('');

    await writeKey(ui, '\x10');
    await tick();
    expect(overlayStore.get().active).toBe('none');
    expect(routerStore.get()).toBe(exactRoute);

    await writeEsc(ui);
    await tick();
    expect(sessionSelectStore.get().preparation.kind).toBe('idle');
    expect(routerStore.get()).toBe(exactRoute);
    expect(exit).not.toHaveBeenCalled();

    pending.resolve({ kind: 'aborted' });
    await selection;
    ui.unmount();
  });

  it('ESC closes an open overlay instead of opening the stop sheet', async () => {
    overlayStore.open('settings');
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    expect(overlayStore.get().active).toBe('settings');

    await writeEsc(ui);
    await tick();

    expect(overlayStore.get().active).toBe('none');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('ESC does not open the stop sheet while a tiered approval prompt is pending', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'package_change',
      actionDescription: 'package.json',
      phase: 'implementing',
    });
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    // The prompt keeps its own esc-to-deny, so the global ladder stands down entirely.
    expect(overlayStore.get().active).toBe('none');
    expect(abort).not.toHaveBeenCalled();
    expect(lifecycleStore.get().cancelled).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('ESC does not open the stop sheet while a completion menu is open', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const exit = vi.fn();
    completionStore.setOpen(true);
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    // The completion menu owns ESC (it dismisses the menu), so the global ladder is suppressed.
    expect(overlayStore.get().active).toBe('none');
    expect(abort).not.toHaveBeenCalled();
    expect(lifecycleStore.get().cancelled).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });

  it('esc queues home behind an Apply this process runs live, and neither stops nor opens the sheet', async () => {
    const abort = vi.fn();
    handlers.createAbortHandlerScope()(abort);
    const apply = Promise.withResolvers<void>();
    void trackActiveApply(apply.promise);
    onTestFinished(async () => {
      apply.resolve();
      await activeApply();
    });
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick();

    await writeEsc(ui);
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);
    await writeEsc(ui, '\x1b\x1b');
    await tick();
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS);

    expect(departureStore.get()?.kind).toBe('home');
    expect(overlayStore.get().active).toBe('none');
    expect(abort).not.toHaveBeenCalled();
    expect(stopStore.get().intent).toBe('none');
    expect(routerStore.get().screen).toBe('workflow');
    expect(exit).not.toHaveBeenCalled();
    ui.unmount();
  });
});

describe('useAppKeys: keystroke binding', () => {
  beforeEach(() => {
    resetAllStores();
  });

  afterEach(() => {
    stopStore.__testReset();
    approvalPromptStore.__testReset();
  });

  it.each([
    { name: 'Ctrl+,', input: '\x1b[44;5u', overlay: 'settings' },
    { name: 'Ctrl+/ (legacy \\x1f)', input: '\x1f', overlay: 'help' },
    { name: 'Ctrl+/ (kitty CSI-u)', input: '\x1b[47;5u', overlay: 'help' },
  ] as const)('$name opens the $overlay overlay', async ({ input, overlay }) => {
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    expect(overlayStore.get().active).toBe('none');

    await writeKey(ui, input);
    await tick(20);

    expect(overlayStore.get().active).toBe(overlay);
    ui.unmount();
  });

  it.each(['Home', 'Setup', 'live workflow', 'at-rest workflow'] as const)(
    'Ctrl+P opens the palette on %s',
    async (screen) => {
      if (screen === 'Home') routerStore.navigate({ to: 'home' });
      else if (screen === 'Setup') routerStore.navigate({ to: 'setup' });
      else {
        routerStore.navigate({
          to: 'workflow',
          run: makeRunRecord(),
          execution: screen === 'live workflow' ? localExecution('test') : { kind: 'at-rest' },
        });
      }
      const ui = renderFeature(<Harness exit={vi.fn()} />);
      onTestFinished(ui.unmount);

      await writeKey(ui, '\x10');
      await flushEffects();

      expect(overlayStore.get().active).toBe('command-palette');
    },
  );

  it.each([
    { name: 'Home', screen: 'home' },
    { name: 'the workflow composer', screen: 'workflow' },
  ] as const)('Ctrl+K removes only the suffix of the current line on $name', async ({ screen }) => {
    if (screen === 'workflow') {
      routerStore.navigate({
        to: 'workflow',
        run: makeRunRecord(),
        execution: localExecution('test'),
      });
      lifecycleStore.__testReset({ status: 'running' });
    }
    const ui = renderFeature(<DraftKeys exit={vi.fn()} screen={screen} />);
    onTestFinished(ui.unmount);

    await flushEffects();
    for (const bytes of ['keep suffix', '\n', 'next', '\x1b[A', '\x0b']) {
      ui.stdin.write(bytes);
      await flushEffects();
    }

    expect.soft(composerLiveStore.get().text).toBe('keep\nnext');
    expect(overlayStore.get().active).toBe('none');
  });

  it('/palette opens Commands while preparation owns the shortcut', async () => {
    routerStore.navigate({ to: 'workflow', run: makeRunRecord(), execution: { kind: 'at-rest' } });
    const pending = Promise.withResolvers<PreparationOutcome>();
    const { attempt, promise } = preparationStore.submit({
      origin: 'continue',
      stage: 'Checking tools',
      prepare: () => pending.promise,
      onPrepared: vi.fn(),
    });
    onTestFinished(async () => {
      preparationStore.cancel(attempt);
      pending.resolve({ kind: 'aborted' });
      await promise;
    });
    const ui = renderFeature(<RuntimeComposerKeys exit={vi.fn()} />);
    onTestFinished(ui.unmount);
    expect(sessionSelectStore.get().preparation.kind).toBe('preparing');

    await writeKey(ui, '\x10');
    await flushEffects();
    expect(overlayStore.get().active).toBe('none');

    await writeKey(ui, '/palette');
    await writeKey(ui, '\r');
    await vi.waitFor(() => expect(overlayStore.get().active).toBe('command-palette'));
  });

  describe('skills rescan', () => {
    let projectDir = '';
    let fakeHome = '';
    let originalHome: string | undefined;

    beforeEach(() => {
      projectDir = realpathSync(createTempDir('splitbrief-keys-project'));
      fakeHome = realpathSync(createTempDir('splitbrief-keys-home'));
      originalHome = process.env.HOME;
      process.env.HOME = fakeHome;
      const skillDir = join(projectDir, '.claude', 'skills', 'rescan-proof');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: rescan-proof\ndescription: proves the rescan ran\n---\nBody\n',
      );
      configStore.__testReset({ projectDir });
      skillsStore.setAvailable([
        {
          id: 'stale-skill',
          name: 'stale-skill',
          description: 'seeded before the keypress',
          path: '/nowhere/stale-skill/SKILL.md',
          scope: 'project',
        },
      ]);
    });

    afterEach(() => {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      cleanupTempDir(projectDir);
      cleanupTempDir(fakeHome);
    });

    function availableIds(): string[] {
      return skillsStore.get().available.map((skill) => skill.id);
    }

    it('Ctrl+S opens the skills overlay over a freshly scanned list', async () => {
      const ui = renderFeature(<Harness exit={vi.fn()} />);
      await tick(20);

      await writeKey(ui, '\x13');
      await tick(20);

      expect(overlayStore.get().active).toBe('skills');
      await vi.waitFor(() => expect(availableIds()).toEqual(['rescan-proof']));
      ui.unmount();
    });

    it('opening a non-skills overlay leaves the skills list untouched', async () => {
      const ui = renderFeature(<Harness exit={vi.fn()} />);
      await tick(20);

      await writeKey(ui, '\x10');
      // Long enough for a rescan to have landed: the Ctrl+S scan above runs against the same
      // two temp directories and resolves well inside this window.
      await tick(100);

      expect(overlayStore.get().active).toBe('command-palette');
      expect(availableIds()).toEqual(['stale-skill']);
      ui.unmount();
    });
  });

  it('Ctrl+P keeps the current overlay open', async () => {
    const exit = vi.fn();
    overlayStore.open('settings');
    await tick(20);

    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x10');
    await tick(20);

    expect(overlayStore.get().active).toBe('settings');
    ui.unmount();
  });

  it('Ctrl+P leaves a pending approval prompt in focus', async () => {
    const exit = vi.fn();
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'package_change',
      actionDescription: 'package.json',
      phase: 'implementing',
    });
    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x10');
    await tick(20);

    expect(overlayStore.get().active).toBe('none');
    ui.unmount();
  });

  it('Ctrl+Q calls exit()', async () => {
    const exit = vi.fn();
    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x11');
    await tick(20);

    expect(exit).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('Escape when overlay is exclusive does not close the overlay', async () => {
    const exit = vi.fn();
    overlayStore.open('settings');
    overlayStore.setExclusive(true);
    await tick(20);

    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    expect(overlayStore.get().exclusive).toBe(true);

    await writeKey(ui, '\x1b');
    await tick(20);

    expect(overlayStore.get().active).toBe('settings');
    ui.unmount();
  });

  it('Escape closes a stacked passive overlay back to its parent (help over settings -> settings)', async () => {
    const exit = vi.fn();
    // The command palette closes itself before launching the chosen overlay, so opening Help from
    // the palette over Settings leaves Settings beneath Help on the stack.
    overlayStore.open('settings');
    overlayStore.open('command-palette');
    overlayStore.close();
    overlayStore.open('help');
    await tick(20);
    expect(overlayStore.get().active).toBe('help');
    expect(overlayStore.get().stack.length).toBe(1);

    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x1b');
    await tick(20);

    expect(overlayStore.get().active).toBe('settings');
    ui.unmount();
  });

  it('Escape leaves a stacked self-closing overlay to its own handler (no global double-pop)', async () => {
    const exit = vi.fn();
    // A runner picker carries its own Escape handler. The global close must stand down while it sits
    // on a non-empty stack, or one Escape would fire both handlers and skip past Settings.
    overlayStore.open('settings');
    overlayStore.open('planner-picker');
    await tick(20);
    expect(overlayStore.get().active).toBe('planner-picker');
    expect(overlayStore.get().stack.length).toBe(1);

    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x1b');
    await tick(20);

    expect(overlayStore.get().active).toBe('planner-picker');
    ui.unmount();
  });

  it('Escape leaves an unstacked runner picker to its own handler (filter-clearing press must not exit)', async () => {
    const exit = vi.fn();
    // The picker clears a non-empty filter query on the first Escape and only closes on the next
    // one. The global close must stand down even without a parent on the stack, or the
    // query-clearing press would also close the overlay.
    overlayStore.open('planner-picker');
    await tick(20);
    expect(overlayStore.get().stack.length).toBe(0);

    const ui = renderFeature(<Harness exit={exit} />);
    await tick(20);

    await writeKey(ui, '\x1b');
    await tick(20);

    expect(overlayStore.get().active).toBe('planner-picker');
    ui.unmount();
  });
});
