import { useState, type ComponentProps } from 'react';
import { Box, Text } from 'ink';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_RENDER_VIEWPORT, flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { COMMANDS, TestComposer } from '#testing/helpers/composer.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import type { InputMode } from '../../core/navigation/types.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { completionStore } from '../../stores/ui/completion.js';
import { inputHistoryStore } from '../../stores/ui/input-history.js';
import { configStore } from '../../stores/project/config.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { MultilineInput } from './field.js';
import type { InputEdit } from './atoms.js';
import type { InputAtom } from './atoms.js';
import { PlannerQuestion } from '../../features/workflow/components/planner-question.js';
import { questionPromptStore } from '../../stores/prompts/question.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../lib/terminal/typeahead-grace.js';

const CTRL_R = '\x12';
const CTRL_U = '\x15';
const CTRL_B = '\x02';
const CTRL_E = '\x05';
const CTRL_F = '\x06';
const CTRL_W = '\x17';
const CTRL_K = '\x0b';
const ALT_A = '\x1ba';
// Ctrl+/ as the legacy control byte on terminals without the kitty protocol.
const CTRL_SLASH_LEGACY = '\x1f';
// Kitty CSI-u encodings ink parses: codepoint 13 = Enter, modifier 2 = Shift.
const ENTER = '\x1b[13u';
const SHIFT_ENTER = '\x1b[13;2u';

interface HarnessProps {
  onFileDrop?: (path: string) => void;
  keyBindings?: ComponentProps<typeof MultilineInput>['keyBindings'];
  onShortcut?: () => void;
  onSubmit?: (value: string) => void;
}

function Harness({ onFileDrop, keyBindings, onShortcut, onSubmit }: HarnessProps) {
  const [value, setValue] = useState('');
  return (
    <Box flexDirection="column">
      <Text>value:{value}</Text>
      <MultilineInput
        value={value}
        onChange={setValue}
        {...(onFileDrop ? { onFileDrop } : {})}
        {...(keyBindings ? { keyBindings } : {})}
        {...(onShortcut ? { onShortcut } : {})}
        {...(onSubmit ? { onSubmit } : {})}
        showCursor={false}
        rows={1}
        columns={DEFAULT_RENDER_VIEWPORT.cols}
      />
    </Box>
  );
}

const COMPOSER_KEY_BINDINGS = { submitOnEnter: true } as const;

const composerSurfaces = [
  ['Home', 'home', 'normal', false],
  ['live normal composer', 'workflow', 'normal', true],
  ['live question composer', 'workflow', 'question', true],
  ['live review composer', 'workflow', 'review', true],
  ['writable composer at rest', 'workflow', 'normal', false],
] as const;

function mountComposer({
  currentScreen = 'home',
  mode = 'normal',
  running = false,
  disabled = false,
  commandsOnly = false,
  files = [],
}: {
  currentScreen?: 'home' | 'workflow';
  mode?: InputMode;
  running?: boolean;
  disabled?: boolean;
  commandsOnly?: boolean;
  files?: string[];
} = {}) {
  resetAllStores();
  if (running) lifecycleStore.__testReset({ status: 'running' });
  if (files.length > 0) configStore.__testReset({ projectDir: '/tmp/composer-project' });
  const onSubmit = vi.fn<(text: string) => void>();
  const onSendNow = vi.fn<(text: string) => boolean>(() => true);
  const onRuntimeCommand = vi.fn<(text: string) => void>();
  const ui = renderFeature(
    <Box flexDirection="column" height={20} justifyContent="flex-end">
      <TestComposer
        currentScreen={currentScreen}
        mode={mode}
        disabled={disabled}
        commandsOnly={commandsOnly}
        commands={COMMANDS}
        hint=""
        listProjectFiles={async () => files}
        onSubmit={({ message }) => onSubmit(message.text)}
        onSendNow={({ message }) => onSendNow(message.text)}
        onRuntimeCommand={onRuntimeCommand}
      />
    </Box>,
  );
  return { ...ui, onSubmit, onSendNow, onRuntimeCommand };
}

describe('Composer multiline keys through filtered stdin', () => {
  let ui: ReturnType<typeof mountComposer>;
  afterEach(() => ui.unmount());

  it.each(
    composerSurfaces.flatMap(([surface, currentScreen, mode, running]) =>
      [1, 2, 3, 5].flatMap((count) => {
        const together = { delivery: 'one write', writes: ['\n'.repeat(count)] };
        const separate = { delivery: 'separate writes', writes: Array<string>(count).fill('\n') };
        return (count === 1 ? [together] : [together, separate]).map((input) => ({
          ...input,
          count,
          surface,
          currentScreen,
          mode,
          running,
        }));
      }),
    ),
  )('edits $count typed LF in $delivery on $surface one break at a time', async (test) => {
    ui = mountComposer(test);
    await flushEffects();
    ui.stdin.write('abcd');
    await flushEffects();
    ui.stdin.write(LEFT + LEFT);
    await flushEffects();
    for (const bytes of test.writes) {
      ui.stdin.write(bytes);
      await flushEffects();
    }

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const rows = frame.split('\n');
    const prefixRow = rows.findIndex((row) => /\bab\b/u.test(row));
    expect.soft(frame).not.toContain('[Pasted #');
    expect.soft(prefixRow).toBeGreaterThanOrEqual(0);
    expect.soft(rows.findIndex((row) => /\bcd\b/u.test(row)) - prefixRow).toBe(test.count);
    expect.soft(composerLiveStore.get().text).toBe(`ab${'\n'.repeat(test.count)}cd`);
    expect(ui.onSubmit).not.toHaveBeenCalled();
    expect(ui.onSendNow).not.toHaveBeenCalled();

    ui.stdin.write('\x7f');
    await flushEffects();
    const afterBackspace = `ab${'\n'.repeat(test.count - 1)}cd`;
    expect(composerLiveStore.get().text).toBe(afterBackspace);
    ui.stdin.write('\r');
    await flushEffects();
    expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith(afterBackspace);
  });

  it.each([
    ['text and breaks', 'one\ntwo\nthree\nfour'],
    ['line breaks alone', '\n\n\n'],
  ])(
    'folds a four-line bracketed paste containing %s and deletes it in one Backspace',
    async (_, text) => {
      ui = mountComposer();
      await flushEffects();
      ui.stdin.write('abcd');
      await flushEffects();
      ui.stdin.write(LEFT + LEFT);
      await flushEffects();
      ui.stdin.write(`\x1b[200~${text}\x1b[201~`);
      await flushEffects();

      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('[Pasted #1 +4 lines]');
      expect(composerLiveStore.get().text).toBe(`ab${text}cd`);
      ui.stdin.write('\x7f');
      await flushEffects();
      expect(composerLiveStore.get().text).toBe('abcd');
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('[Pasted #');
    },
  );

  it.each(
    composerSurfaces.flatMap(([surface, currentScreen, mode, running]) =>
      (
        [
          ['LF (legacy Ctrl+J)', ['\n'], '', '', '\n'],
          ['two LF in one write', ['\n\n'], '', '', '\n\n'],
          ['two LF in separate writes', ['\n', '\n'], '', '', '\n\n'],
          ['encoded Ctrl+J', ['\x1b[106;5u'], '', '', '\n'],
          ['Option+Enter', ['\x1b\r'], '', '', '\n'],
          ['encoded Shift+Enter', [SHIFT_ENTER], '', '', '\n'],
          ['backslash + CR', ['\r'], '\\', '', '\n'],
          ['two backslashes + CR', ['\r'], '\\\\', '\\', '\n'],
        ] as const
      ).map(([encoding, writes, typed, kept, breaks]) => ({
        encoding,
        writes,
        initial: `ab${typed}cd`,
        expected: `ab${kept}${breaks}cd`,
        surface,
        currentScreen,
        mode,
        running,
      })),
    ),
  )('inserts $encoding at the caret without submitting $surface', async (test) => {
    ui = mountComposer(test);
    await flushEffects();
    ui.stdin.write(test.initial);
    await flushEffects();
    ui.stdin.write(LEFT + LEFT);
    await flushEffects();
    for (const bytes of test.writes) {
      ui.stdin.write(bytes);
      await flushEffects();
    }

    expect(ui.onSubmit).not.toHaveBeenCalled();
    expect(ui.onSendNow).not.toHaveBeenCalled();
    expect(composerLiveStore.get().text).toBe(test.expected);
    ui.stdin.write('\r');
    await flushEffects();
    expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith(test.expected);
  });

  it('plain CR submits once with a backslash away from the caret', async () => {
    ui = mountComposer();
    await flushEffects();
    ui.stdin.write('ab\\cd');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(ui.onSubmit).toHaveBeenCalledExactlyOnceWith('ab\\cd');
  });

  it('encoded Shift+Enter inserts once', async () => {
    ui = mountComposer();
    await flushEffects();
    ui.stdin.write('ab');
    await flushEffects();
    ui.stdin.write(SHIFT_ENTER);
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('ab\n');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it('CRLF paste stays one break', async () => {
    ui = mountComposer();
    await flushEffects();
    ui.stdin.write('\x1b[200~ab\r\ncd\x1b[201~');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('ab\ncd');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it('Ctrl+Enter still sends now', async () => {
    ui = mountComposer({ currentScreen: 'workflow', running: true });
    await flushEffects();
    ui.stdin.write('ab\\');
    await flushEffects();
    ui.stdin.write('\x1b[13;5u');
    await flushEffects();
    expect(ui.onSendNow).toHaveBeenCalledExactlyOnceWith('ab\\');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    { encoding: 'Option+Enter', bytes: '\x1b\r', before: '/he', after: '/he\n' },
    { encoding: 'encoded Shift+Enter', bytes: SHIFT_ENTER, before: '/he', after: '/he\n' },
    { encoding: 'backslash + CR', bytes: '\r', before: '/he\\', after: '/he\n' },
    { encoding: 'three LF', bytes: '\n\n\n', before: '/he', after: '/he\n\n\n' },
  ])(
    'inserts $encoding at the caret without submitting Home with a suggestion open',
    async ({ bytes, before, after }) => {
      ui = mountComposer();
      await flushEffects();
      ui.stdin.write(before);
      await flushEffects();
      expect(completionStore.get().open).toBe(true);
      ui.stdin.write(bytes);
      await flushEffects();
      expect(ui.onRuntimeCommand).not.toHaveBeenCalled();
      expect(ui.onSubmit).not.toHaveBeenCalled();
      expect(composerLiveStore.get().text).toBe(after);
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('[Pasted #');
    },
  );

  it('inserts three LF bytes with a reference suggestion open', async () => {
    ui = mountComposer({ files: ['src/parser.ts'] });
    await flushEffects();
    ui.stdin.write('@src');
    await flushEffects();
    expect(ui.lastFrame()).toContain('src/parser.ts');
    expect(completionStore.get().open).toBe(true);
    ui.stdin.write('\n\n\n');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('@src\n\n\n');
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('[Pasted #');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it('edits three typed LF inside a populated commands-only draft', async () => {
    ui = mountComposer({ commandsOnly: true });
    await flushEffects();
    ui.stdin.write('/seatcd');
    await flushEffects();
    ui.stdin.write(LEFT + LEFT);
    await flushEffects();
    ui.stdin.write('\n\n\n');
    await flushEffects();
    expect.soft(stripAnsiStyles(ui.lastFrame() ?? '')).not.toContain('[Pasted #');
    expect(composerLiveStore.get().text).toBe('/seat\n\n\ncd');
    ui.stdin.write('\x7f');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('/seat\n\ncd');
  });

  it('ignores a run of other control bytes in a submit-on-Enter composer', async () => {
    ui = mountComposer();
    await flushEffects();
    ui.stdin.write('ab');
    await flushEffects();
    ui.stdin.write('\x07\x07');
    await flushEffects();
    expect(composerLiveStore.get().text).toBe('ab');
    expect(ui.onSubmit).not.toHaveBeenCalled();
  });

  it('keeps a disabled composer from editing or sending', async () => {
    ui = mountComposer({ currentScreen: 'workflow', running: true, disabled: true });
    await flushEffects();
    for (const input of [
      'ab',
      '\n',
      '\n\n\n',
      '\x1b[106;5u',
      '\x1b\r',
      SHIFT_ENTER,
      '\r',
      '\x1b[13;5u',
    ]) {
      ui.stdin.write(input);
      await flushEffects();
    }
    expect(composerLiveStore.get().text).toBe('');
    expect(ui.onSubmit).not.toHaveBeenCalled();
    expect(ui.onSendNow).not.toHaveBeenCalled();
  });
});

describe('Ctrl+K removes only the suffix of the current line', () => {
  it.each([
    { position: 'in the middle', before: 'keep', suffix: ' suffix', after: '\nnext' },
    { position: 'at the start', before: 'above\n', suffix: 'whole line', after: '\nnext' },
    {
      position: 'across soft wraps',
      before: 'keep',
      suffix: ' the rest of this long line',
      after: '\nnext',
      columns: 8,
    },
    { position: 'with Unicode', before: 'e\u0301😀', suffix: '👩‍💻界', after: '\na\u0308' },
  ])('$position', async ({ before, suffix, after, columns = DEFAULT_RENDER_VIEWPORT.cols }) => {
    const onChange = vi.fn();
    function Field() {
      const [value, setValue] = useState(before + suffix + after);
      const [caret, setCaret] = useState(before.length);
      return (
        <MultilineInput
          value={value}
          onChange={(text, edit) => {
            onChange(text, edit);
            setValue(text);
          }}
          cursorIndex={caret}
          onCursorChange={setCaret}
          columns={columns}
          rows={1}
          maxRows={6}
        />
      );
    }
    const ui = renderFeature(<Field />);
    onTestFinished(ui.unmount);
    await flushEffects();

    ui.stdin.write(CTRL_K);
    await flushEffects();

    expect(onChange).toHaveBeenCalledExactlyOnceWith(before + after, {
      start: before.length,
      end: before.length + suffix.length,
      text: '',
      kind: 'text',
      caret: before.length,
    });

    ui.stdin.write('!');
    await flushEffects();
    expect(onChange).toHaveBeenLastCalledWith(
      before + '!' + after,
      expect.objectContaining({ start: before.length }),
    );
  });

  it.each([
    { position: 'at the end of the final line', before: 'above\nkeep', after: '' },
    { position: 'before a newline', before: 'keep', after: '\nnext' },
    { position: 'in an empty field', before: '', after: '' },
  ])('publishes no edit $position', async ({ before, after }) => {
    const onChange = vi.fn();
    function Field() {
      const [caret, setCaret] = useState(before.length);
      return (
        <MultilineInput
          value={before + after}
          onChange={onChange}
          cursorIndex={caret}
          onCursorChange={setCaret}
          columns={DEFAULT_RENDER_VIEWPORT.cols}
          rows={1}
        />
      );
    }
    const ui = renderFeature(<Field />);
    onTestFinished(ui.unmount);
    await flushEffects();

    ui.stdin.write(CTRL_K);
    await flushEffects();
    expect(onChange).not.toHaveBeenCalled();

    ui.stdin.write('!');
    await flushEffects();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      before + '!' + after,
      expect.objectContaining({ start: before.length }),
    );
  });

  it.each(['home', 'workflow'] as const)(
    'restores the draft after Ctrl+K at the end of recalled history on %s',
    async (currentScreen) => {
      const ui = mountComposer({ currentScreen });
      onTestFinished(ui.unmount);
      inputHistoryStore.hydrate(['earlier prompt']);
      await flushEffects();

      ui.stdin.write('unsent draft');
      await flushEffects();
      ui.stdin.write('\x1b[A');
      await flushEffects();
      expect(composerLiveStore.get().text).toBe('earlier prompt');

      ui.stdin.write(CTRL_K);
      await flushEffects();
      expect(composerLiveStore.get().text).toBe('earlier prompt');

      ui.stdin.write('\x1b[B');
      await flushEffects();
      expect(composerLiveStore.get().text).toBe('unsent draft');
    },
  );

  it('in the planner write field', async () => {
    resetAllStores();
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
      questionPromptStore.clearHint();
    });
    questionPromptStore.setQuestions([{ id: 'scope', type: 'input', text: 'Which files?' }]);
    vi.setSystemTime(Date.now() + PROMPT_TYPEAHEAD_GRACE_MS);
    const ui = renderFeature(
      <PlannerQuestion
        width={100}
        height={16}
        disabled={false}
        onAnswer={vi.fn()}
        onCompose={vi.fn()}
        onDecide={vi.fn()}
        onPrevious={vi.fn()}
      />,
    );
    onTestFinished(ui.unmount);
    await flushEffects();

    for (const bytes of ['keep suffix', '\n', 'next', '\x1b[A']) {
      ui.stdin.write(bytes);
      await flushEffects();
    }
    expect(questionPromptStore.get().drafts[0]?.text).toBe('keep suffix\nnext');
    ui.stdin.write(CTRL_K);
    await flushEffects();

    expect(questionPromptStore.get().drafts[0]?.text).toBe('keep\nnext');
    expect(questionPromptStore.get().focus).toBe('answer');
  });
});

describe('MultilineInput modifier chords', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it('swallows unhandled Ctrl+R without inserting text', async () => {
    const ui = renderFeature(<Harness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('r');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:r');

    await flushEffects();
    ui.stdin.write(CTRL_U);
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:');
    expect(ui.lastFrame() ?? '').not.toContain('value:r');

    await flushEffects();
    ui.stdin.write(CTRL_R);
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:');
    expect(ui.lastFrame() ?? '').not.toContain('value:r');
  });

  it('leaves the draft unchanged for a bare C0 control byte (Ctrl+/ on legacy terminals)', async () => {
    const ui = renderFeature(<Harness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:ab');

    await flushEffects();
    ui.stdin.write(CTRL_SLASH_LEGACY);
    await flushEffects();

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('value:ab');
    expect(frame).not.toContain(CTRL_SLASH_LEGACY);
  });

  it('swallows unhandled Alt/Meta printable chords without inserting text', async () => {
    const ui = renderFeature(<Harness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:ab');

    await flushEffects();
    ui.stdin.write(ALT_A);
    await flushEffects();

    expect(ui.lastFrame() ?? '').toContain('value:ab');
    expect(ui.lastFrame() ?? '').not.toContain('value:aba');
  });

  it('ignores Home and End so they pass through to the conversation scroll handler', async () => {
    const ui = renderFeature(<Harness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:ab');

    await flushEffects();
    ui.stdin.write('\x1B[H');
    await flushEffects();
    ui.stdin.write('\x1B[F');
    await flushEffects();

    expect(ui.lastFrame() ?? '').toContain('value:ab');
  });
});

describe('MultilineInput file drop', () => {
  it.each([
    ['"/tmp/my photo.png"', '/tmp/my photo.png'],
    ["'/tmp/my photo.png'", '/tmp/my photo.png'],
    ['/tmp/my\\ photo.png', '/tmp/my photo.png'],
    ['/tmp/my\\ shot.\\p\\n\\g', '/tmp/my shot.png'],
    ['"/tmp/my\\ shot.png"', '/tmp/my\\ shot.png'],
    ["'/tmp/my\\ shot.png'", '/tmp/my\\ shot.png'],
    ['/tmp/a\\\\b.png', '/tmp/a\\b.png'],
  ])('parses the dropped image path %s', async (input, expectedPath) => {
    let dropped: string | undefined;
    const ui = renderFeature(<Harness onFileDrop={(path) => (dropped = path)} />);
    await flushEffects();

    ui.stdin.write(input);
    await flushEffects();

    expect(dropped).toBe(expectedPath);
    expect(ui.lastFrame() ?? '').toContain('value:');
    ui.unmount();
  });

  it.each([
    '@shot.png',
    String.raw`\@shot.png`,
    'read @/outside/shot.png',
    '/tmp/my shot.png',
    '"/tmp/one.png" "/tmp/two.png"',
    '/tmp/one.png\t/tmp/two.png',
  ])('keeps %s as ordinary paste text', async (input) => {
    const onFileDrop = vi.fn();
    const onSubmit = vi.fn();
    const ui = renderFeature(
      <Harness onFileDrop={onFileDrop} onSubmit={onSubmit} keyBindings={COMPOSER_KEY_BINDINGS} />,
    );
    await flushEffects();
    ui.stdin.write(input);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(onFileDrop).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(input);
    ui.unmount();
  });
});

describe('MultilineInput keyBinding precedence (composer bindings)', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it('inserts a newline on Shift+Enter instead of submitting', async () => {
    const submits: string[] = [];
    const ui = renderFeature(
      <Harness keyBindings={COMPOSER_KEY_BINDINGS} onSubmit={(v) => submits.push(v)} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await flushEffects();
    expect(ui.lastFrame() ?? '').toContain('value:ab');

    await flushEffects();
    ui.stdin.write(SHIFT_ENTER);
    await flushEffects();
    ui.stdin.write('cd');
    await flushEffects();

    expect(ui.lastFrame() ?? '').toContain('value:ab');
    expect(ui.lastFrame() ?? '').toContain('cd');
    expect(submits).toEqual([]);
  });

  it('submits on plain Enter without inserting a newline', async () => {
    const submits: string[] = [];
    const ui = renderFeature(
      <Harness keyBindings={COMPOSER_KEY_BINDINGS} onSubmit={(v) => submits.push(v)} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await flushEffects();

    ui.stdin.write(ENTER);
    await flushEffects();

    expect(submits).toEqual(['ab']);
    expect(ui.lastFrame() ?? '').toContain('value:ab');
  });
});

function SanitizeHarness({ onChange }: { onChange?: (value: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <MultilineInput
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
      showCursor={false}
      rows={1}
      columns={DEFAULT_RENDER_VIEWPORT.cols}
    />
  );
}

describe('MultilineInput control-byte sanitization', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it.each(['\x07', '\x01', '\x00', '\x03'])(
    'keeps control byte %j read together with text out of the draft',
    async (byte) => {
      let stored = '';
      const ui = renderFeature(<SanitizeHarness onChange={(v) => (stored = v)} />);
      unmount = ui.unmount;
      await flushEffects();

      ui.stdin.write(`a${byte}b`);
      await flushEffects();

      const frame = ui.lastFrame() ?? '';
      expect(stored).toBe('ab');
      expect(frame).toContain('ab');
      expect(frame).not.toContain(byte);
    },
  );
});

const BACKSPACE = '\b';
const DELETE = '\x1b[3~';
const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const EMOJI = '😀';

function CursorHarness() {
  const [value, setValue] = useState('');
  return (
    <Box flexDirection="column">
      <Text>value:[{value}]</Text>
      <MultilineInput
        value={value}
        onChange={setValue}
        showCursor={true}
        rows={1}
        columns={DEFAULT_RENDER_VIEWPORT.cols}
      />
    </Box>
  );
}

describe('MultilineInput astral-plane editing', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it('backspace deletes a whole emoji instead of a lone surrogate', async () => {
    const ui = renderFeature(<CursorHarness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(`a${EMOJI}`);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(`value:[a${EMOJI}]`);
    });

    await flushEffects();
    ui.stdin.write(BACKSPACE);
    await vi.waitFor(() => {
      // The emoji is gone entirely — no half-surrogate residue.
      expect(ui.lastFrame() ?? '').toContain('value:[a]');
    });
  });

  it('left then right arrow steps over the full emoji code point', async () => {
    const ui = renderFeature(<CursorHarness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(EMOJI);
    await flushEffects();

    // Left moves to before the emoji; typing inserts ahead of it.
    await flushEffects();
    ui.stdin.write(LEFT);
    await flushEffects();
    ui.stdin.write('x');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(`value:[x${EMOJI}]`);
    });

    // Right steps over the whole emoji; typing lands after it.
    await flushEffects();
    ui.stdin.write(RIGHT);
    await flushEffects();
    ui.stdin.write('y');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(`value:[x${EMOJI}y]`);
    });
  });

  it('delete removes the next whole emoji instead of backspacing', async () => {
    const ui = renderFeature(<CursorHarness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(`a${EMOJI}b`);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(`value:[a${EMOJI}b]`);
    });

    await flushEffects();
    ui.stdin.write(LEFT);
    await flushEffects();
    ui.stdin.write(LEFT);
    await flushEffects();
    ui.stdin.write(DELETE);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:[ab]');
    });
  });

  it('keeps Ctrl+B, Ctrl+F, and Ctrl+E as composer text editing chords', async () => {
    const ui = renderFeature(<CursorHarness />);
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:[ab]');
    });

    await flushEffects();
    ui.stdin.write(CTRL_B);
    await flushEffects();
    ui.stdin.write('X');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:[aXb]');
    });

    await flushEffects();
    ui.stdin.write(CTRL_F);
    await flushEffects();
    ui.stdin.write('Y');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:[aXbY]');
    });

    await flushEffects();
    ui.stdin.write(CTRL_B);
    await flushEffects();
    ui.stdin.write(CTRL_B);
    await flushEffects();
    ui.stdin.write(CTRL_E);
    await flushEffects();
    ui.stdin.write('!');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:[aXbY!]');
    });
  });

  it('lets callers override Ctrl+E with an explicit shortcut binding', async () => {
    const shortcut = vi.fn();
    const ui = renderFeature(
      <Harness
        keyBindings={{ shortcut: (input, key) => key.ctrl && input === 'e' }}
        onShortcut={shortcut}
      />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('value:ab');
    });

    await flushEffects();
    ui.stdin.write(CTRL_E);
    await flushEffects();
    ui.stdin.write('!');
    await vi.waitFor(() => {
      expect(shortcut).toHaveBeenCalledTimes(1);
      expect(ui.lastFrame() ?? '').toContain('value:ab!');
    });
  });

  it('runs an explicit shortcut inside the suppression window that follows Ctrl+U', async () => {
    const shortcut = vi.fn();
    const ui = renderFeature(
      <Harness
        keyBindings={{ shortcut: (input, key) => key.ctrl && input === 'e' }}
        onShortcut={shortcut}
      />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write('ab');
    await vi.waitFor(() => expect(ui.lastFrame() ?? '').toContain('value:ab'));

    // A frozen clock holds the window that Ctrl+U opens, so every later key arrives inside it.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await flushEffects();
      ui.stdin.write(CTRL_U);
      await flushEffects();
      ui.stdin.write('x');
      await flushEffects();
      ui.stdin.write(CTRL_E);
      await vi.waitFor(() => expect(shortcut).toHaveBeenCalledTimes(1));
      expect(ui.lastFrame() ?? '').toContain('value:');
      expect(ui.lastFrame() ?? '').not.toContain('value:ab');
      expect(ui.lastFrame() ?? '').not.toContain('value:x');
    } finally {
      now.mockRestore();
    }
  });
});

// The atom is the input's half of the draft contract: the parent says where the indivisible spans
// are, the input never reads their text. This harness is the parent in miniature — one atom that is
// either whole or gone, never partly edited.
interface AtomModel {
  before: string;
  label: string;
  after: string;
}

const ATOM_LABEL = '[image #1]';
const PASTE_LABEL = '[Pasted #1 +5 lines]';

function atomValue(model: AtomModel): string {
  return model.before + model.label + model.after;
}

function atomSpans(model: AtomModel): InputAtom[] {
  if (model.label === '') return [];
  return [{ start: model.before.length, end: model.before.length + model.label.length }];
}

function applyAtomEdit(model: AtomModel, edit: InputEdit): AtomModel {
  const value = atomValue(model);
  const start = model.before.length;
  const end = start + model.label.length;
  if (model.label !== '' && edit.start <= start && edit.end >= end) {
    return {
      before: value.slice(0, edit.start) + edit.text + value.slice(edit.end),
      label: '',
      after: '',
    };
  }
  if (edit.end <= start) {
    return {
      ...model,
      before: model.before.slice(0, edit.start) + edit.text + model.before.slice(edit.end),
    };
  }
  return {
    ...model,
    after: model.after.slice(0, edit.start - end) + edit.text + model.after.slice(edit.end - end),
  };
}

function AtomHarness({
  initial,
  columns = DEFAULT_RENDER_VIEWPORT.cols,
}: {
  initial: AtomModel;
  columns?: number;
}) {
  const [model, setModel] = useState(initial);
  return (
    <Box flexDirection="column">
      <Text>
        parts:[{model.before}|{model.label}|{model.after}]
      </Text>
      <MultilineInput
        value={atomValue(model)}
        atoms={atomSpans(model)}
        onChange={(_value, edit) => setModel(applyAtomEdit(model, edit))}
        columns={columns}
        showCursor={true}
        rows={1}
        maxRows={6}
      />
    </Box>
  );
}

describe('MultilineInput image atoms', () => {
  let unmount: (() => void) | undefined;

  afterEach(() => {
    unmount?.();
    unmount = undefined;
  });

  it('steps the caret over the whole label in one press, around emoji and combining marks', async () => {
    const ui = renderFeature(
      <AtomHarness initial={{ before: `e\u0301${EMOJI}`, label: ATOM_LABEL, after: 'x' }} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    // end → before `x` → before the atom → before the emoji → before the combining pair.
    for (let press = 0; press < 4; press += 1) {
      ui.stdin.write(LEFT);
      await flushEffects();
    }
    ui.stdin.write('Z');
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain(`parts:[Ze\u0301${EMOJI}|${ATOM_LABEL}|x]`);
    });
  });

  it('takes the whole atom on backspace instead of leaving a shortened label', async () => {
    const ui = renderFeature(
      <AtomHarness initial={{ before: 'a', label: ATOM_LABEL, after: 'b' }} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(LEFT);
    await flushEffects();
    ui.stdin.write(BACKSPACE);
    await vi.waitFor(() => {
      // Not `Image`, not `Image1` minus a digit: the span went whole and the text closed over it.
      expect(ui.lastFrame() ?? '').toContain('parts:[ab||]');
    });
  });

  it('takes the whole atom on a forward delete from the text before it', async () => {
    const ui = renderFeature(
      <AtomHarness initial={{ before: 'a', label: ATOM_LABEL, after: 'b' }} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    for (let press = 0; press < 2; press += 1) {
      ui.stdin.write(LEFT);
      await flushEffects();
    }
    ui.stdin.write(DELETE);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('parts:[ab||]');
    });
  });

  // A word delete stops at a space, and the collapsed-paste label has spaces in it — so without the
  // atom this key would cut the marker in half and leave `[Pasted #1 +5` standing as a label.
  it('takes the whole atom when a word delete stops inside its label', async () => {
    const ui = renderFeature(
      <AtomHarness initial={{ before: 'see ', label: PASTE_LABEL, after: '' }} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(CTRL_W);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('parts:[see ||]');
    });
  });

  it('keeps the label whole when the line wraps around it', async () => {
    const ui = renderFeature(
      <AtomHarness
        initial={{ before: 'hello there ', label: ATOM_LABEL, after: ' and more' }}
        columns={14}
      />,
    );
    unmount = ui.unmount;
    await flushEffects();

    const rows = (ui.lastFrame() ?? '').split('\n');
    expect(rows.some((row) => row.includes(ATOM_LABEL))).toBe(true);
    // No row carries a fragment of the label without carrying all of it.
    for (const row of rows) {
      if (row.includes('parts:')) continue;
      if (!row.includes(ATOM_LABEL)) expect(row).not.toContain('image #');
    }
  });

  // Ctrl+U works on the row the terminal paints, and a hard wrap can fall in the middle of a label.
  // The row start is inside the atom here, so the delete has to grow out to the atom's own edge.
  it('takes the whole atom when a wrap puts the row start inside its label', async () => {
    const ui = renderFeature(
      <AtomHarness initial={{ before: 'helloworld', label: ATOM_LABEL, after: '' }} columns={12} />,
    );
    unmount = ui.unmount;
    await flushEffects();

    ui.stdin.write(CTRL_U);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('parts:[helloworld||]');
    });
  });
});

describe('MultilineInput new start', () => {
  const FIELD = { columns: 10, rows: 1, maxRows: 2 } as const;

  // Enter sends the text, and the parent puts `next` in the box and starts the field again, as the
  // composer does when ↓ walks from a long entry to a shorter one.
  function Restarting({ next }: { next: string }) {
    const [field, setField] = useState({ value: '', resetKey: 0 });
    return (
      <MultilineInput
        {...FIELD}
        value={field.value}
        resetKey={field.resetKey}
        onChange={(value) => setField((current) => ({ ...current, value }))}
        onSubmit={() => setField((current) => ({ value: next, resetKey: current.resetKey + 1 }))}
        keyBindings={{ submit: (key) => key.return }}
      />
    );
  }

  it('paints a new start as a fresh mount of the same value', async () => {
    const next = 'one two three four five';
    const fresh = renderFeature(<MultilineInput {...FIELD} value={next} onChange={() => {}} />);
    await flushEffects();
    const expected = fresh.lastFrame();
    fresh.unmount();

    const ui = renderFeature(<Restarting next={next} />);
    await flushEffects();
    ui.stdin.write('aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk llll');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(ui.lastFrame()).toBe(expected);
    ui.unmount();
  });

  it('takes the first key after a new start that Ctrl+U began, as a fresh mount does', async () => {
    // Ctrl+U empties the box, and the parent starts the field again over a held draft that reads
    // as the text Ctrl+U took.
    function Held() {
      const [field, setField] = useState({ value: 'ab', resetKey: 0 });
      return (
        <Box flexDirection="column">
          <Text>value:{field.value}</Text>
          <MultilineInput
            value={field.value}
            resetKey={field.resetKey}
            onChange={(value) =>
              setField((current) =>
                value === ''
                  ? { value: 'ab', resetKey: current.resetKey + 1 }
                  : { ...current, value },
              )
            }
            showCursor={false}
            rows={1}
            columns={DEFAULT_RENDER_VIEWPORT.cols}
          />
        </Box>
      );
    }
    const ui = renderFeature(<Held />);
    await flushEffects();
    // A frozen clock holds the window that Ctrl+U opens, so the next key arrives inside it.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      ui.stdin.write(CTRL_U);
      await flushEffects();
      ui.stdin.write('x');
      await flushEffects();
      expect(ui.lastFrame()).toContain('value:abx');
    } finally {
      now.mockRestore();
      ui.unmount();
    }
  });
});
