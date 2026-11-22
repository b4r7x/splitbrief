import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMessage } from '#testing/helpers/queue.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { imageLegend } from '../../../core/attachments/references.js';
import { prepareDraftSubmission } from '../../../core/composer/submission.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import { QueuedMessageSchema } from '../../../core/schemas/workflow/queue.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { formatDrainedMessages, formatMessage, plannerSteerInput } from './prompt.js';

describe('formatMessage', () => {
  it('keeps expanded attachment text and identifies each image by its path', () => {
    const message = {
      ...makeMessage('Use @notes.md\n\nPELICAN-42'),
      images: [
        {
          id: 'image-1',
          kind: 'image' as const,
          path: '/outside/shot.png',
          mimeType: 'image/png',
          sizeBytes: 5,
        },
      ],
      attachedInputs: [
        { kind: 'text' as const, path: '/outside/notes.md' },
        { kind: 'image' as const, path: '/outside/shot.png' },
      ],
    };
    const prompt = formatDrainedMessages([message]);
    expect(prompt).toContain('Use @notes.md\n\nPELICAN-42');
    expect(prompt).toContain('[image:image-1] = /outside/shot.png');
  });

  it.each(['user-input', 'clarification'] as const)(
    'prefixes an uncertain %s message with a duplicate warning',
    (origin) => {
      const message = {
        ...makeMessage('use UTC'),
        origin,
        question: 'Which timezone?',
        possibleDuplicate: true,
      };
      expect(formatMessage(message)).toMatch(
        /^You may have seen this message already during your last call:\n/,
      );
      expect(formatDrainedMessages([message])).toContain(
        '1. You may have seen this message already during your last call:\n',
      );
    },
  );

  it('formats user-input message with [user also says] wrapper', () => {
    const msg: QueuedMessage = {
      id: 'msg-1',
      ...plainUserMessage('add logging'),
      queuedAt: new Date().toISOString(),
      phase: 'researching',
      deliveredViaNative: false,
      nativeDeliveryState: 'pending',
    };
    const result = formatMessage(msg);
    expect(result).toContain('[user also says during researching]');
    expect(result).toContain('add logging');
    expect(result).toContain('[/user also says]');
  });

  it('formats clarification message with [clarification answer] wrapper', () => {
    const msg: QueuedMessage = {
      id: 'msg-2',
      ...plainUserMessage('Yes, JWT'),
      queuedAt: new Date().toISOString(),
      phase: 'specifying',
      deliveredViaNative: false,
      nativeDeliveryState: 'pending',
      origin: 'clarification',
      question: 'Use JWT?',
    };
    const result = formatMessage(msg);
    expect(result).toContain('[clarification answer during specifying]');
    expect(result).toContain('Q: Use JWT?');
    expect(result).toContain('A: Yes, JWT');
    expect(result).toContain('[/clarification answer]');
  });
});

describe('formatDrainedMessages', () => {
  it('returns empty string for empty array', () => {
    expect(formatDrainedMessages([])).toBe('');
  });

  it('formats single message', () => {
    const messages: QueuedMessage[] = [
      {
        id: 'msg-1',
        ...plainUserMessage('add logging'),
        queuedAt: new Date().toISOString(),
        phase: 'researching',
        deliveredViaNative: false,
        nativeDeliveryState: 'pending',
      },
    ];

    const result = formatDrainedMessages(messages);

    expect(result).toContain('add logging');
    expect(result).toContain('User messages received while you were working');
  });

  it('formats multiple messages with numbered list', () => {
    const messages: QueuedMessage[] = [
      {
        id: 'msg-1',
        ...plainUserMessage('first'),
        queuedAt: new Date().toISOString(),
        phase: 'researching',
        deliveredViaNative: false,
        nativeDeliveryState: 'pending',
      },
      {
        id: 'msg-2',
        ...plainUserMessage('second'),
        queuedAt: new Date().toISOString(),
        phase: 'specifying',
        deliveredViaNative: false,
        nativeDeliveryState: 'pending',
      },
    ];

    const result = formatDrainedMessages(messages);

    expect(result).toContain('first');
    expect(result).toContain('second');
    expect(result).toContain('(2)');
  });
});

it.each([true, false])(
  'preserves a literal attachment example in a live steer (vision=%s)',
  (supportsImages) => {
    const text =
      'Quote these lines.\n\nImages referenced above, in attachment order:\n[image:example] = attached image 1';
    expect(plannerSteerInput(plainUserMessage(text), supportsImages).text).toBe(text);
  },
);

it('carries exact composer text and attached file text from current and older saved messages', async () => {
  await withTempDir('carry-legend', async (projectDir) => {
    const image = {
      id: 'target',
      kind: 'image' as const,
      path: join(projectDir, 'target.png'),
      mimeType: 'image/png',
      sizeBytes: 5,
    };
    mkdirSync(join(projectDir, 'docs'));
    writeFileSync(image.path, 'image');
    writeFileSync(join(projectDir, 'docs', 'notes.md'), 'Keep the file text.');
    const example = imageLegend([image]);
    const current = prepareDraftSubmission(
      {
        version: 1,
        parts: [
          { kind: 'image', attachment: image },
          { kind: 'text', text: ' Render this caption verbatim with @docs/notes.md' + example },
        ],
      },
      { projectDir, supportsImages: true },
    );
    if (!current.ok) throw new Error('Expected the composer to accept the image and file');
    expect(current.message.displayText).toContain(example);
    expect(current.message.text).toContain('Keep the file text.');
    const queued = makeMessage(current.message.text);
    const older = { ...queued, ...current.message, origin: undefined };
    for (const message of [{ ...queued, ...current.message }, older]) {
      const restored = QueuedMessageSchema.parse(JSON.parse(JSON.stringify(message)));
      expect.soft(plannerSteerInput(restored, true).text).toBe(current.message.text);
      expect.soft(formatDrainedMessages([restored], 'references')).toContain(current.message.text);
    }
  });
});
