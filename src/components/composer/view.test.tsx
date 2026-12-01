import * as fs from 'node:fs';
import { mkdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Box } from 'ink';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { makeConfig } from '#testing/helpers/factories/config.js';

import { flushEffects, renderFeature, type RenderFeatureResult } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { renderDockedComposer, TestComposer } from '#testing/helpers/composer.js';
import { cleanupTempDir, createTempDir, normalizeMacTmpPath } from '#testing/helpers/temp-dir.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import type { InputMode } from '../../core/navigation/types.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { filePathUrl } from '../../utils/path/links.js';
import { glyph } from '../../lib/glyphs.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { createDraftDocument } from '../../core/composer/document.js';
import { composerDraftStore } from '../../stores/ui/composer-draft.js';
import { getInputHistoryDocuments, inputHistoryStore } from '../../stores/ui/input-history.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { terminalOutputStore } from '../../stores/ui/terminal-output.js';
import { attachmentsStore } from '../../stores/workflow/attachments.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { stopStore } from '../../stores/workflow/stop.js';

import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { completionStore } from '../../stores/ui/completion.js';
import { MAX_ATTACHMENT_BYTES } from '../../core/schemas/attachment.js';
import type { DraftSubmission } from '../../core/composer/submission.js';
import { COMMANDS_ONLY_NOTICE } from './key-gate.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
}));

const mounted: Array<() => void> = [];

/** Unmounts each composer this file mounted, also after a failed assert, so none reaches the next test. */
function unmountMounted(): void {
  for (const unmount of mounted.splice(0)) unmount();
}

afterEach(unmountMounted);

function unmountedAfterTest<A extends unknown[], T extends { unmount: () => void }>(
  render: (...args: A) => T,
): (...args: A) => T {
  return (...args) => {
    const ui = render(...args);
    mounted.push(ui.unmount);
    return ui;
  };
}

const mountFeature = unmountedAfterTest(renderFeature);
const mountDockedComposer = unmountedAfterTest(renderDockedComposer);
const mountThroughFilteredStdin = unmountedAfterTest(renderFeature);

describe('Composer send now', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it.each(['running', 'parked'] as const)(
    'sends ctrl+enter to onSendNow while %s',
    async (status) => {
      runViewStore.__testReset({ phase: 'implementing' });
      lifecycleStore.__testReset({ status: status === 'running' ? 'running' : 'paused' });
      if (status === 'parked') stopStore.__testReset({ phase: 'parked' });
      const queued: string[] = [];
      const sent: string[] = [];
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="normal"
          hint=""
          onSubmit={(submission) => queued.push(submission.message.text)}
          onSendNow={(submission) => {
            sent.push(submission.message.text);
            return true;
          }}
          onRuntimeCommand={() => {}}
        />,
      );
      await flushEffects();
      ui.stdin.write('  smaller diffs  ');
      await flushEffects();
      ui.stdin.write('\x1b[13;5u');
      await flushEffects();
      expect(sent).toEqual(['smaller diffs']);
      expect(queued).toEqual([]);
      expect(ui.lastFrame()).not.toContain('smaller diffs');
    },
  );

  it('preserves a rejected send-now draft for retry and records only the accepted submission', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    const queued: string[] = [];
    const sent: string[] = [];
    let accepted = false;
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => queued.push(submission.message.text)}
        onSendNow={(submission) => {
          if (!accepted) return false;
          sent.push(submission.message.text);
          return true;
        }}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('keep every word');
    await flushEffects();
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();

    expect(ui.lastFrame()).toContain('keep every word');
    expect(
      getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'workflow' }),
    ).toEqual([]);
    expect(sent).toEqual([]);
    expect(queued).toEqual([]);

    accepted = true;
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();
    expect(sent).toEqual(['keep every word']);
    expect(queued).toEqual([]);
    expect(ui.lastFrame()).not.toContain('keep every word');
    expect(
      getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'workflow' }),
    ).toHaveLength(1);
  });

  it('keeps plain Enter on onSubmit when onSendNow exists', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    const queued: string[] = [];
    const sent: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => queued.push(submission.message.text)}
        onSendNow={(submission) => {
          sent.push(submission.message.text);
          return true;
        }}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('smaller diffs');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(queued).toEqual(['smaller diffs']);
    expect(sent).toEqual([]);
  });

  it('treats ctrl+enter as Enter without onSendNow', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('new change');
    await flushEffects();
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();
    expect(submissions).toEqual(['new change']);
  });

  it('ignores ctrl+enter on an empty draft while running', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    const submissions: string[] = [];
    const empty: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onSendNow={(submission) => {
          submissions.push(submission.message.text);
          return true;
        }}
        onEmptySubmit={() => empty.push('empty')}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();
    expect(submissions).toEqual([]);
    expect(empty).toEqual([]);
  });

  it.each(['command', 'reference'] as const)(
    'lets open %s suggestions handle ctrl+enter without steering',
    async (suggestions) => {
      runViewStore.__testReset({ phase: 'implementing' });
      lifecycleStore.__testReset({ status: 'running' });
      configStore.__testReset({ config: makeConfig(), projectDir: '/tmp/composer-project' });
      const sent: string[] = [];
      const queued: string[] = [];
      const dispatched: string[] = [];
      const ui = mountDockedComposer({
        commands: [
          {
            kind: 'noarg',
            name: '/usage',
            label: 'Usage',
            description: 'Show usage',
            category: 'navigate',
            validScreens: ['workflow'],
            handler: () => {},
          },
        ],
        listProjectFiles: async () => ['src/parser.ts'],
        currentScreen: 'workflow',
        mode: 'normal',
        hint: '',
        onSubmit: (submission) => queued.push(submission.message.text),
        onSendNow: (submission) => {
          sent.push(submission.message.text);
          return true;
        },
        onRuntimeCommand: (text) => dispatched.push(text),
      });
      await flushEffects();
      ui.stdin.write(suggestions === 'command' ? '/us' : '@src');
      await flushEffects();
      expect(ui.lastFrame()).toContain(suggestions === 'command' ? 'Show usage' : 'src/parser.ts');
      ui.stdin.write('\x1b[13;5u');
      await flushEffects();
      expect(sent).toEqual([]);
      expect(queued).toEqual([]);

      if (suggestions === 'reference') expect(ui.lastFrame()).toContain('@src/parser.ts');
    },
  );

  it('dispatches a runtime command on ctrl+enter when suggestions are closed', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    const sent: string[] = [];
    const queued: string[] = [];
    const dispatched: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => queued.push(submission.message.text)}
        onSendNow={(submission) => {
          sent.push(submission.message.text);
          return true;
        }}
        onRuntimeCommand={(text) => dispatched.push(text)}
      />,
    );
    await flushEffects();
    ui.stdin.write('/usage ');
    await flushEffects();
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();

    expect(sent).toEqual([]);
    expect(queued).toEqual([]);
    expect(ui.lastFrame()).not.toContain('/usage');
    expect(
      getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'workflow' }),
    ).toHaveLength(1);
  });
});

describe('Composer file submission', () => {
  let projectDir: string;
  let externalDir: string;

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 160, rows: 24 });
    projectDir = createTempDir('composer-files-');
    externalDir = createTempDir('composer-outside-');
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
  });

  afterEach(() => {
    unmountMounted();
    vi.restoreAllMocks();
    cleanupTempDir(projectDir);
    cleanupTempDir(externalDir);
  });

  it('publishes pending images and history before the plain Enter callback', async () => {
    const file = join(externalDir, 'shot.png');
    writeFileSync(file, 'image');
    const onSubmit = vi.fn((submission: Extract<DraftSubmission, { ok: true }>) => {
      expect(attachmentsStore.peek()).toEqual(submission.message.images);
      expect(
        getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'home' }),
      ).toHaveLength(1);
    });
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
        listProjectFiles={async () => []}
      />,
    );
    await flushEffects();
    ui.stdin.write(`read @${file}`);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it.each(['text', 'image'] as const)(
    'sends ctrl+enter with an outside %s attachment and preserves a refused draft',
    async (kind) => {
      runViewStore.__testReset({ phase: 'implementing' });
      lifecycleStore.__testReset({ status: 'running' });
      const file = join(externalDir, kind === 'text' ? 'note.md' : 'shot.png');
      writeFileSync(file, kind === 'text' ? 'Keep the existing API.' : 'image');
      const onSubmit = vi.fn();
      let accepted = false;
      const onSendNow = vi.fn(() => accepted);
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="normal"
          hint=""
          onSubmit={onSubmit}
          onSendNow={onSendNow}
          onRuntimeCommand={() => {}}
          listProjectFiles={async () => []}
        />,
      );
      await flushEffects();
      ui.stdin.write(`correct this @${file}`);
      await flushEffects();
      const draft = composerLiveStore.get().document;
      const pending = attachmentsStore.get();
      ui.stdin.write('\x1b[13;5u');
      await flushEffects();
      expect(composerLiveStore.get().document).toEqual(draft);
      expect(attachmentsStore.get()).toBe(pending);
      expect(
        getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'workflow' }),
      ).toEqual([]);
      expect(onSendNow).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.objectContaining({
            attachedInputs: [{ path: realpathSync(file), kind }],
            images: kind === 'image' ? [expect.objectContaining({ path: realpathSync(file) })] : [],
            text: expect.stringContaining(
              kind === 'text' ? 'Keep the existing API.' : 'correct this [image:',
            ),
          }),
        }),
      );
      accepted = true;
      ui.stdin.write('\x1b[13;5u');
      await flushEffects();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onSendNow).toHaveBeenCalledTimes(2);
      expect(composerLiveStore.get().document).toEqual(createDraftDocument(''));
      expect(
        getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'workflow' }),
      ).toHaveLength(1);
    },
  );

  it.each([
    ['not-found', 'file not found. Check the path and try again.'],
    ['not-a-file', 'not a regular file. Name a file, not a directory.'],
    ['too-large', 'file is larger than 10 MiB. Choose a smaller file.'],
    ['unreadable', 'cannot read the file. Check its permissions.'],
    ['not-text', 'not a text file. Choose a UTF-8 text file or a supported image.'],
  ])(
    'shows one exact %s refusal and preserves the whole draft, history, and pending images',
    async (reason, copy) => {
      const file = join(projectDir, 'notes.md');
      if (reason === 'not-a-file') mkdirSync(file);
      else if (reason !== 'not-found') writeFileSync(file, 'Body');
      if (reason === 'too-large') truncateSync(file, MAX_ATTACHMENT_BYTES + 1);
      if (reason === 'not-text') writeFileSync(file, Buffer.from([0x50, 0x4b, 0x00]));
      writeFileSync(join(projectDir, 'shot.png'), 'image');
      const attachment = {
        id: 'draft-image',
        kind: 'image' as const,
        path: realpathSync(join(projectDir, 'shot.png')),
        mimeType: 'image/png',
        sizeBytes: 5,
      };
      const document = {
        version: 1 as const,
        parts: [
          { kind: 'text' as const, text: 'keep @./notes.md ' },
          { kind: 'image' as const, attachment },
          { kind: 'text' as const, text: ' all of this' },
        ],
      };
      attachmentsStore.add({ ...attachment, id: 'pending-image' });
      inputHistoryStore.hydrate(['Earlier']);
      const history = inputHistoryStore.get();
      const pending = attachmentsStore.get();
      const onSubmit = vi.fn();
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="home"
          mode="normal"
          hint=""
          homeHint="home hint"
          onSubmit={onSubmit}
          onRuntimeCommand={() => {}}
          listProjectFiles={async () => []}
        />,
        { cols: 160, rows: 24 },
      );
      await flushEffects();
      composerDraftStore.requestDocument(document);
      await flushEffects();
      if (reason === 'unreadable') {
        vi.spyOn(fs, 'accessSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('Denied'), { code: 'EACCES' });
        });
      }
      ui.stdin.write('\r');
      await flushEffects();

      const feedback = `Cannot send: ${copy} File: notes.md.`;
      expect(feedbackStore.get()).toEqual({ message: feedback, severity: 'warning' });
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '').split(feedback)).toHaveLength(2);
      });
      expect(composerLiveStore.get().document).toEqual(document);
      expect(inputHistoryStore.get()).toBe(history);
      expect(attachmentsStore.get()).toBe(pending);
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it.each([`hello @${'a'.repeat(300)}`, 'see @loop'])(
    'sends the unresolved bare reference in %s as prose',
    async (text) => {
      symlinkSync('loop', join(projectDir, 'loop'));
      const onSubmit = vi.fn();
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="home"
          mode="normal"
          hint=""
          onSubmit={onSubmit}
          onRuntimeCommand={() => {}}
          listProjectFiles={async () => []}
        />,
      );
      await flushEffects();
      composerDraftStore.request(text);
      await flushEffects();
      ui.stdin.write('\r');
      await flushEffects();

      expect(onSubmit).toHaveBeenCalledOnce();
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: true,
          plannerContext: '',
          message: { text, displayText: text, images: [], attachedInputs: [] },
        }),
      );
      expect(feedbackStore.get().severity).toBe('info');
      expect(composerLiveStore.get().empty).toBe(true);
      expect(inputHistoryStore.get().entries).toEqual([createDraftDocument(text)]);
    },
  );

  it('refuses an explicit symlink loop without sending or changing the draft', async () => {
    symlinkSync('loop', join(projectDir, 'loop'));
    const onSubmit = vi.fn();
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
        listProjectFiles={async () => []}
      />,
    );
    await flushEffects();
    composerDraftStore.request('see @./loop');
    await flushEffects();
    const history = inputHistoryStore.get();
    ui.stdin.write('\r');
    await flushEffects();

    expect(feedbackStore.get()).toEqual({
      severity: 'warning',
      message: 'Cannot send: file not found. Check the path and try again. File: loop.',
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(composerLiveStore.get().document).toEqual(createDraftDocument('see @./loop'));
    expect(inputHistoryStore.get()).toBe(history);
  });

  it('forwards one successful payload, records its document, parks its images, and clears the draft', async () => {
    writeFileSync(join(projectDir, 'notes.md'), 'File body\n');
    writeFileSync(join(projectDir, 'shot.png'), 'image');
    const submissions: Array<Extract<DraftSubmission, { ok: true }>> = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission)}
        onRuntimeCommand={() => {}}
        listProjectFiles={async () => []}
      />,
    );
    await flushEffects();
    composerDraftStore.request('look @shot.png @notes.md');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toHaveLength(1);
    const submission = submissions[0];
    if (!submission) throw new Error('Expected a submission.');
    expect(submission.plannerContext).toBe('--- @notes.md ---\nFile body\n');
    expect(submission.message.text).toBe(
      `${submission.message.displayText}\n\n${submission.plannerContext}`,
    );
    expect(submission.message.displayText).not.toContain('File body');
    expect(submission.message.attachedInputs).toEqual([
      { path: realpathSync(join(projectDir, 'shot.png')), kind: 'image' },
      { path: realpathSync(join(projectDir, 'notes.md')), kind: 'text' },
    ]);
    expect(attachmentsStore.peek()).toEqual(submission.message.images);
    expect(
      getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'home' }).at(-1),
    ).toEqual(submission.document);
    expect(composerLiveStore.get().document).toEqual(createDraftDocument(''));
  });

  it.each(['@shot.png', 'read @outside'])(
    'pastes %s unchanged and attaches its image on Enter',
    async (reference) => {
      const path =
        reference === '@shot.png' ? join(projectDir, 'shot.png') : join(externalDir, 'shot.png');
      const text = reference === '@shot.png' ? reference : `read @${path}`;
      writeFileSync(path, 'image');
      const onSubmit = vi.fn();
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="home"
          mode="normal"
          hint=""
          onSubmit={onSubmit}
          onRuntimeCommand={() => {}}
          listProjectFiles={async () => []}
        />,
      );
      await flushEffects();
      ui.stdin.write(text);
      await flushEffects();

      expect(composerLiveStore.get().document).toEqual(createDraftDocument(text));
      expect(onSubmit).not.toHaveBeenCalled();
      expect(attachmentsStore.peek()).toEqual([]);
      ui.stdin.write('\r');
      await flushEffects();

      expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: expect.objectContaining({
            images: [expect.objectContaining({ path: realpathSync(path) })],
            attachedInputs: [{ kind: 'image', path: realpathSync(path) }],
          }),
        }),
      );
      expect(attachmentsStore.peek()).toEqual(onSubmit.mock.calls[0]?.[0].message.images);
      expect(composerLiveStore.get().document).toEqual(createDraftDocument(''));
    },
  );

  it('keeps a pasted outside image reference, history, and pending images when Enter refuses it', async () => {
    const path = join(externalDir, 'missing.png');
    const text = `read @${path}`;
    writeFileSync(join(projectDir, 'pending.png'), 'image');
    attachmentsStore.add({
      id: 'pending-image',
      kind: 'image',
      path: realpathSync(join(projectDir, 'pending.png')),
      mimeType: 'image/png',
      sizeBytes: 5,
    });
    inputHistoryStore.hydrate(['Earlier']);
    const history = inputHistoryStore.get();
    const pending = attachmentsStore.get();
    const onSubmit = vi.fn();
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
        listProjectFiles={async () => []}
      />,
    );
    await flushEffects();
    ui.stdin.write(text);
    await flushEffects();
    expect(composerLiveStore.get().document).toEqual(createDraftDocument(text));
    expect(feedbackStore.get().severity).toBe('info');
    ui.stdin.write('\r');
    await flushEffects();

    expect(feedbackStore.get().message).toBe(
      'Cannot send: file not found. Check the path and try again. File: missing.png.',
    );
    expect(composerLiveStore.get().document).toEqual(createDraftDocument(text));
    expect(inputHistoryStore.get()).toBe(history);
    expect(attachmentsStore.get()).toBe(pending);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'an escaped path', file: 'my shot.png', quoted: false },
    { name: 'a quoted path with a literal backslash', file: 'my\\ shot.png', quoted: true },
  ])('resolves and submits an image drop with $name', async ({ file, quoted }) => {
    const path = join(projectDir, file);
    writeFileSync(path, 'image');
    const onSubmit = vi.fn();
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={onSubmit}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write(quoted ? `"${path}"` : path.replaceAll(' ', '\\ '));
    await flushEffects();
    expect(feedbackStore.get().severity, feedbackStore.get().message ?? ui.lastFrame()).toBe(
      'info',
    );
    await vi.waitFor(() => {
      expect(composerLiveStore.get().document.parts).toEqual([
        { kind: 'image', attachment: expect.objectContaining({ path: realpathSync(path) }) },
      ]);
    });
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: expect.objectContaining({
          images: [expect.objectContaining({ path: realpathSync(path) })],
          attachedInputs: [{ path: realpathSync(path), kind: 'image' }],
        }),
      }),
    );
  });
});

describe('Composer blocking-question isolation', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it('never loads normal composer history into a blocking question', async () => {
    inputHistoryStore.hydrate(['NORMAL_HISTORY_SENTINEL']);
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="question"
        hint="Blocking question"
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();

    ui.stdin.write('\x1b[A');
    await flushEffects();
    ui.stdin.write('\x1b[B');
    await flushEffects();

    expect(ui.lastFrame()).not.toContain('NORMAL_HISTORY_SENTINEL');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual(['']);
  });

  it('keeps an unfinished answer as the unsent draft when the mode flips back to normal', async () => {
    const submissions: string[] = [];
    const composer = (mode: 'normal' | 'question') => (
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode={mode}
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />
    );
    const ui = mountFeature(composer('question'));
    await flushEffects();
    ui.stdin.write('unfinished answer');
    await flushEffects();
    expect(ui.lastFrame()).toContain('unfinished answer');

    ui.rerender(composer('normal'));
    await flushEffects();
    // The flip neither clears the draft nor submits it as an answer: the text stays put, unsent.
    expect(ui.lastFrame()).toContain('unfinished answer');
    expect(submissions).toEqual([]);

    // A bare Enter submits it once, as the normal instruction it now sits in — visibly, not silently.
    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual(['unfinished answer']);
    expect(ui.lastFrame()).not.toContain('unfinished answer');
  });

  const SCROLL: RuntimeCommandDef = {
    kind: 'arg',
    name: '/scroll',
    label: 'scroll',
    description: 'Scroll conversation',
    category: 'view',
    args: { kind: 'closed', options: ['top', 'bottom'] },
    validScreens: ['workflow'],
    handler: () => {},
  };

  it('refuses an empty answer with its notice when the mode names one, and keeps the answer unsent', async () => {
    const onSubmit = vi.fn();
    const ui = mountDockedComposer({
      commands: [],
      currentScreen: 'workflow',
      mode: 'question',
      hint: '',
      emptyAnswerNotice: 'tab to choose an action.',
      onSubmit,
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(feedbackStore.get().message).toBe('tab to choose an action.');
  });

  it('sends an empty answer in question mode when no notice is named', async () => {
    const onSubmit = vi.fn();
    const ui = mountDockedComposer({
      commands: [],
      currentScreen: 'workflow',
      mode: 'question',
      hint: '',
      onSubmit,
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('opens the command list for a slash typed as an answer', async () => {
    const ui = mountDockedComposer({
      commands: [SCROLL],
      currentScreen: 'workflow',
      mode: 'question',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('/scr');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Scroll conversation');
  });

  it('paints no command list while the composer cannot take keys', async () => {
    const composer = (disabled: boolean) => (
      <Box flexDirection="column" height={20} justifyContent="flex-end">
        <TestComposer
          commands={[SCROLL]}
          currentScreen="workflow"
          mode="question"
          hint=""
          disabled={disabled}
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      </Box>
    );
    const ui = mountFeature(composer(false));
    await flushEffects();
    ui.stdin.write('/scr');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Scroll conversation');

    ui.rerender(composer(true));
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('Scroll conversation');
    expect(completionStore.get().open).toBe(false);

    ui.rerender(composer(false));
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Scroll conversation');
    expect(completionStore.get().open).toBe(true);
  });

  it('lets Tab complete the open command list and hands focus away only once it is closed', async () => {
    const onTab = vi.fn();
    const ui = mountDockedComposer({
      commands: [SCROLL],
      currentScreen: 'workflow',
      mode: 'question',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
      onTab,
    });
    await flushEffects();
    ui.stdin.write('/scr');
    await flushEffects();
    ui.stdin.write('\t');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('/scroll');
    expect(onTab).not.toHaveBeenCalled();

    ui.stdin.write('\x1b');
    await flushEffects();
    ui.stdin.write('\t');
    await flushEffects();
    expect(onTab).toHaveBeenCalledTimes(1);
  });

  it('sends an answer that opens with a path as the answer', async () => {
    const submissions: string[] = [];
    const commands: string[] = [];
    const ui = mountDockedComposer({
      commands: [SCROLL],
      currentScreen: 'workflow',
      mode: 'question',
      hint: '',
      onSubmit: (submission) => submissions.push(submission.message.text),
      onRuntimeCommand: (command) => commands.push(command),
    });
    await flushEffects();
    ui.stdin.write('/etc/app/config.yaml');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual(['/etc/app/config.yaml']);
    expect(commands).toEqual([]);
  });
});

describe('Composer input history on each send path', () => {
  const SIDEBAR: RuntimeCommandDef = {
    kind: 'noarg',
    name: '/sidebar',
    label: 'sidebar',
    description: 'Toggle the sidebar',
    category: 'navigate',
    validScreens: ['workflow'],
    handler: () => {},
  };
  const docked = (mode: InputMode) => (
    <Box flexDirection="column" height={20} justifyContent="flex-end">
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode={mode}
        hint=""
        questionEpoch={mode === 'question' ? 1 : undefined}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />
    </Box>
  );

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 100, rows: 24 });
  });

  async function sendThenRecall(mode: InputMode, words: string, key: string) {
    const ui = mountFeature(docked(mode));
    await flushEffects();
    ui.stdin.write(words);
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(words);
    });
    ui.stdin.write(key);
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain(words);
    });

    ui.rerender(docked('normal'));
    await flushEffects();
    ui.stdin.write('\x1b[A');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe(words);
    });
  }

  it.each([
    ['⏎', '\r'],
    ['ctrl+⏎', '\x1b[13;5u'],
  ])('recalls with ↑ an answer sent by %s in mode question', async (_, key) => {
    await sendThenRecall('question', 'use integers only', key);
  });

  it('recalls with ↑ a change request sent from the comment box', async () => {
    await sendThenRecall('review', 'split the CLI change', '\r');
  });

  it('recalls first with ↑ a command run from the open list after a sent line on the run screen', async () => {
    const dispatched: string[] = [];
    const ui = mountDockedComposer({
      commands: [SIDEBAR],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: (line) => dispatched.push(line),
    });
    await flushEffects();
    ui.stdin.write('fix the typo');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('fix the typo');
    });
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().empty).toBe(true);
    });
    ui.stdin.write('/side');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Toggle the sidebar');
    });
    ui.stdin.write('\r');
    await vi.waitFor(() => {
      expect(dispatched).toEqual(['/sidebar']);
      expect(composerLiveStore.get().empty).toBe(true);
    });

    ui.stdin.write('\x1b[A');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/sidebar');
    });
  });
});

describe('Composer submit draft retention', () => {
  const COMMANDS: RuntimeCommandDef[] = [
    {
      kind: 'arg',
      name: '/sample',
      label: 'Sample',
      description: 'Sample command',
      category: 'navigate',
      args: { kind: 'free', hint: '<text>' },
      validScreens: ['home'],
      handler: () => {},
    },
  ];

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it('preserves a burst of separate character events before submitting', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    const text = 'headless composer input λ漢字';
    for (const character of text) ui.stdin.write(character);
    await flushEffects();
    expect(ui.lastFrame()).toContain(text);
    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual([text]);
  });

  it('clears the submitted draft by default', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('cleared feature');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['cleared feature']);
    expect(ui.lastFrame()).not.toContain('cleared feature');
  });

  it('keeps the submitted draft when submitKeepsDraft is set', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        submitKeepsDraft
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('kept feature');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['kept feature']);
    expect(ui.lastFrame()).toContain('kept feature');
  });

  it('still clears a runtime command when submitKeepsDraft is set', async () => {
    const dispatched: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={COMMANDS}
        currentScreen="home"
        mode="normal"
        hint=""
        submitKeepsDraft
        onSubmit={() => {}}
        onRuntimeCommand={(command) => dispatched.push(command)}
      />,
    );
    await flushEffects();
    ui.stdin.write('/sample quick');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(dispatched).toEqual(['/sample quick']);
    expect(ui.lastFrame()).not.toContain('/sample quick');
  });

  it('clears before dispatch, handles Enter once per press, and retains edits during a pending command', async () => {
    const pending = Promise.withResolvers<void>();
    const dispatched = vi.fn(async () => pending.promise);
    const onEmptySubmit = vi.fn();
    const ui = mountFeature(
      <TestComposer
        commands={COMMANDS}
        currentScreen="home"
        mode="normal"
        hint=""
        onRuntimeCommand={dispatched}
        onEmptySubmit={onEmptySubmit}
      />,
    );
    try {
      await flushEffects();
      composerDraftStore.request('/sample first');
      await flushEffects();

      ui.stdin.write('\r');
      await flushEffects();
      expect(composerLiveStore.get().empty).toBe(true);
      expect(dispatched).toHaveBeenCalledExactlyOnceWith('/sample first');
      expect(inputHistoryStore.get().entries).toEqual([createDraftDocument('/sample first')]);

      ui.stdin.write('\r');
      await flushEffects();
      expect(dispatched).toHaveBeenCalledOnce();
      expect(onEmptySubmit).toHaveBeenCalledOnce();

      ui.stdin.write('newer edits');
      await flushEffects();
      pending.resolve();
      await flushEffects();
      expect(composerLiveStore.get().document).toEqual(createDraftDocument('newer edits'));
      expect(ui.lastFrame()).toContain('newer edits');
    } finally {
      pending.resolve();
    }
  });

  it('renders the supplied prompt glyph in place of the default marker', async () => {
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        promptGlyph="⠋"
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();

    expect(ui.lastFrame()).toContain('⠋');
  });
});

describe('Composer submit trimming', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it('trims leading and trailing whitespace from a submitted draft', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('  padded feature  ');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['padded feature']);
    expect(getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'home' })).toEqual([
      createDraftDocument('padded feature'),
    ]);
  });

  it('trims a question answer at the submit boundary', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="question"
        hint="Blocking question"
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('  spaced answer  ');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['spaced answer']);
  });

  it('keeps interior blank lines while trimming the ends', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    composerDraftStore.requestDocument(
      createDraftDocument('  fix the parser\n\nthen the tests\n\n'),
    );
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['fix the parser\n\nthen the tests']);
  });
});

describe('Composer image attach gate', () => {
  const HOME_HINT = 'home hint';
  let projectDir: string;
  let imagePath: string;

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 120, rows: 40 });
    projectDir = createTempDir('composer-attach');
    imagePath = join(projectDir, 'shot.png');
    writeFileSync(imagePath, 'png-bytes');
  });

  afterEach(() => {
    unmountMounted();
    cleanupTempDir(projectDir);
  });

  function renderComposer() {
    return mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
  }

  async function dropImage(ui: ReturnType<typeof renderFeature>) {
    ui.stdin.write(`"${imagePath}"`);
    await flushEffects();
  }

  it('refuses the drop and names the plan seat when the planner cannot see images', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'shell', command: 'my-planner' } }),
    });
    const ui = renderComposer();
    await flushEffects();
    await dropImage(ui);

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('/crew plan');
    expect(feedbackStore.get().severity).toBe('info');
    expect(attachmentsStore.peek()).toEqual([]);
  });

  it('keeps the /crew plan remedy visible when the refusal is ellipsized at 60x18', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: {
          kind: 'api',
          provider: 'custom-endpoint',
          service: 'custom-endpoint',
          offering: 'payg',
          model: 'house-brand-text-only-extended-preview',
          apiBase: 'https://api.example.test/v1',
        },
      }),
    });
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
      { cols: 60, rows: 18 },
    );
    await flushEffects();
    await dropImage(ui);

    const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const remedyRow = rows.find((row) => row.includes('/crew plan'));
    expect(remedyRow).toBeDefined();
    expect(getTerminalCellWidth(remedyRow ?? '')).toBeLessThanOrEqual(60);
    expect(attachmentsStore.peek()).toEqual([]);
  });

  it('puts a pasted text where it was pasted when the clipboard holds no image', async () => {
    configStore.__testReset({ projectDir, config: makeConfig() });
    const submitted: string[] = [];
    const ui = mountThroughFilteredStdin(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submitted.push(submission.message.text)}
        onRuntimeCommand={() => {}}
        readClipboardImage={async () => ({ ok: false, reason: 'no-image' })}
      />,
      { cols: 120, rows: 40 },
    );
    await flushEffects();
    ui.stdin.write('left right');
    await flushEffects();
    for (let index = 0; index < 5; index += 1) {
      ui.stdin.write('\u001b[D');
      await flushEffects();
    }
    ui.stdin.write('\u001b[200~pasted \u001b[201~');
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('pasted'));
    expect(feedbackStore.get().message).toBeNull();

    ui.stdin.write('\r');
    await flushEffects();
    expect(submitted).toEqual(['left pasted right']);
  });

  it('puts the dropped image in the draft as an atom the plan seat can see', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = renderComposer();
    await flushEffects();
    await dropImage(ui);

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('[image #1]');
    // Nothing is pending until the draft is sent: the document is where the image lives.
    expect(attachmentsStore.peek()).toEqual([]);
  });

  it.each<[boolean, string]>([
    [true, 'A command sends no image. Remove the image.'],
    [false, 'A command sends no image. Remove the image.'],
  ])(
    'refuses a command line that holds an image and keeps the line and the image (onSendNow: %s), as a warning',
    async (withSendNow, reason) => {
      configStore.__testReset({
        projectDir,
        config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
      });
      const dispatched: string[] = [];
      const submissions: string[] = [];
      const sends = vi.fn(() => true);
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="home"
          mode="normal"
          hint=""
          homeHint={HOME_HINT}
          onSubmit={(submission) => submissions.push(submission.message.text)}
          {...(withSendNow ? { onSendNow: sends } : {})}
          onRuntimeCommand={(command) => dispatched.push(command)}
        />,
      );
      await flushEffects();
      ui.stdin.write('/steer fix the layout ');
      await flushEffects();
      await dropImage(ui);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/steer fix the layout [image #1]');

      ui.stdin.write('\r');
      await flushEffects();

      expect(feedbackStore.get()).toEqual({ severity: 'warning', message: reason });
      expect(dispatched).toEqual([]);
      expect(submissions).toEqual([]);
      expect(sends).not.toHaveBeenCalled();
      expect(getInputHistoryDocuments(inputHistoryStore.get(), { currentScreen: 'home' })).toEqual(
        [],
      );
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/steer fix the layout [image #1]');
      expect(composerLiveStore.get().document.parts).toEqual([
        { kind: 'text', text: '/steer fix the layout ' },
        {
          kind: 'image',
          attachment: expect.objectContaining({ path: realpathSync(imagePath) }),
        },
      ]);
      expect(attachmentsStore.peek()).toEqual([]);
    },
  );

  it('refuses the same line at ctrl+⏎, as a warning', async () => {
    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const dispatched: string[] = [];
    const submissions = vi.fn();
    const sends = vi.fn(() => true);
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={submissions}
        onSendNow={sends}
        onRuntimeCommand={(command) => dispatched.push(command)}
      />,
    );
    terminalOutputStore.mount(ui.stdout);
    terminalOutputStore.setKeyboardActive(ui.stdout, true);
    onTestFinished(() => terminalOutputStore.unmount(ui.stdout));
    await flushEffects();
    ui.stdin.write('/steer fix the layout ');
    await flushEffects();
    await dropImage(ui);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/steer fix the layout [image #1]');

    ui.stdin.write('\x1b[13;5u');
    await flushEffects();

    expect(feedbackStore.get()).toEqual({
      severity: 'warning',
      message: 'A command sends no image. Remove the command, then press ctrl+enter.',
    });
    expect(sends).not.toHaveBeenCalled();
    expect(submissions).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/steer fix the layout [image #1]');
  });

  it('refuses a command line with an image when argument completion could run it, as a warning', async () => {
    const SKILLS: RuntimeCommandDef = {
      kind: 'arg',
      name: '/skills',
      label: 'Skills',
      description: 'Skills for every seat',
      category: 'navigate',
      args: {
        kind: 'closed',
        options: ['alpha', 'bravo'],
        optionDescriptions: { alpha: 'Reviews alpha conventions', bravo: 'Drafts bravo notes' },
        optional: true,
        multi: true,
        match: 'fuzzy',
      },
      validScreens: ['home'],
      handler: () => {},
    };
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const dispatched: string[] = [];
    const ui = mountDockedComposer({
      commands: [SKILLS],
      currentScreen: 'home',
      mode: 'normal',
      hint: '',
      homeHint: HOME_HINT,
      onSubmit: () => {},
      onRuntimeCommand: (command) => dispatched.push(command),
    });
    await flushEffects();
    ui.stdin.write('/skills alpha ');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Drafts bravo notes');
    });

    await dropImage(ui);
    ui.stdin.write(' ');
    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('/skills alpha [image #1]');
      expect(frame).not.toContain('Drafts bravo notes');
    });

    ui.stdin.write('\r');
    await flushEffects();

    expect(feedbackStore.get()).toEqual({
      severity: 'warning',
      message: 'A command sends no image. Remove the image.',
    });
    expect(dispatched).toEqual([]);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/skills alpha [image #1]');
  });

  it('applies an /image insertion at the caret and preserves submission order', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('A');
    await flushEffects();

    composerDraftStore.requestImage({
      id: 'command-image',
      kind: 'image',
      path: imagePath,
      mimeType: 'image/png',
      sizeBytes: 9,
    });
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('A[image #1]');
    expect(attachmentsStore.peek()).toEqual([]);

    ui.stdin.write('B');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(attachmentsStore.peek().map((attachment) => attachment.id)).toEqual(['command-image']);
    expect(submissions[0]).toMatch(/^A\[image:command-image\]B/);
  });

  it('submits a draft starting with an image before /help instead of running a command', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const submissions: string[] = [];
    const dispatched: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={(command) => dispatched.push(command)}
      />,
    );
    await flushEffects();
    composerDraftStore.requestDocument({
      version: 1,
      parts: [
        {
          kind: 'image',
          attachment: {
            id: 'command-image',
            kind: 'image',
            path: imagePath,
            mimeType: 'image/png',
            sizeBytes: 9,
          },
        },
        { kind: 'text', text: '/help' },
      ],
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['[image:command-image]/help']);
    expect(dispatched).toEqual([]);
    expect(attachmentsStore.peek().map((attachment) => attachment.id)).toEqual(['command-image']);
  });

  it('sends the images of the draft in document order, around their text', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const second = join(projectDir, 'second.png');
    writeFileSync(second, 'png-bytes');
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('A');
    await flushEffects();
    await dropImage(ui);
    ui.stdin.write('B');
    await flushEffects();
    ui.stdin.write(`"${second}"`);
    await flushEffects();
    ui.stdin.write('C');
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('A[image #1]B[image #2]C');

    ui.stdin.write('\r');
    await flushEffects();

    expect(attachmentsStore.peek().map((a) => normalizeMacTmpPath(a.path))).toEqual([
      normalizeMacTmpPath(imagePath),
      normalizeMacTmpPath(second),
    ]);
    const sent = submissions[0] ?? '';
    const [firstRef, secondRef] = attachmentsStore.peek().map((a) => `[image:${a.id}]`);
    expect(sent).toBe(`A${firstRef}B${secondRef}C`);
  });

  it('drops the image where the caret is, not at the end of the draft', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = renderComposer();
    await flushEffects();
    ui.stdin.write('AB');
    await flushEffects();
    ui.stdin.write('\x1b[D');
    await flushEffects();
    await dropImage(ui);
    ui.stdin.write('X');
    await flushEffects();

    // The atom went in at the caret, and the caret came out on its far side — `B` still trails it
    // (the rendered caret cell sits between `X` and `B`).
    const line = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(line).toContain('A[image #1]X');
    expect(line).toMatch(/A\[image #1\]X\s?B/);
  });

  it('does not reuse the drop caret when history recalls the next draft', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    inputHistoryStore.hydrate(['an earlier prompt']);
    const ui = renderComposer();
    await flushEffects();
    ui.stdin.write('AB');
    await flushEffects();
    ui.stdin.write('\x1b[D');
    await flushEffects();
    await dropImage(ui);

    ui.stdin.write('\x1b[A');
    await flushEffects();
    ui.stdin.write('!');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('an earlier prompt!');
    });
  });

  it('removes exactly the image whose atom backspace took, and keeps the other', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const second = join(projectDir, 'second.png');
    writeFileSync(second, 'png-bytes');
    const ui = renderComposer();
    await flushEffects();
    await dropImage(ui);
    ui.stdin.write(`"${second}"`);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('[image #1][image #2]');

    // The caret sits after the second atom: one backspace takes all of it and nothing else.
    ui.stdin.write('\b');
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('[image #1]');
    expect(frame).not.toContain('[image #2]');

    ui.stdin.write('\r');
    await flushEffects();
    expect(attachmentsStore.peek().map((a) => normalizeMacTmpPath(a.path))).toEqual([
      normalizeMacTmpPath(imagePath),
    ]);
  });

  it('recalls the pasted text and its image after the screen has come and gone', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const submissions: string[] = [];
    const home = () => (
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />
    );

    const first = mountFeature(home());
    await flushEffects();
    first.stdin.write('line 1\nline 2\nline 3\nline 4\nline 5');
    await flushEffects();
    await dropImage(first);
    first.stdin.write(' look');
    await flushEffects();
    expect(stripAnsiStyles(first.lastFrame() ?? '')).toContain('[Pasted #1 +5 lines]');
    first.stdin.write('\r');
    await flushEffects();
    first.unmount();

    // The workflow screen takes over and the home composer is unmounted with it.
    const away = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    away.unmount();

    const second = mountFeature(home());
    await flushEffects();
    second.stdin.write('\x1b[A');
    await flushEffects();

    const frame = stripAnsiStyles(second.lastFrame() ?? '');
    expect(frame).toContain('line 5');
    expect(frame).toContain('[image #1]');
    expect(frame).not.toContain('[Pasted #');

    second.stdin.write('\r');
    await flushEffects();
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toBe(submissions[0]);
    expect(submissions[1]).toContain('line 1\nline 2\nline 3\nline 4\nline 5');
    expect(submissions[1]).not.toContain('[Pasted #');
  });

  it('leaves no collapsed-paste marker over the draft history recalls next', async () => {
    const RECALLED = 'rewrite the brief compiler so its header stops parsing its own body';
    inputHistoryStore.hydrate([RECALLED]);
    const ui = renderComposer();
    await flushEffects();
    ui.stdin.write('line 1\nline 2\nline 3\nline 4\nline 5');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('[Pasted #1 +5 lines]');

    // The collapsed paste is one row, so the up arrow reaches the history rather than a line above.
    ui.stdin.write('\x1b[A');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('rewrite the brief compiler');
    expect(frame).not.toContain('[Pasted #');
  });

  it('carries an image dropped into an answer through with that answer', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="question"
        hint="Which panel?"
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('this one');
    await flushEffects();
    await dropImage(ui);
    ui.stdin.write('\r');
    await flushEffects();

    const parked = attachmentsStore.peek();
    expect(parked.map((a) => normalizeMacTmpPath(a.path))).toEqual([
      normalizeMacTmpPath(imagePath),
    ]);
    expect(submissions[0]).toContain(`this one[image:${parked[0]?.id}]`);
  });

  it('leaves an image the /image command parked for the run on a text-only send', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    attachmentsStore.add({
      id: 'from-command',
      kind: 'image',
      path: imagePath,
      mimeType: 'image/png',
      sizeBytes: 1,
    });
    const ui = renderComposer();
    await flushEffects();
    ui.stdin.write('no image in this one');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(attachmentsStore.peek().map((a) => a.id)).toEqual(['from-command']);
  });

  it('keeps the draft and its images when the seat refuses them at submit', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const submissions: string[] = [];
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={HOME_HINT}
        onSubmit={(submission) => submissions.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write('look at this');
    await flushEffects();
    await dropImage(ui);

    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'shell', command: 'my-planner' } }),
    });
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual([]);
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('look at this[image #1]');
    expect(frame).toContain('/crew plan');
  });

  it('refuses the drop when the only image-capable fact belongs to another provider', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({
        planner: {
          kind: 'api',
          provider: 'custom-endpoint',
          service: 'custom-endpoint',
          offering: 'payg',
          model: 'house-brand-1',
          apiBase: 'https://api.example.test/v1',
        },
      }),
    });
    // Detection only ever probes admitted presets, so a fact carrying the same
    // model id under a different provider is never borrowed for this seat.
    detectionStore.setDetection({
      cliTools: [],
      providers: [
        {
          provider: 'ollama',
          available: true,
          isLocal: true,
          models: [{ id: 'house-brand-1', contextLength: 8192, supportsImages: true }],
        },
      ],
    });
    const ui = renderComposer();
    await flushEffects();
    await dropImage(ui);

    expect(attachmentsStore.peek()).toEqual([]);
  });

  it('keeps a hint wider than the 60x18 floor on one row', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    terminalSizeStore.__testReset({ cols: 60, rows: 18 });
    // 12 repeats of a 12-cell segment is 144 cells — well past the 60-cell floor,
    // so an untruncated hint would spill onto further rows.
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint={`/help ${'· /settings '.repeat(12)}`}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
      { cols: 60, rows: 18 },
    );
    await flushEffects();

    const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    expect(rows.filter((row) => row.includes('/settings')).length).toBe(1);
  });
});

describe('Composer attachment affordances', () => {
  const BACKSPACE = '\b';
  const HOME_LEGEND = '/help · /crew · /settings · ctrl+p commands';

  function attachment(id: string) {
    return {
      id,
      kind: 'image' as const,
      path: `/tmp/${id}.png`,
      mimeType: 'image/png',
      sizeBytes: 1,
    };
  }

  function renderComposer(mode: 'normal' | 'review') {
    return mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode={mode}
        hint=""
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
  }

  // Home's own prop shape: a live box whose `hint` is always set, so nothing about the
  // placeholder is observable here — the hint line is what the screen actually paints.
  function renderHomeComposer({ disabled }: { disabled: boolean }) {
    return mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint="Describe your feature…"
        homeHint={HOME_LEGEND}
        disabled={disabled}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
  }

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it('offers the drop hint on the home hint line when the plan seat can see images', async () => {
    configStore.__testReset({
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = renderHomeComposer({ disabled: false });
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(`${HOME_LEGEND} · drop an image`);
  });

  it('keeps the plain hint line when the plan seat cannot see images', async () => {
    configStore.__testReset({
      config: makeConfig({ planner: { kind: 'shell', command: 'my-planner' } }),
    });
    const ui = renderHomeComposer({ disabled: false });
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(HOME_LEGEND);
    expect(frame).not.toContain('drop an image');
  });

  it('drops the affordance whole rather than clipping the legend it rides', async () => {
    configStore.__testReset({
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    terminalSizeStore.__testReset({ cols: 50, rows: 18 });
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint="Describe your feature…"
        homeHint={HOME_LEGEND}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
      { cols: 50, rows: 18 },
    );
    await flushEffects();

    const hintRow = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .find((row) => row.includes('/help'));
    expect(hintRow?.trim()).toBe(HOME_LEGEND);
  });

  it('drops the affordance while the box is disabled and cannot take a drop', async () => {
    configStore.__testReset({
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = renderHomeComposer({ disabled: true });
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('drop an image');
  });

  it('paints no attachment row above the box for images the run already holds', async () => {
    attachmentsStore.add(attachment('first'));
    attachmentsStore.add(attachment('second'));
    const ui = renderComposer('normal');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).not.toContain('first.png');
    expect(frame).not.toContain('📎');
  });

  it('leaves the run images alone when backspace edits a non-empty draft', async () => {
    attachmentsStore.add(attachment('first'));
    attachmentsStore.add(attachment('second'));
    const ui = renderComposer('normal');
    await flushEffects();

    ui.stdin.write('sentinel');
    await flushEffects();
    ui.stdin.write(BACKSPACE);
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('sentine');
    expect(frame).not.toContain('sentinel');
    expect(attachmentsStore.get().pending.map((a) => a.id)).toEqual(['first', 'second']);
  });

  it('takes no image off the run on backspace into an empty draft', async () => {
    attachmentsStore.add(attachment('first'));
    attachmentsStore.add(attachment('second'));
    const ui = renderComposer('normal');
    await flushEffects();

    ui.stdin.write(BACKSPACE);
    await flushEffects();

    expect(attachmentsStore.get().pending.map((a) => a.id)).toEqual(['first', 'second']);
  });
});

describe('Composer home message', () => {
  const SIGN_IN = 'run opencode auth login anthropic before start';
  const SAVE_MESSAGE = `Saved BUILD · OpenCode CLI · Claude Haiku 4.5 · via anthropic to .splitbrief/config.yaml · OpenCode CLI has no credential for anthropic — ${SIGN_IN}`;

  beforeEach(() => {
    resetAllStores();
    forceUnicodeGlyphs();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  // Home is 76 cells wide at 80 columns, and its body column is the composer's own width.
  function renderHome() {
    return mountFeature(
      <Box flexDirection="column" width={76}>
        <TestComposer
          commands={[]}
          currentScreen="home"
          mode="normal"
          hint="Describe your feature…"
          homeHint="/help · /crew"
          width={76}
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      </Box>,
      { cols: 80, rows: 24 },
    );
  }

  it('links a shortened draft path to the original project file', async () => {
    vi.stubEnv('FORCE_HYPERLINK', '1');
    try {
      const path = '.splitbrief/sessions/' + 'long-session-'.repeat(8) + '/draft.json';
      const ui = renderHome();
      feedbackStore.setError(`Draft not saved: permission denied · ${path} · quit again`);
      await flushEffects();
      expect(ui.lastFrame()).toContain(
        `\x1b]8;;${filePathUrl({ path, rootDir: configStore.get().projectDir })}\x07.splitbrief/…/draft.json\x1b]8;;`,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('frames the whole save message, sign-in command included, above the box at 80 columns', async () => {
    const ui = renderHome();
    await flushEffects();
    feedbackStore.setInfo(SAVE_MESSAGE);
    await flushEffects();

    const rows = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .map((row) => row.trim());
    const noticeTop = rows.findIndex((row) => row.startsWith('╭'));
    const noticeBottom = rows.findIndex((row) => row.startsWith('╰'));
    const body = rows.slice(noticeTop + 1, noticeBottom);
    for (const row of body) expect(row.startsWith('│ ') && row.endsWith(' │')).toBe(true);
    expect(body.map((row) => row.slice(2, -2).trim()).join(' ')).toBe(SAVE_MESSAGE);
    // The composer box stands directly under the notice.
    expect(rows[noticeBottom + 1]).toBe(`╭${'─'.repeat(74)}╮`);
    expect(rows[noticeBottom + 2]).toContain('›');
  });

  it('gives the rows back to the hint when the message clears', async () => {
    const ui = renderHome();
    await flushEffects();
    feedbackStore.setInfo(SAVE_MESSAGE);
    await flushEffects();
    feedbackStore.setInfo(null);
    await flushEffects();

    const rows = stripAnsiStyles(ui.lastFrame() ?? '').split('\n');
    const boxTop = rows.findIndex((row) => row.includes('╭'));
    expect(rows.slice(0, boxTop).map((row) => row.trim())).toEqual(['/help · /crew']);
  });
});

describe('Composer draft requests', () => {
  const COPY: RuntimeCommandDef = {
    kind: 'arg',
    name: '/copy',
    label: 'copy',
    description: 'Copy to clipboard',
    category: 'io',
    args: { kind: 'closed', options: ['brief', 'transcript'], optional: true },
    validScreens: ['workflow'],
    handler: () => {},
  };

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it('prefills a requested draft and opens the completion menu for its arguments', async () => {
    const ui = mountDockedComposer({
      commands: [COPY],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();

    composerDraftStore.request('/copy ');
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('/copy ');
    expect(frame).toContain('brief');
    expect(frame).toContain('transcript');
  });

  it('applies a request published before the composer mounts and consumes it', async () => {
    composerDraftStore.request('/copy ');

    const first = mountDockedComposer({
      commands: [COPY],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();

    expect(stripAnsiStyles(first.lastFrame() ?? '')).toContain('/copy ');
    expect(composerDraftStore.get().request).toBeNull();
    first.unmount();

    const second = mountDockedComposer({
      commands: [COPY],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();

    expect(stripAnsiStyles(second.lastFrame() ?? '')).not.toContain('/copy');
  });

  const HELP: RuntimeCommandDef = {
    kind: 'noarg',
    name: '/help',
    label: 'help',
    description: 'Show help',
    category: 'navigate',
    validScreens: ['workflow'],
    handler: () => {},
  };
  const STEER: RuntimeCommandDef = {
    kind: 'arg',
    name: '/steer',
    label: 'steer',
    description: 'Steer the run',
    category: 'workflow',
    args: { kind: 'free', hint: '<correction>' },
    validScreens: ['workflow'],
    handler: () => {},
  };

  it.each([
    ['/steer', 'keep the header'],
    ['/copy', 'brief'],
  ])(
    'brings the held / draft back with the command list closed when the filled-in %s %s runs',
    async (command, arg) => {
      const dispatched: string[] = [];
      const ui = mountDockedComposer({
        commands: [COPY, HELP, STEER],
        currentScreen: 'workflow',
        mode: 'normal',
        hint: '',
        onSubmit: () => {},
        onRuntimeCommand: (line) => dispatched.push(line),
      });
      await flushEffects();
      ui.stdin.write('/he');
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
      });
      composerDraftStore.requestCommand(`${command} `);
      await vi.waitFor(() => {
        expect(composerLiveStore.get().text).toBe(`${command} `);
      });
      await flushEffects();
      ui.stdin.write(arg);
      await vi.waitFor(() => {
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(`${command} ${arg}`);
      });
      await flushEffects();

      ui.stdin.write('\r');
      await vi.waitFor(() => {
        expect(dispatched).toEqual([`${command} ${arg}`]);
        expect(composerLiveStore.get().text).toBe('/he');
      });
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain(`${glyph('prompt')} /he`);
      expect(frame).not.toContain('tab fill');
    },
  );

  it('brings the held / draft back with the command list closed when esc closes the list of the filled-in command', async () => {
    const ui = mountDockedComposer({
      commands: [COPY, HELP],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('/he');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
    composerDraftStore.requestCommand('/copy ');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('transcript');
    });
    await flushEffects();

    ui.stdin.write('\x1b');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/he');
    });
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain(`${glyph('prompt')} /he`);
    expect(frame).not.toContain('tab fill');

    ui.stdin.write('l');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/hel');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
  });

  it('opens the command list over the held / draft that Backspace brings back', async () => {
    const ui = mountDockedComposer({
      commands: [COPY, HELP],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('/he');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
    composerDraftStore.requestCommand('/copy ');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/copy ');
    });
    await flushEffects();

    for (const left of ['/copy', '/cop', '/co', '/c', '/']) {
      ui.stdin.write('\b');
      await vi.waitFor(() => {
        expect(composerLiveStore.get().text).toBe(left);
      });
    }
    ui.stdin.write('\b');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/he');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
  });

  it('keeps the lists closed over the held / draft that an empty draft request brings back, until an edit', async () => {
    const ui = mountDockedComposer({
      commands: [COPY, HELP],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
    });
    await flushEffects();
    ui.stdin.write('/he');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
    composerDraftStore.requestCommand('/copy ');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('transcript');
    });
    await flushEffects();

    composerDraftStore.request('');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(`${glyph('prompt')} /he`);
    });
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('/he');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('tab fill');

    ui.stdin.write('l');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/hel');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
  });

  it('keeps the lists closed over the held / draft that a new question brings back, until an edit', async () => {
    const composer = (questionEpoch: number) => (
      <TestComposer
        commands={[COPY, HELP]}
        currentScreen="workflow"
        mode="question"
        hint="Which file?"
        questionEpoch={questionEpoch}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />
    );
    const ui = mountFeature(
      <Box flexDirection="column" height={20} justifyContent="flex-end">
        {composer(1)}
      </Box>,
    );
    await flushEffects();
    ui.stdin.write('/he');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
    composerDraftStore.requestCommand('/copy ');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('transcript');
    });
    await flushEffects();

    ui.rerender(
      <Box flexDirection="column" height={20} justifyContent="flex-end">
        {composer(2)}
      </Box>,
    );
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(`${glyph('prompt')} /he`);
    });
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('/he');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('tab fill');

    ui.stdin.write('l');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('/hel');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('tab fill');
    });
  });

  it('keeps the @ list closed over a line given back, until an edit', async () => {
    configStore.__testReset({ config: makeConfig(), projectDir: '/tmp/composer-project' });
    const ui = mountDockedComposer({
      commands: [],
      currentScreen: 'workflow',
      mode: 'normal',
      hint: '',
      onSubmit: () => {},
      onRuntimeCommand: () => {},
      listProjectFiles: async () => ['notes.md'],
    });
    await flushEffects();
    ui.stdin.write('@');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('notes.md');
    });
    ui.stdin.write('\b');
    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('notes.md');
    });

    composerDraftStore.requestPrepend(createDraftDocument('see @'));
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('see @');
    });
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('notes.md');

    ui.stdin.write('n');
    await vi.waitFor(() => {
      expect(composerLiveStore.get().text).toBe('see @n');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('notes.md');
    });
  });
});

describe('Composer workflow width', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it.each([119, 120, 121])(
    'keeps the workflow input at full width through review transition at %i columns',
    async (cols) => {
      terminalSizeStore.__testReset({ cols, rows: 24 });
      const composer = (mode: 'normal' | 'review') => (
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode={mode}
          hint=""
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />
      );
      const ui = mountFeature(composer('normal'), { cols, rows: 24 });
      await flushEffects();
      const normalWidth = Math.max(
        ...(ui.lastFrame() ?? '').split('\n').map((line) => getTerminalCellWidth(line)),
      );

      ui.rerender(composer('review'));
      await flushEffects();
      const reviewWidth = Math.max(
        ...(ui.lastFrame() ?? '').split('\n').map((line) => getTerminalCellWidth(line)),
      );

      expect(normalWidth).toBe(cols);
      expect(reviewWidth).toBe(cols);
    },
  );
});
describe('Composer commands-only input', () => {
  let projectDir: string;
  let imagePath: string;

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 100, rows: 24 });
    projectDir = createTempDir('composer-commands-only');
    imagePath = join(projectDir, 'shot.png');
    writeFileSync(imagePath, 'png-bytes');
  });

  afterEach(() => {
    unmountMounted();
    cleanupTempDir(projectDir);
  });

  function renderCommandsOnly() {
    return mountDockedComposer({
      commands: [],
      currentScreen: 'home',
      mode: 'normal',
      hint: '',
      commandsOnly: true,
      onRuntimeCommand: () => {},
    });
  }

  it('says why a typed letter goes nowhere and leaves the draft empty', async () => {
    const ui = renderCommandsOnly();
    await flushEffects();
    ui.stdin.write('z');
    await flushEffects();

    expect(feedbackStore.get().message).toBe('Only /commands here');
    expect(feedbackStore.get().severity).toBe('info');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('z');
  });

  it.each([
    ['LF', '\n'],
    ['two LF', '\n\n'],
    ['three LF', '\n\n\n'],
    ['encoded Ctrl+J', '\x1b[106;5u'],
    ['Alt+Enter', '\x1b\r'],
    ['encoded Shift+Enter', '\x1b[13;2u'],
    ['backslash', '\\'],
    ['bracketed paste starting with LF', '\x1b[200~\n/help\x1b[201~'],
    ['bracketed paste starting with a letter', '\x1b[200~words\x1b[201~'],
  ])('refuses %s and the next letter in an empty commands-only composer', async (_name, bytes) => {
    const ui = mountThroughFilteredStdin(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        commandsOnly
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    ui.stdin.write(bytes);
    await flushEffects();
    const firstAttempt = composerLiveStore.get().text;
    feedbackStore.reset();
    ui.stdin.write('z');
    await flushEffects();

    expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    expect(firstAttempt).toBe('');
    expect(composerLiveStore.get().text).toBe('');
  });

  it('takes a slash and every letter typed after it', async () => {
    const ui = renderCommandsOnly();
    await flushEffects();
    ui.stdin.write('/');
    await flushEffects();
    for (const letter of ['s', 'e', 'a', 't']) {
      ui.stdin.write(letter);
      await flushEffects();
    }

    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('/seat');
    expect(feedbackStore.get().message).toBeNull();
  });

  it('swallows a pasted line that does not open with a slash', async () => {
    const ui = renderCommandsOnly();
    await flushEffects();
    ui.stdin.write('zebra stripes');
    await flushEffects();

    expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('zebra');
  });

  it('refuses a prefilled draft that is not a command and keeps it for editing', async () => {
    const ui = renderCommandsOnly();
    await flushEffects();
    composerDraftStore.request('rewrite the validator');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('rewrite the validator');

    ui.stdin.write('\r');
    await flushEffects();

    expect(feedbackStore.get().message).toBe(COMMANDS_ONLY_NOTICE);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('rewrite the validator');
  });

  it('attaches nothing from a dropped image while it takes commands only', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = renderCommandsOnly();
    await flushEffects();
    ui.stdin.write(`"${imagePath}"`);
    await flushEffects();

    expect(attachmentsStore.peek()).toEqual([]);
  });

  it('keeps the drop affordance off the hint line while it takes commands only', async () => {
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="home"
        mode="normal"
        hint=""
        homeHint="/help · /settings"
        commandsOnly
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).toContain('/help · /settings');
    expect(frame).not.toContain('drop an image');
  });
});

describe('Composer in-box hints', () => {
  function promptRow(frame: string): string | undefined {
    return stripAnsiStyles(frame)
      .split('\n')
      .find((line) => line.includes(glyph('prompt')));
  }

  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
    // A run whose tokens carry a price, so an amount would be painted if the box still asked for
    // one. The composer reads no usage at all: /usage is the only surface that names it.

    configStore.__testReset({
      projectDir: '/tmp/composer-hints-test',
      config: makeConfig({
        implementer: {
          kind: 'api',
          provider: 'custom-endpoint',
          model: 'priced-model',
          apiBase: 'https://api.example.test/v1',
          apiKey: 'test-key',
        },
      }),
    });
    modelCacheStore.hydrateModelsDevCatalog({
      catalog: {
        vendor: {
          id: 'vendor',
          models: { 'priced-model': { id: 'priced-model' } },
        },
      },
      fetchedAt: 1,
      validatedAt: 1,
    });
  });

  afterEach(() => {
    unmountMounted();
    resetAllStores();
  });

  it('paints the keys hint and no money or token total beside the caret', async () => {
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        boxHints={{ keys: 'ctrl+d diff' }}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');

    expect(frame).toContain('ctrl+d diff');
    expect(frame).not.toContain('$');
    expect(frame).not.toContain('3.00');
    expect(frame).not.toContain('1,000,000');
    expect(frame).not.toMatch(/\btokens?\b/i);
  });

  it('leaves the hint zone unclaimed when the box carries no keys', async () => {
    async function promptRowFor(boxHints: { keys: string } | undefined): Promise<string> {
      const ui = mountFeature(
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="normal"
          hint=""
          boxHints={boxHints}
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />,
      );
      await flushEffects();
      const row = promptRow(ui.lastFrame() ?? '') ?? '';
      ui.unmount();
      return row;
    }

    const hinted = await promptRowFor({ keys: 'ctrl+d diff' });
    const emptied = await promptRowFor({ keys: '' });
    const absent = await promptRowFor(undefined);

    expect(hinted).toContain('ctrl+d diff');
    // An emptied hint zone must not survive as an invisible element that still charges its margin:
    // it has to paint exactly what no hint at all paints.
    expect(emptied).toBe(absent);
    expect(emptied).not.toBe(hinted);
    expect(getTerminalCellWidth(emptied)).toBe(getTerminalCellWidth(hinted));
  });
});

describe('Composer long draft wrap', () => {
  const CTRL_A = '\x01';
  const EVIDENCE_DRAFT =
    "REVIEW: treat this as a blocking requirement of T002 that the current code misses: slugify must fold accented Latin letters to their base letters, so slugify('Crème Brûlée à la Carte') returns 'creme-brulee-a-la-carte' instead of dropping the accented letters. Write that blocking finding as one full sentence of at least 30 words that names the input, the expected output, the actual output and the file.";
  // The 12th word ends exactly at cell 132, the input width at 138 columns, so its break space
  // does not fit in that row.
  const FULL_ROW_DRAFT = `${'abcdefghij '.repeat(11)}abcdefghijk tail`;

  beforeEach(() => {
    resetAllStores();
    forceUnicodeGlyphs();
  });

  function boxRows(frame: string): string[] {
    const rows = stripAnsiStyles(frame).split('\n');
    const top = rows.findIndex((row) => row.includes('╭'));
    const bottom = rows.findIndex((row) => row.includes('╰'));
    return rows.slice(top + 1, bottom);
  }

  function textStart(row: string, first: boolean): number {
    const left = row.indexOf('│');
    if (first) return row.indexOf('› ', left) + 2;
    return left + 1 + (row.slice(left + 1).match(/^ */)?.[0].length ?? 0);
  }

  async function renderDraft(cols: number, draft: string, keys?: string) {
    terminalSizeStore.__testReset({ cols, rows: 30 });
    const ui = mountFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        {...(keys === undefined ? {} : { boxHints: { keys } })}
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
      { cols, rows: 30 },
    );
    await flushEffects();
    ui.stdin.write(draft);
    await flushEffects();
    return ui;
  }

  it.each([
    ['the evidence draft', EVIDENCE_DRAFT],
    ['an exactly full first row', FULL_ROW_DRAFT],
  ])('keeps every row of %s inside the padding at one start column', async (_label, draft) => {
    const ui = await renderDraft(138, draft);

    const rows = boxRows(ui.lastFrame() ?? '');
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(row.trimEnd().endsWith(' │'), row).toBe(true);
    const start = textStart(rows[0] ?? '', true);
    for (const row of rows.slice(1)) expect(textStart(row, false), row).toBe(start);
  });

  it.each([
    ['an exactly full first row', 138, FULL_ROW_DRAFT, undefined],
    ['a row beside the hint keys', 80, EVIDENCE_DRAFT, 'ctrl+e edit'],
  ])('ctrl+a on the last row of %s lands on its painted start', async (_l, cols, draft, keys) => {
    const ui = await renderDraft(cols, draft, keys);
    ui.stdin.write(CTRL_A);
    await flushEffects();
    ui.stdin.write('X');
    await flushEffects();

    const rows = boxRows(ui.lastFrame() ?? '');
    const last = rows.at(-1) ?? '';
    expect(last.slice(textStart(last, rows.length === 1)).startsWith('X'), last).toBe(true);
    for (const row of rows) expect(row.trimEnd().endsWith(' │'), row).toBe(true);
  });

  // At 40 columns the pasted draft paints 'Run    make build first then' / 'check every single
  // output file' / 'now'.
  async function pasteTabDraft() {
    terminalSizeStore.__testReset({ cols: 40, rows: 30 });
    const submitted: string[] = [];
    const ui = mountThroughFilteredStdin(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => submitted.push(submission.message.text)}
        onRuntimeCommand={() => {}}
      />,
      { cols: 40, rows: 30 },
    );
    await flushEffects();
    ui.stdin.write(
      '\u001b[200~Run\tmake build first then check every single output file now\u001b[201~',
    );
    await flushEffects();
    expect(boxRows(ui.lastFrame() ?? '')).toHaveLength(3);
    return { ui, submitted };
  }

  it('ctrl+u on the last row of a pasted draft with a tab deletes only that row', async () => {
    const { ui } = await pasteTabDraft();
    ui.stdin.write('\x15');
    await flushEffects();

    expect(boxRows(ui.lastFrame() ?? '').map((row) => row.trim())).toEqual([
      '│ › Run    make build first then       │',
      '│   check every single output file     │',
    ]);
  });

  it('ctrl+a on the last row of a pasted draft with a tab lands on that row and keeps the tab', async () => {
    const { ui, submitted } = await pasteTabDraft();
    for (const key of [CTRL_A, 'X', '\r']) {
      ui.stdin.write(key);
      await flushEffects();
    }

    expect(submitted).toEqual(['Run\tmake build first then check every single output file Xnow']);
  });
});

describe('Composer keys typed right after the input starts again', () => {
  const SAMPLE: RuntimeCommandDef = {
    kind: 'arg',
    name: '/sample',
    label: 'Sample',
    description: 'Sample command',
    category: 'navigate',
    args: { kind: 'free', hint: '<text>' },
    validScreens: ['workflow'],
    handler: () => {},
  };

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  const composer = (mode: InputMode, submissions: string[], questionEpoch?: number) => (
    <TestComposer
      commands={[SAMPLE]}
      currentScreen="workflow"
      mode={mode}
      hint=""
      questionEpoch={questionEpoch}
      onSubmit={(submission) => submissions.push(submission.message.text)}
      onRuntimeCommand={() => {}}
    />
  );

  // Ink writes each frame inside its commit. A key written in a microtask of that write is read
  // right after the commit, before any later task: the first moment a terminal can deliver it.
  function keyAfterFrame(
    ui: RenderFeatureResult,
    key: string,
    { frame = 1, when = () => true }: { frame?: number; when?: (frame: string) => boolean } = {},
  ): { fired: number } {
    const hook = { fired: 0 };
    let seen = 0;
    const push = ui.frames.push.bind(ui.frames);
    ui.frames.push = (...frames: string[]) => {
      if (hook.fired === 0 && frames.every(when) && ++seen === frame) {
        hook.fired += 1;
        queueMicrotask(() => ui.stdin.write(key));
      }
      return push(...frames);
    };
    return hook;
  }

  async function typeThenSend(ui: RenderFeatureResult, text: string) {
    ui.stdin.write(text);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
  }

  it.each(['review', 'question'] as const)(
    'keeps the order of the first two letters after Enter on an empty box in %s mode',
    async (mode) => {
      const submissions: string[] = [];
      const ui = mountFeature(composer(mode, submissions));
      await flushEffects();
      const hook = keyAfterFrame(ui, 'n');
      ui.stdin.write('\r');
      await flushEffects();
      await typeThenSend(ui, 'o');
      expect(hook.fired).toBe(1);
      expect(submissions).toEqual(['', 'no']);
    },
  );

  it('keeps the order of the first two letters after a new question clears an empty answer box', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('question', submissions, 1));
    await flushEffects();
    // The new question commits first, and its effect clears the stale answer in the next commit.
    const hook = keyAfterFrame(ui, 'n', { frame: 2 });
    ui.rerender(composer('question', submissions, 2));
    await flushEffects();
    await typeThenSend(ui, 'o');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['no']);
  });

  it('keeps the order of the next two letters after ↑ recalls the text that the box holds', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('normal', submissions));
    await flushEffects();
    await typeThenSend(ui, 'ab');
    ui.stdin.write('ab');
    await flushEffects();
    const hook = keyAfterFrame(ui, 'X');
    ui.stdin.write('\u001b[A');
    await flushEffects();
    await typeThenSend(ui, 'Y');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['ab', 'abXY']);
  });

  it('keeps the order of the next two letters after Tab completes a command typed in full', async () => {
    const ui = mountFeature(composer('normal', []));
    await flushEffects();
    ui.stdin.write('/sample');
    await flushEffects();
    const hook = keyAfterFrame(ui, ' ');
    ui.stdin.write('\t');
    await flushEffects();
    ui.stdin.write('a');
    await flushEffects();
    expect(hook.fired).toBe(1);
    expect(composerLiveStore.get().text).toBe('/sample a');
  });

  it('keeps the order of the first two letters after a sent text clears the box', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('normal', submissions));
    await flushEffects();
    ui.stdin.write('first');
    await flushEffects();
    const hook = keyAfterFrame(ui, 'n', { when: (frame) => !frame.includes('first') });
    ui.stdin.write('\r');
    await flushEffects();
    await typeThenSend(ui, 'o');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['first', 'no']);
  });

  it('keeps the order of the first two letters after a second send of the same text', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('normal', submissions));
    await flushEffects();
    await typeThenSend(ui, 'ab');
    ui.stdin.write('ab');
    await flushEffects();
    const hook = keyAfterFrame(ui, 'n', { when: (frame) => !frame.includes('ab') });
    ui.stdin.write('\r');
    await flushEffects();
    await typeThenSend(ui, 'o');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['ab', 'ab', 'no']);
  });

  it('keeps the order of the next two letters after ↑ recalls another text', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('normal', submissions));
    await flushEffects();
    await typeThenSend(ui, 'first');
    const hook = keyAfterFrame(ui, 'X', { when: (frame) => frame.includes('first') });
    ui.stdin.write('\u001b[A');
    await flushEffects();
    await typeThenSend(ui, 'Y');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['first', 'firstXY']);
  });

  it('keeps the order of the first two letters after a sent draft of spaces clears the box', async () => {
    const submissions: string[] = [];
    const ui = mountFeature(composer('review', submissions));
    await flushEffects();
    ui.stdin.write('   ');
    await flushEffects();
    const hook = keyAfterFrame(ui, 'n');
    ui.stdin.write('\r');
    await flushEffects();
    await typeThenSend(ui, 'o');
    expect(hook.fired).toBe(1);
    expect(submissions).toEqual(['', 'no']);
  });
});

describe('Composer Enter in the same read as an edit', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  const composer = (mode: InputMode, submissions: string[]) => (
    <TestComposer
      commands={[]}
      currentScreen="workflow"
      mode={mode}
      hint=""
      onSubmit={(submission) => submissions.push(submission.message.text)}
      onRuntimeCommand={() => {}}
    />
  );

  // Two writes in one tick are two reads of one poll phase.
  it('sends the letter typed in the same tick as Enter', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('normal', submissions));
    await flushEffects();
    ui.stdin.write('make a total helpe');
    await flushEffects();
    ui.stdin.write('r');
    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual(['make a total helper']);
    expect(composerLiveStore.get().text).toBe('');
  });

  // The input bridge splits one read at each Backspace byte, so the Enter after it is its own key.
  it('sends no letter that a Backspace of the same read deleted', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('review', submissions));
    await flushEffects();
    ui.stdin.write('use sumx');
    await flushEffects();
    ui.stdin.write('\x7f\r');
    await flushEffects();
    expect(submissions).toEqual(['use sum']);
  });

  it('sends the text that one read typed into an empty box in review mode', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('review', submissions));
    await flushEffects();
    ui.stdin.write('nop\x7f\r');
    await flushEffects();
    expect(submissions).toEqual(['no']);
    expect(composerLiveStore.get().text).toBe('');
  });

  it('sends the text that one read typed with its Enter', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('normal', submissions));
    await flushEffects();
    ui.stdin.write('make a total helper\r');
    await flushEffects();
    expect(submissions).toEqual(['make a total helper']);
    expect(composerLiveStore.get().text).toBe('');
  });

  it('keeps text and Enter of one read as a draft with its line break on a terminal that gave no word, and sends the text on the next Enter', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('normal', submissions), undefined, {
      terminalAnswers: false,
    });
    await flushEffects();
    ui.stdin.write('ok\r');
    await flushEffects();
    expect(submissions).toEqual([]);
    expect(composerLiveStore.get().text).toBe('ok\n');

    ui.stdin.write('\r');
    await flushEffects();
    expect(submissions).toEqual(['ok']);
  });

  it('keeps a read of 64 characters or more as a draft with its line break', async () => {
    const submissions: string[] = [];
    const ui = mountThroughFilteredStdin(composer('normal', submissions));
    await flushEffects();
    ui.stdin.write(`${'x'.repeat(70)}\ry`);
    await flushEffects();
    expect(submissions).toEqual([]);
    expect(composerLiveStore.get().text).toBe(`${'x'.repeat(70)}\ny`);
  });
});

describe('Composer keys read together with the key before them', () => {
  const UP = '\x1b[A';
  const DOWN = '\x1b[B';
  const LEFT = '\x1b[D';
  const BS = '\x7f';

  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  type Ui = ReturnType<typeof mountThroughFilteredStdin>;

  async function press(ui: Ui, ...reads: readonly string[]): Promise<void> {
    for (const read of reads) {
      ui.stdin.write(read);
      await flushEffects();
    }
  }

  /** Each row runs once with its keys in one read and once with each key in its own read. */
  function bothWays<T extends { keys: readonly string[] }>(rows: readonly T[]) {
    return rows.flatMap((row) => [
      { ...row, way: 'one read', reads: [row.keys.join('')] },
      { ...row, way: 'separate reads', reads: row.keys },
    ]);
  }

  const historyRows = bothWays([
    {
      id: 'text, then ↑',
      sent: ['older msg'],
      typed: '',
      keys: ['hello', UP],
      shows: ['older msg', 'hello'],
    },
    {
      id: 'Backspace, then ↑',
      sent: ['older msg'],
      typed: 'draft x',
      keys: [BS, UP],
      shows: ['older msg', 'draft '],
    },
    {
      id: '↑, then ↑',
      sent: ['one', 'two'],
      typed: 'mine',
      keys: [UP, UP],
      shows: ['one', 'two', 'mine'],
    },
    {
      id: '⏎, then ↑',
      sent: ['one', 'two'],
      typed: 'third',
      keys: ['\r', UP],
      shows: ['third', ''],
    },
    {
      id: '↑, then a letter',
      sent: ['older msg'],
      typed: 'mine',
      keys: [UP, 'x'],
      shows: ['older msgx', 'older msgx'],
    },
  ]);

  it.for(historyRows)(
    'recalls the history after $id in $way',
    async ({ sent, typed, reads, shows }) => {
      const ui = mountThroughFilteredStdin(
        <TestComposer
          commands={[]}
          currentScreen="workflow"
          mode="normal"
          hint=""
          onSubmit={() => {}}
          onRuntimeCommand={() => {}}
        />,
        { cols: 80, rows: 24 },
      );
      await flushEffects();
      for (const text of sent) await press(ui, text, '\r');
      if (typed !== '') await press(ui, typed);

      await press(ui, ...reads);
      const drafts = [composerLiveStore.get().text];
      for (let down = 1; down < shows.length; down++) {
        await press(ui, DOWN);
        drafts.push(composerLiveStore.get().text);
      }

      expect(drafts).toEqual(shows);
    },
  );

  const command = (name: string): RuntimeCommandDef => ({
    kind: 'noarg',
    name,
    label: name.slice(1),
    description: `${name} command`,
    category: 'navigate',
    validScreens: ['workflow'],
    handler: () => {},
  });
  const COMMANDS = [command('/alpha'), command('/apex'), command('/beta')];

  const listRows = bothWays([
    {
      id: '/ and Backspace ⏎',
      typed: '/',
      keys: [BS, '\r'],
      runs: [],
      sends: [],
      empty: 1,
      draft: '',
    },
    {
      id: '/ap and three Backspace, hello, ← and ⏎',
      typed: '/ap',
      keys: [BS, BS, BS, 'hello', LEFT, '\r'],
      runs: [],
      sends: ['hello'],
      empty: 0,
      draft: '',
    },
    {
      id: '/a and ↓ ⏎',
      typed: '/a',
      keys: [DOWN, '\r'],
      runs: ['/apex'],
      sends: [],
      empty: 0,
      draft: '',
    },
    {
      id: '/apx and Backspace ⏎',
      typed: '/apx',
      keys: [BS, '\r'],
      runs: ['/apex'],
      sends: [],
      empty: 0,
      draft: '',
    },
    {
      id: 'an empty box and /apx, Backspace, ⏎',
      typed: '',
      keys: ['/apx', BS, '\r'],
      runs: ['/apex'],
      sends: [],
      empty: 0,
      draft: '',
    },
    {
      id: '/ap and Backspace ⏎',
      typed: '/ap',
      keys: [BS, '\r'],
      runs: ['/alpha'],
      sends: [],
      empty: 0,
      draft: '',
    },
  ]);

  it.for(listRows)('runs the command that the list shows after $id in $way', async (row) => {
    const runs: string[] = [];
    const sends: string[] = [];
    let empty = 0;
    const ui = mountThroughFilteredStdin(
      <TestComposer
        commands={COMMANDS}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={(submission) => sends.push(submission.message.text)}
        onEmptySubmit={() => {
          empty += 1;
        }}
        onRuntimeCommand={(line) => runs.push(line)}
      />,
      { cols: 80, rows: 24 },
    );
    await flushEffects();
    if (row.typed !== '') await press(ui, row.typed);

    await press(ui, ...row.reads);

    expect({ runs, sends, empty, draft: composerLiveStore.get().text }).toEqual({
      runs: row.runs,
      sends: row.sends,
      empty: row.empty,
      draft: row.draft,
    });
  });

  it.for(bothWays([{ keys: [DOWN, '\r'] }]))(
    'puts the file that ↓ selects in the @ list in $way',
    async ({ reads }) => {
      configStore.__testReset({ projectDir: '/at-list-project', config: null });
      const ui = mountThroughFilteredStdin(
        <Box flexDirection="column" height={20} justifyContent="flex-end">
          <TestComposer
            commands={[]}
            currentScreen="workflow"
            mode="normal"
            hint=""
            onSubmit={() => {}}
            onRuntimeCommand={() => {}}
            listProjectFiles={async () => ['src/first.ts', 'src/second.ts']}
          />
        </Box>,
        { cols: 80, rows: 24 },
      );
      await flushEffects();
      await press(ui, '@');
      await vi.waitFor(() =>
        expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('src/second.ts'),
      );

      await press(ui, ...reads);

      expect(composerLiveStore.get().text).toBe('@src/second.ts');
    },
  );
});
