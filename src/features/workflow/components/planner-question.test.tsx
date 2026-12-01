import { writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { mountWorkflowScreen } from '#testing/helpers/workflow-screen.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { configStore } from '../../../stores/project/config.js';
import { plainUserMessage, type UserMessageInput } from '../../../core/types/user-input.js';
import type { ClarificationQuestion, PlannerReplyAnswer } from '../../../core/schemas/question.js';
import { attachmentsStore } from '../../../stores/workflow/attachments.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_VIEWPORT, renderFeature, flushEffects } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { questionOptions, questionPromptStore as store } from '../../../stores/prompts/question.js';
import { QUESTION_ANSWER_ROWS } from '../prompt-rows/question.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../lib/terminal/typeahead-grace.js';
import { PlannerQuestion } from './planner-question.js';

const originalForceColor = vi.hoisted(() => {
  const saved = process.env['FORCE_COLOR'];
  process.env['FORCE_COLOR'] = '3';
  return saved;
});

afterAll(() => {
  if (originalForceColor === undefined) delete process.env['FORCE_COLOR'];
  else process.env['FORCE_COLOR'] = originalForceColor;
});

const down = '\u001b[B';
const shiftDown = '\u001b[1;2B';
const home = '\u001b[H';
const end = '\u001b[F';
afterEach(() => {
  store.reset();
  vi.restoreAllMocks();
});

function colorOf(frame: string, text: string): string | undefined {
  const before = frame.split(text)[0];
  return before?.split('\u001B[').at(-1)?.split('m')[0];
}

function colorsOf(frame: string, text: string): string[] {
  return frame
    .split(text)
    .slice(0, -1)
    .map((before) => before.split('\u001B[').at(-1)?.split('m')[0] ?? '');
}

function legendOf(frame: string): string {
  return (
    stripAnsiStyles(frame)
      .split('\n')
      .map((line) =>
        line
          .replace(/^[│┃|]\s*/, '')
          .replace(/\s*[│┃|]$/, '')
          .trim(),
      )
      .find((line) => line.includes('⏎') || line.includes('↑↓') || line.includes('paused')) ?? ''
  );
}

function renderQuestion(width = 80, height = 12) {
  return renderFeature(
    <PlannerQuestion
      width={width}
      height={height}
      disabled={false}
      onAnswer={() => {}}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
  );
}

const sixChoices: ClarificationQuestion = {
  id: 'seat',
  type: 'choice',
  text: 'Which seat?',
  options: ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'],
};

describe('Planner question keys through filtered stdin', () => {
  function mountQuestion(onAnswer: (answer: string) => void, disabled = false) {
    vi.spyOn(Date, 'now').mockReturnValue(1000 + PROMPT_TYPEAHEAD_GRACE_MS);
    return renderFeature(
      <PlannerQuestion
        width={80}
        height={12}
        disabled={disabled}
        onAnswer={onAnswer}
        onCompose={() => {}}
        onDecide={() => {}}
        onPrevious={() => {}}
      />,
    );
  }

  it.each([
    ['LF (legacy Ctrl+J)', ['\n'], '', '', '\n'],
    ['two LF in one write', ['\n\n'], '', '', '\n\n'],
    ['two LF in separate writes', ['\n', '\n'], '', '', '\n\n'],
    ['three LF in one write', ['\n\n\n'], '', '', '\n\n\n'],
    ['encoded Ctrl+J', ['\x1b[106;5u'], '', '', '\n'],
    ['Option+Enter', ['\x1b\r'], '', '', '\n'],
    ['encoded Shift+Enter', ['\x1b[13;2u'], '', '', '\n'],
    ['backslash + CR', ['\r'], '\\', '', '\n'],
    ['two backslashes + CR', ['\r'], '\\\\', '\\', '\n'],
  ] as const)(
    'inserts %s at the caret without submitting the planner write field',
    async (_encoding, writes, typed, kept, breaks) => {
      vi.spyOn(Date, 'now').mockReturnValue(1000);
      store.setQuestions([{ id: 'scope', type: 'input', text: 'Which files?' }]);
      const onAnswer = vi.fn();
      const ui = mountQuestion(onAnswer);
      try {
        await flushEffects();
        ui.stdin.write(`ab${typed}cd`);
        await flushEffects();
        ui.stdin.write('\x1b[D\x1b[D');
        await flushEffects();
        for (const bytes of writes) {
          ui.stdin.write(bytes);
          await flushEffects();
        }
        expect(onAnswer).not.toHaveBeenCalled();
        const expected = `ab${kept}${breaks}cd`;
        expect(store.get().drafts[0]?.text).toBe(expected);

        ui.stdin.write('\r');
        await flushEffects();
        expect(onAnswer).toHaveBeenCalledExactlyOnceWith(expected);
      } finally {
        ui.unmount();
      }
    },
  );

  it('Enter selects a focused question row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    store.setQuestions([sixChoices]);
    const onAnswer = vi.fn();
    const ui = mountQuestion(onAnswer);
    try {
      await flushEffects();
      ui.stdin.write('\r');
      await flushEffects();
      expect(onAnswer).toHaveBeenCalledExactlyOnceWith('First');
    } finally {
      ui.unmount();
    }
  });

  it('keeps a disabled planner write field from editing or sending', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    store.setQuestions([{ id: 'scope', type: 'input', text: 'Which files?' }]);
    store.setFocus('answer', 'ab\\');
    const onAnswer = vi.fn();
    const ui = mountQuestion(onAnswer, true);
    try {
      await flushEffects();
      for (const input of ['cd', '\n', '\n\n', '\x1b\r', '\r']) {
        ui.stdin.write(input);
        await flushEffects();
      }
      expect(store.get().drafts[0]?.text).toBe('ab\\');
      expect(onAnswer).not.toHaveBeenCalled();
    } finally {
      ui.unmount();
    }
  });
});

function markLines(frame: string): string[] {
  return stripAnsiStyles(frame)
    .split('\n')
    .filter((line) => line.includes('↑ more') || line.includes('↓ more'));
}

it('guards typeahead and reads rapid navigation synchronously before confirming', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const onAnswer = vi.fn();
  const ui = renderFeature(
    <PlannerQuestion
      width={60}
      height={12}
      disabled={false}
      onAnswer={onAnswer}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
    DEFAULT_RENDER_VIEWPORT,
    { inputTurns: false },
  );
  await flushEffects();
  ui.stdin.write('\r');
  await flushEffects();
  expect(onAnswer).not.toHaveBeenCalled();
  now += 200;
  ui.stdin.write(down);
  ui.stdin.write('\r');
  await flushEffects();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Builder');
  ui.unmount();
});

it.each([
  [
    'after the options and the own answer',
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    3,
  ],
  [
    'above the answer field of a question with no options',
    { id: 'name', type: 'input', text: 'Which name?' },
    0,
  ],
] as const satisfies readonly (readonly [string, ClarificationQuestion, number])[])(
  'offers Decide for me %s',
  async (_where, question, presses) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store.setQuestions([question]);
    if (presses === 0) store.setFocus('menu');
    const onDecide = vi.fn();
    const onAnswer = vi.fn();
    const ui = renderFeature(
      <PlannerQuestion
        width={60}
        height={12}
        disabled={false}
        onAnswer={onAnswer}
        onCompose={() => {}}
        onDecide={onDecide}
        onPrevious={() => {}}
      />,
    );
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('Decide for me');
    now += 200;
    for (let press = 0; press < presses; press++) ui.stdin.write(down);
    ui.stdin.write('\r');
    await flushEffects();
    expect(onDecide).toHaveBeenCalledOnce();
    expect(onAnswer).not.toHaveBeenCalled();
    ui.unmount();
  },
);

it('leaves the answer selection and focus on shift+down, the transcript scroll key', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const onAnswer = vi.fn();
  const ui = renderFeature(
    <PlannerQuestion
      width={60}
      height={12}
      disabled={false}
      onAnswer={onAnswer}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
  );
  await flushEffects();
  now += 200;
  for (let press = 0; press < 4; press++) ui.stdin.write(shiftDown);
  await flushEffects();
  expect(store.get().focus).toBe('menu');
  ui.stdin.write('\r');
  await flushEffects();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Planner');
  ui.unmount();
});

it('pages through an option taller than the panel without changing its selection', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    {
      id: 'long',
      type: 'choice',
      text: 'Choose scope',
      options: [Array.from({ length: 40 }, (_, i) => `Line ${i}`).join('\n') + '\nEND OF OPTION'],
    },
  ]);
  const ui = renderFeature(
    <PlannerQuestion
      width={60}
      height={12}
      disabled={false}
      onAnswer={() => {}}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
  );
  await flushEffects();
  now += 200;
  const seen: string[] = [];
  for (let i = 0; i < 10; i++) {
    seen.push(stripAnsiStyles(ui.lastFrame()));
    ui.stdin.write('\u001b[6~');
    await flushEffects();
  }
  expect(seen.join('\n')).toContain('END OF OPTION');
  for (let i = 0; i < 40; i++) expect(seen.join('\n')).toContain(`Line ${i}`);
  expect(store.get().drafts[0]?.selected).toBe(0);
  ui.unmount();
});

it('yields keyboard ownership when disabled and preserves selection on resize', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    {
      id: 'seat',
      type: 'choice',
      text: 'Which seat?',
      options: ['Planner', 'Builder'],
      default: 'Builder',
    },
  ]);
  const onAnswer = vi.fn();
  const props = {
    height: 12,
    onAnswer,
    onCompose: () => {},
    onDecide: () => {},
    onPrevious: () => {},
  };
  const ui = renderFeature(<PlannerQuestion {...props} width={80} disabled />);
  await flushEffects();
  now += 200;
  ui.stdin.write('\u001b[A');
  ui.stdin.write('\r');
  await flushEffects();
  expect(onAnswer).not.toHaveBeenCalled();
  ui.rerender(<PlannerQuestion {...props} width={60} disabled={false} />);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame())).toMatch(/Builder +default/);
  ui.stdin.write('\r');
  await flushEffects();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Builder');
  ui.unmount();
});

it('sanitizes controls and secrets in structured content', () => {
  store.setQuestions([
    {
      id: 'safe',
      type: 'choice',
      text: 'Choose\u001b]52;c;clipboard\u0007 scope',
      options: ['token=abcdefghijklmnopqrstuvwxyz1234567890abcdef'],
    },
  ]);
  const ui = renderFeature(
    <PlannerQuestion
      width={80}
      height={12}
      disabled
      onAnswer={() => {}}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
  );
  const frame = stripAnsiStyles(ui.lastFrame());
  expect(frame).toContain('Choose scope');
  expect(frame).toContain('token=***REDACTED***');
  expect(frame).not.toContain('clipboard');
  expect(frame).not.toContain('abcdefghijklmnopqrstuvwxyz');
  ui.unmount();
});

it('marks the last wrapped line of the default option once, even when its label ends in default', async () => {
  store.setQuestions([
    {
      id: 'cleanup',
      type: 'choice',
      text: 'Scope?',
      options: ['Keep the default'],
      default: 'Keep the default',
    },
  ]);
  const ui = renderQuestion(21, 12);
  await flushEffects();
  const frame = ui.lastFrame() ?? '';
  const dim = colorsOf(frame, 'Question 1 of 1').at(0);
  const after = frame.slice(frame.indexOf('Keep the'));

  expect(dim).toBeDefined();
  expect(after).toContain('default');
  expect(colorsOf(after, 'default').filter((color) => color === dim)).toHaveLength(1);
  ui.unmount();
});

it('reserves the default marker where the label already fills its last row', async () => {
  store.setQuestions([
    {
      id: 'narrow',
      type: 'choice',
      text: 'Scope?',
      options: ['123456789012345'],
      default: '123456789012345',
    },
  ]);
  const ui = renderQuestion(21, 12);
  await flushEffects();
  const frame = ui.lastFrame() ?? '';
  const dim = colorsOf(frame, 'Question 1 of 1').at(0);

  expect(dim).toBeDefined();
  const plain = stripAnsiStyles(frame).replace(/[^a-z0-9]/giu, '');
  expect(plain).toContain('123456789012345');
  expect(plain).toContain('123456789012345default');
  expect(colorsOf(frame, 'default').filter((color) => color === dim)).toHaveLength(1);
  ui.unmount();
});

it('drops whole legend keys instead of wrapping them on a narrow panel', async () => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const ui = renderQuestion(21, 12);
  await flushEffects();

  expect(legendOf(ui.lastFrame() ?? '')).toBe('↑↓ select');
  ui.unmount();
});

it('teaches select, next and write while the menu owns the keyboard', async () => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    { id: 'scope', type: 'choice', text: 'Scope?', options: ['Small', 'Large'] },
  ]);
  const ui = renderQuestion();
  await flushEffects();

  expect(legendOf(ui.lastFrame() ?? '')).toBe('↑↓ select · ⏎ next · esc type a reply · tab write');

  store.answer(plainUserMessage('Planner'));
  await flushEffects();
  expect(legendOf(ui.lastFrame() ?? '')).toContain('⏎ send answers');
  ui.unmount();
});

it('teaches the way up to Decide for me when the first question has no options', async () => {
  store.setQuestions([
    { id: 'note', type: 'input', text: 'Anything to add?' },
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const ui = renderQuestion();
  await flushEffects();

  expect(legendOf(ui.lastFrame() ?? '')).toBe(
    '⏎ next · ↑/tab menu · esc type a reply · ↓ instruction',
  );
  ui.unmount();
});

it('splits the writing keys between the instruction and the options once choices exist', async () => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    { id: 'scope', type: 'choice', text: 'Scope?', options: ['Small', 'Large'] },
  ]);
  store.setFocus('answer');
  const ui = renderQuestion();
  await flushEffects();

  expect(legendOf(ui.lastFrame() ?? '')).toBe(
    '⏎ next · ↑/tab menu · esc type a reply · ↓ instruction',
  );
  ui.unmount();
});

it.each<[string, ClarificationQuestion]>([
  ['choice', { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] }],
  ['confirm', { id: 'ready', type: 'confirm', text: 'Proceed?', default: true }],
  [
    'free-text with a default',
    { id: 'files', type: 'input', text: 'Which files?', default: 'src/' },
  ],
])(
  'teaches the same keys on the rows and in the field of a %s question',
  async (_kind, question) => {
    store.setQuestions([question]);
    const ui = renderQuestion();
    await flushEffects();
    expect(legendOf(ui.lastFrame() ?? '')).toBe(
      '↑↓ select · ⏎ send answers · esc type a reply · tab write',
    );

    store.setFocus('answer');
    await flushEffects();
    expect(legendOf(ui.lastFrame() ?? '')).toBe(
      '⏎ send answers · ↑/tab menu · esc type a reply · ↓ instruction',
    );
    ui.unmount();
  },
);

it.each([120, 80, 60])(
  'names tab and esc on the paused panel in the words of the rows, %i columns wide',
  async (width) => {
    store.setQuestions([
      { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    ]);
    store.setFocus('composer');
    const ui = renderQuestion(width);
    await flushEffects();
    expect(legendOf(ui.lastFrame() ?? '')).toBe(
      'Questions paused · tab to return · esc type a reply',
    );
    ui.unmount();
  },
);

it('paints the navigation rows dim until they are highlighted', async () => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    { id: 'scope', type: 'choice', text: 'Scope?', options: ['Small', 'Large'] },
  ]);
  const ui = renderQuestion();
  await flushEffects();
  store.answer(plainUserMessage('Planner'));
  await flushEffects();
  const frame = ui.lastFrame() ?? '';

  expect(colorOf(frame, 'Previous question')).toBeDefined();
  expect(colorOf(frame, 'Previous question')).toBe(colorOf(frame, 'Write your own answer…'));
  expect(colorOf(frame, 'Previous question')).not.toBe(colorOf(frame, 'Large'));
  ui.unmount();
});

it('prepares panel answers once and preserves the batch, draft and images after refusal', async () => {
  resetAllStores();
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const projectDir = createTempDir('panel-project');
  const outside = createTempDir('panel-outside');
  const path = join(outside, 'context.txt');
  writeFileSync(path, 'attached body');
  const delivered = vi.fn<(reply: UserMessageInput | PlannerReplyAnswer | undefined) => void>();
  const ui = mountWorkflowScreen({
    projectDir,
    deps: {
      runWorkflow: async (opts) => {
        void opts.callbacks
          .onPlannerReply?.({
            call: 'research',
            text: '',
            questions: [
              { id: 'q1', type: 'input', text: 'Which file?' },
              { id: 'q2', type: 'input', text: 'Any more?' },
            ],
            answers: [],
            answered: false,
          })
          .then(delivered);
        return new Promise(() => {});
      },
    },
  });
  try {
    await flushEffects();
    await vi.waitFor(() => expect(store.get().questions).toHaveLength(2));
    now += 200;
    store.setFocus('answer', `use @${path}`);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(store.get().index).toBe(1);
    expect(store.get().answers[0]).toEqual({
      text: `use @${path}\n\n--- @${path} ---\nattached body`,
      displayText: `use @${path}`,
      images: [],
      attachedInputs: [{ kind: 'text', path: realpathSync(path) }],
    });
    const pending = {
      id: 'pending',
      kind: 'image' as const,
      path: '/outside/pending.png',
      mimeType: 'image/png' as const,
      sizeBytes: 1,
    };
    attachmentsStore.replacePendingImages([pending]);
    store.setFocus('answer', 'use @/definitely-missing/context.txt');
    await flushEffects();
    const previous = store.get();
    ui.stdin.write('\r');
    await flushEffects();
    expect(store.get()).toBe(previous);
    expect(attachmentsStore.peek()).toEqual([pending]);
    expect(delivered).not.toHaveBeenCalled();
    expect(feedbackStore.get()).toEqual({
      message: 'Cannot send: file not found. Check the path and try again. File: context.txt.',
      severity: 'warning',
    });
    expect(stripAnsiStyles(ui.lastFrame())).toContain('Cannot send');
    const imagePath = join(outside, 'image.png');
    writeFileSync(imagePath, 'png');
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'agent', command: 'no-vision-planner' } }),
    });
    store.setFocus('answer', `look @${imagePath}`);
    await flushEffects();
    const beforeNoVision = store.get();
    ui.stdin.write('\r');
    await flushEffects();
    expect(store.get()).toBe(beforeNoVision);
    expect(attachmentsStore.peek()).toEqual([pending]);
    expect(feedbackStore.get().message).toContain('cannot see images');
    expect(delivered).not.toHaveBeenCalled();
    writeFileSync(path, 'changed body');
    store.setFocus('answer', 'done');
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
    expect(delivered.mock.calls[0]?.[0]).toEqual({
      message: {
        text: `1. Which file?\nuse @${path}\n\n--- @${path} ---\nattached body\n\n2. Any more?\ndone`,
        displayText: `1. Which file?\nuse @${path}\n\n2. Any more?\ndone`,
        images: [],
        attachedInputs: [{ kind: 'text', path: realpathSync(path) }],
      },
      qa: [
        {
          question: 'Which file?',
          answer: `use @${path}`,
          expandedAnswer: `use @${path}\n\n--- @${path} ---\nattached body`,
        },
        { question: 'Any more?', answer: 'done' },
      ],
    });
  } finally {
    ui.unmount();
    resetAllStores();
    cleanupTempDir(projectDir);
    cleanupTempDir(outside);
  }
});

it('parks accumulated answer images in question order after successful preparation', async () => {
  resetAllStores();
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const projectDir = createTempDir('panel-images');
  const firstPath = join(projectDir, 'first.png');
  const secondPath = join(projectDir, 'second.png');
  writeFileSync(firstPath, 'first');
  writeFileSync(secondPath, 'second');
  const delivered = vi.fn<(reply: UserMessageInput | PlannerReplyAnswer | undefined) => void>();
  const ui = mountWorkflowScreen({
    projectDir,
    deps: {
      runWorkflow: async (opts) => {
        void opts.callbacks
          .onPlannerReply?.({
            call: 'research',
            text: '',
            questions: [
              { id: 'first', type: 'input', text: 'First?' },
              { id: 'second', type: 'input', text: 'Second?' },
            ],
            answers: [],
            answered: false,
          })
          .then(delivered);
        return new Promise(() => {});
      },
    },
  });
  try {
    await vi.waitFor(() => expect(store.get().questions).toHaveLength(2));
    configStore.__testReset({
      projectDir,
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });
    now += 200;
    store.setFocus('answer', `look @${firstPath}`);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    expect(store.get().index).toBe(1);
    const firstImages = store.get().answers.flatMap((answer) => answer.images);
    expect(attachmentsStore.peek()).toEqual(firstImages);
    expect(firstImages.map((image) => image.path)).toEqual([realpathSync(firstPath)]);
    store.setFocus('answer', `and @${secondPath}`);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledOnce());
    const answer = delivered.mock.calls[0]?.[0];
    if (answer === undefined || !('message' in answer)) throw new Error('expected batch');
    expect(answer.message.images.map((image) => image.path)).toEqual([
      realpathSync(firstPath),
      realpathSync(secondPath),
    ]);
    expect(answer.message.images[0]).toEqual(firstImages[0]);
    expect(answer.message.attachedInputs).toEqual([
      { kind: 'image', path: realpathSync(firstPath) },
      { kind: 'image', path: realpathSync(secondPath) },
    ]);
    expect(attachmentsStore.peek()).toEqual(answer.message.images);
  } finally {
    ui.unmount();
    resetAllStores();
    cleanupTempDir(projectDir);
  }
});

it.each<[ClarificationQuestion, string]>([
  [{ id: 'cache', type: 'input', text: 'Which cache key must the repair preserve?' }, ''],
  [
    { id: 'cache', type: 'input', text: 'Which cache key must the repair preserve?' },
    'src/cache.ts',
  ],
  [{ id: 'consult-store', type: 'input', text: 'Which store?' }, ''],
  [{ id: 'consult-store', type: 'input', text: 'Which store?' }, 'src/cache.ts'],
])(
  'moves up to Decide for me on ↑ and keeps the draft of a question with no options',
  async (question, draft) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store.setQuestions([question]);
    const ui = renderQuestion();
    await flushEffects();
    now += 200;
    if (draft !== '') {
      ui.stdin.write(draft);
      await flushEffects();
    }
    ui.stdin.write('\u001b[A');
    await flushEffects();
    expect(store.get().focus).toBe('menu');
    expect(store.get().drafts[0]?.text).toBe(draft);
    ui.unmount();
  },
);

it('moves focus to the composer on ↓ in a question with no rows', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'cache', type: 'input', text: 'Which cache key must the repair preserve?' },
  ]);
  const ui = renderQuestion();
  await flushEffects();
  now += 200;
  ui.stdin.write('\u001b[B');
  await flushEffects();
  expect(store.get().focus).toBe('composer');
  ui.unmount();
});

it('moves focus from the answer field to the menu on ↑ in a choice question', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  store.setFocus('answer');
  const ui = renderQuestion();
  await flushEffects();
  now += 200;
  ui.stdin.write('\u001b[A');
  await flushEffects();
  expect(store.get().focus).toBe('menu');
  ui.unmount();
});

it.each<ClarificationQuestion>([
  {
    id: 'goal',
    type: 'choice',
    text: 'What is the refactor goal?',
    options: ['Simplify', 'Fix a bug', 'Cleanup'],
  },
  {
    id: 'target',
    type: 'input',
    text: 'Which module should change?',
    default: 'src/features/workflow',
  },
])('keeps the question text in view while writing an answer on a short panel', async (question) => {
  store.setQuestions([question]);
  store.select(questionOptions(question).length);
  store.setFocus('answer');
  const ui = renderQuestion(60, 9);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame())).toContain(question.text);
  store.setFocus('menu');
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame())).toContain('Write your own answer…');
  ui.unmount();
});

it('shows the answer field only in a box taller than it', async () => {
  store.setQuestions([{ id: 'target', type: 'input', text: 'Which module should change?' }]);
  store.setFocus('menu');
  const shortBox = renderQuestion(80, QUESTION_ANSWER_ROWS);
  await flushEffects();
  expect(stripAnsiStyles(shortBox.lastFrame())).not.toContain('›');
  shortBox.unmount();

  const tallBox = renderQuestion(80, QUESTION_ANSWER_ROWS + 1);
  await flushEffects();
  expect(stripAnsiStyles(tallBox.lastFrame())).toContain('›');
  tallBox.unmount();
});

it('starts an unframed row on the composer text column', async () => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const ui = renderQuestion(80, 3);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame()).split('\n')[0]).toMatch(/^ {2}\S/);
  ui.unmount();
});

it.each([
  {
    height: 3,
    question: { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
    legend: '↑↓ select · ⏎ send answers · esc type a reply · tab write',
  },
  {
    height: 5,
    question: { id: 'note', type: 'input', text: 'Anything to add?' },
    legend: '⏎ send answers · ↑/tab menu · esc type a reply · ↓ instruction',
  },
] satisfies { height: number; question: ClarificationQuestion; legend: string }[])(
  'gives the keys the last row of an unframed $question.type panel of $height rows',
  async ({ height, question, legend }) => {
    store.setQuestions([question]);
    const ui = renderQuestion(80, height);
    await flushEffects();
    const lines = stripAnsiStyles(ui.lastFrame() ?? '')
      .split('\n')
      .map((line) => line.trim());
    expect(lines).toHaveLength(height);
    expect(lines[0]).toMatch(/^Question 1 of 1 · /u);
    expect(lines.at(-1)).toBe(legend);
    ui.unmount();
  },
);

it('leaves half of a one-row panel to the question beside a long option', async () => {
  store.setQuestions([
    {
      id: 'seat',
      type: 'choice',
      text: 'Which seat performs the review?',
      options: ['A very long option that fills the whole row of the panel before it wraps once'],
    },
  ]);
  const ui = renderQuestion(80, 1);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame())).toMatch(
    /A very long option.*… · ↑ more · ↓ more · Which seat/,
  );
  ui.unmount();
});

it('keeps a long option beside the mark in a one-row panel', async () => {
  store.setQuestions([
    {
      id: 'seat',
      type: 'choice',
      text: 'Which seat performs the per-slice review?',
      options: [
        'Reviewer/planner seat (review-only tool, per existing split-review design)',
        'Implementer seat reviewing its own diff slices',
      ],
      default: 'Reviewer/planner seat (review-only tool, per existing split-review design)',
    },
  ]);
  const ui = renderQuestion(80, 1);
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  expect(frame).toContain('Reviewer/planner seat');
  expect(frame).toContain('↑ more · ↓ more · Which seat');
  ui.unmount();
});

it('keeps the mark beside a long default option in a one-row panel 60 columns wide', async () => {
  store.setQuestions([
    {
      id: 'seat',
      type: 'choice',
      text: 'Which seat performs the review?',
      options: ['Reviewer/planner seat (review-only tool)', 'Implementer seat'],
      default: 'Reviewer/planner seat (review-only tool)',
    },
  ]);
  const ui = renderQuestion(60, 1);
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('default · ↑ more · ↓ more');
  ui.unmount();
});

it('shows the whole question beside the mark at the top of a one-row panel', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const text = 'Which file or module do you want refactored?';
  const asked = `${text} · ↓ more`;
  const endsWithAsked = (frame: string): boolean =>
    stripAnsiStyles(frame)
      .split('\n')
      .map((line) => line.trimEnd())
      .some((line) => line.endsWith(asked));

  store.setQuestions([{ id: 'target', type: 'input', text }]);
  const field = renderQuestion(80, 2);
  await flushEffects();
  expect(endsWithAsked(field.lastFrame() ?? '')).toBe(true);
  field.unmount();

  store.setQuestions([{ ...sixChoices, text }]);
  const list = renderQuestion(80, 1);
  await flushEffects();
  now += 200;
  list.stdin.write(home);
  await flushEffects();
  expect(endsWithAsked(list.lastFrame() ?? '')).toBe(true);
  list.unmount();
});

it.each([1, 2, 3, 4, 5])('says the list goes on in a panel of %i rows', async (height) => {
  for (const width of [80, 60]) {
    store.setQuestions([sixChoices]);
    const ui = renderQuestion(width, height);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const marks = markLines(frame);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toContain('↑ more');
    expect(marks[0]).toContain('↓ more');
    expect(frame).toContain('First');
    ui.unmount();
  }
});

it.each([1, 2, 3, 4, 5])(
  'says only what lies below at the top of a panel of %i rows',
  async (height) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const width of [80, 60]) {
      store.setQuestions([sixChoices]);
      const ui = renderQuestion(width, height);
      await flushEffects();
      now += 200;
      ui.stdin.write(home);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      const marks = markLines(frame);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toContain('↓ more');
      expect(marks[0]).not.toContain('↑ more');
      expect(frame.match(/Which seat\?/gu)).toHaveLength(1);
      ui.unmount();
    }
  },
);

it.each([1, 2, 3, 4, 5])(
  'says only what lies above at the end of a panel of %i rows',
  async (height) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const width of [80, 60]) {
      store.setQuestions([sixChoices]);
      const ui = renderQuestion(width, height);
      await flushEffects();
      now += 200;
      ui.stdin.write(end);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      const marks = markLines(frame);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toContain('↑ more');
      expect(marks[0]).not.toContain('↓ more');
      expect(frame).toContain('Decide for me');
      ui.unmount();
    }
  },
);

it.each([1, 2, 3, 4, 5])('moves the mark with ↓ in a panel of %i rows', async (height) => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  for (const width of [80, 60]) {
    store.setQuestions([sixChoices]);
    const ui = renderQuestion(width, height);
    await flushEffects();
    now += 200;
    ui.stdin.write(home);
    await flushEffects();
    ui.stdin.write(down);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const marks = markLines(frame);
    expect(store.get().drafts[0]?.selected).toBe(1);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toContain('↑ more');
    expect(marks[0]).toContain('↓ more');
    expect(frame).toContain('Second');
    ui.unmount();
  }
});

it.each([
  [3, 'Fourth'],
  [5, 'Sixth'],
] as const)('keeps both ways marked after %i ↓ presses', async (presses, label) => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  for (const height of [1, 2, 3, 4, 5]) {
    for (const width of [80, 60]) {
      store.setQuestions([sixChoices]);
      const ui = renderQuestion(width, height);
      await flushEffects();
      now += 200;
      for (let press = 0; press < presses; press++) ui.stdin.write(down);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      const marks = markLines(frame);
      expect(store.get().drafts[0]?.selected).toBe(presses);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toContain('↑ more');
      expect(marks[0]).toContain('↓ more');
      expect(frame).toContain(label);
      ui.unmount();
    }
  }
});

it.each([80, 60])('leaves a fitting list without a mark, %i columns wide', async (width) => {
  store.setQuestions([
    { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
  ]);
  const ui = renderQuestion(width, 12);
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  expect(markLines(frame)).toHaveLength(0);
  expect(frame).not.toContain('pgup/pgdn scroll');
  ui.unmount();
});

it.each([80, 60])(
  'keeps the six-choice mark on its own row in a panel of 6 rows, %i columns wide',
  async (width) => {
    store.setQuestions([sixChoices]);
    const ui = renderQuestion(width, 6);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const marks = markLines(frame);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toContain('↑ more');
    expect(marks[0]).toContain('↓ more');
    expect(marks[0]).toContain('pgup/pgdn scroll');
    expect(frame).toContain('Question 1 of 1 · Which seat?');
    ui.unmount();
  },
);

it.each([
  { state: 'starts', keys: [home], focus: 'menu', mark: '↓ more · pgdn scroll' },
  { state: 'ends', keys: [end], focus: 'menu', mark: '↑ more · pgup scroll' },
  { state: 'waits behind the composer', keys: [], focus: 'composer', mark: '↓ more' },
] as const)('names only the page keys that move the list when it $state', async (row) => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([sixChoices]);
  const ui = renderQuestion(80, 6);
  await flushEffects();
  now += 200;
  for (const key of row.keys) {
    ui.stdin.write(key);
    await flushEffects();
  }
  if (row.focus === 'composer') {
    ui.stdin.write(home);
    await flushEffects();
    store.setFocus('composer');
    await flushEffects();
  }
  const marks = markLines(ui.lastFrame() ?? '').map((line) =>
    line.replace(/^[│┃|]\s*/u, '').replace(/\s*[│┃|]$/u, ''),
  );
  expect(marks).toHaveLength(1);
  expect(marks[0]).toBe(row.mark);
  ui.unmount();
});

it.each([1, 2, 3])(
  'keeps the mark beside a question wrapping to two rows in a panel of %i rows',
  async (height) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const width of [80, 60]) {
      store.setQuestions([
        {
          id: 'cache',
          type: 'choice',
          text: 'Which cache key must the repair preserve across a restart of the whole workflow?',
          options: ['First', 'Second'],
        },
      ]);
      const ui = renderQuestion(width, height);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      const marks = markLines(frame);
      expect(marks).toHaveLength(1);
      expect(marks[0]).toContain('↑ more');
      expect(marks[0]).toContain('↓ more');
      expect(marks[0]).toContain('Which cache key');
      now += 200;
      ui.stdin.write(home);
      await flushEffects();
      const atHome = stripAnsiStyles(ui.lastFrame() ?? '');
      const homeMarks = markLines(atHome);
      expect(homeMarks).toHaveLength(1);
      expect(homeMarks[0]).toContain('↓ more');
      expect(homeMarks[0]).not.toContain('↑ more');
      expect(atHome).toContain('Which cache key');
      ui.unmount();
    }
  },
);

it.each([1, 2, 3, 4, 5])(
  'keeps a free-text question over its answer field at %i rows',
  async (height) => {
    const questions: readonly (readonly [ClarificationQuestion, string])[] = [
      [{ id: 'name', type: 'input', text: 'Which name?' }, 'Which name?'],
      [
        {
          id: 'cache',
          type: 'input',
          text: 'Which cache key must the repair preserve across a restart of the whole workflow?',
        },
        'Which cache',
      ],
      [
        { id: 'seat', type: 'choice', text: 'Which seat?', options: ['Planner', 'Builder'] },
        'Which seat?',
      ],
    ];
    for (const width of [80, 60]) {
      for (const [question, start] of questions) {
        store.setQuestions([question]);
        store.setFocus('answer');
        const ui = renderQuestion(width, height);
        await flushEffects();
        const frame = stripAnsiStyles(ui.lastFrame() ?? '');
        expect(frame).toContain('›');
        expect(frame).toContain(start);
        ui.unmount();
      }
    }
  },
);

it.each([1, 2, 3])(
  'keeps the mark beside a wrapping free-text question over its answer field at %i rows',
  async (height) => {
    for (const width of [80, 60]) {
      store.setQuestions([
        {
          id: 'cache',
          type: 'input',
          text: 'Which cache key must the repair preserve across a restart of the whole workflow?',
        },
      ]);
      const ui = renderQuestion(width, height);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toContain('›');
      expect(frame).toContain('Which cache');
      expect(frame).toContain('↓ more');
      ui.unmount();
    }
  },
);

it.each([1, 3])(
  'submits a typed answer while keeping the question visible in %i rows',
  async (height) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store.setQuestions([{ id: 'name', type: 'input', text: 'Which name?' }]);
    const onAnswer = vi.fn();
    const ui = renderFeature(
      <PlannerQuestion
        width={80}
        height={height}
        disabled={false}
        onAnswer={onAnswer}
        onCompose={() => {}}
        onDecide={() => {}}
        onPrevious={() => {}}
      />,
    );
    await flushEffects();
    now += 200;
    ui.stdin.write('Ada');
    await flushEffects();
    const typed = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(typed).toContain('›');
    expect(typed).toContain('Which name?');
    expect(typed).toContain('Ada');
    ui.stdin.write('\r');
    await flushEffects();
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('Ada');
    ui.unmount();
  },
);

it('keeps the answer draft when resized from three rows to one', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'cache', type: 'input', text: 'Which cache key must the repair preserve?' },
  ]);
  const props = {
    width: 80,
    disabled: false,
    onAnswer: () => {},
    onCompose: () => {},
    onDecide: () => {},
    onPrevious: () => {},
  };
  const ui = renderFeature(<PlannerQuestion {...props} height={3} />);
  await flushEffects();
  now += 200;
  ui.stdin.write('src/cache.ts');
  await flushEffects();
  expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('src/cache.ts');

  ui.rerender(<PlannerQuestion {...props} height={1} />);
  await flushEffects();
  const frame = stripAnsiStyles(ui.lastFrame() ?? '');
  expect(frame).toContain('src/cache.ts');
  expect(frame).toContain('Which cache key');
  expect(store.get().drafts[0]?.text).toBe('src/cache.ts');
  ui.unmount();
});

it.each([80, 60])(
  'keeps the end of a long draft in view in a one-row panel, %i columns wide',
  async (width) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store.setQuestions([
      { id: 'cache', type: 'input', text: 'Which cache key must the repair preserve?' },
    ]);
    const ui = renderQuestion(width, 1);
    await flushEffects();
    now += 200;
    ui.stdin.write('src/engine/orchestrator/recovery/builders/issue.ts');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('issue.ts');
    ui.unmount();
  },
);

it.each([80, 60])(
  'keeps the question next to an empty answer in a one-row panel, %i columns wide',
  async (width) => {
    store.setQuestions([
      { id: 'q1', type: 'input', text: 'Which file or module do you want refactored?' },
    ]);
    const ui = renderQuestion(width, 1);
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const row = frame.split('\n').find((line) => line.includes('›') && line.includes('· ↓ more'));
    expect(row, frame).toBeDefined();
    const asked = row ?? '';
    const between = asked.slice(asked.indexOf('› ') + 2, asked.indexOf('· ↓ more'));
    expect(between.length, frame).toBeLessThanOrEqual(2);
    if (width === 80) expect(frame).toContain('Which file or module do you want refactored?');
    ui.unmount();
  },
);

it.each([
  [80, '· ↓ more · Which file or module do'],
  [60, '· ↓ more · Which file'],
] as const)(
  'keeps half of a one-row panel for the question beside a long draft, %i columns wide',
  async (width, question) => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store.setQuestions([
      { id: 'q1', type: 'input', text: 'Which file or module do you want refactored?' },
    ]);
    const ui = renderQuestion(width, 1);
    await flushEffects();
    now += 200;
    ui.stdin.write('src/features/workflow/conversation-rows/event-rows/visibility.ts');
    await flushEffects();
    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    const row = frame.split('\n').find((line) => line.includes('›') && line.includes('· ↓ more'));
    expect(row, frame).toBeDefined();
    const asked = row ?? '';
    const answer = asked.slice(asked.indexOf('› ') + 2, asked.indexOf('· ↓ more'));
    expect(answer.length, frame).toBe(Math.ceil((width - 4) / 2) + 1);
    expect(frame).toContain(question);
    ui.unmount();
  },
);

it('puts the keys typed right after the next question opens at the end of its draft', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  store.setQuestions([
    { id: 'q1', type: 'input', text: 'Which file?' },
    { id: 'q2', type: 'input', text: 'Which test?' },
  ]);
  store.answer(plainUserMessage('first'));
  store.setFocus('answer', 'hello');
  store.previous();
  const ui = renderFeature(
    <PlannerQuestion
      width={80}
      height={12}
      disabled={false}
      onAnswer={(text) => store.answer(plainUserMessage(text))}
      onCompose={() => {}}
      onDecide={() => {}}
      onPrevious={() => {}}
    />,
  );
  await flushEffects();
  now += 200;
  ui.stdin.write('a');
  await flushEffects();
  // Ink writes each frame inside its commit. A key written in a microtask of that write is read
  // right after the commit, before any later task: the first moment a terminal can deliver it.
  let fired = 0;
  const push = ui.frames.push.bind(ui.frames);
  ui.frames.push = (...frames: string[]) => {
    if (fired === 0 && frames.every((frame) => frame.includes('Which test?'))) {
      fired += 1;
      queueMicrotask(() => ui.stdin.write('y'));
    }
    return push(...frames);
  };
  ui.stdin.write('\r');
  await flushEffects();
  ui.stdin.write('z');
  await flushEffects();
  expect(fired).toBe(1);
  expect(store.get().index).toBe(1);
  expect(store.get().drafts.map((draft) => draft.text)).toEqual(['a', 'helloyz']);
  ui.unmount();
});
