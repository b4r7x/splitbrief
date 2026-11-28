import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markdownConversationRows } from '#testing/helpers/event-rows.js';
import { defaultTheme } from '../../../../components/theme.js';
import { configStore } from '../../../../stores/project/config.js';
import { workflowMarkdownConversationSegments } from './conversation-segments.js';
import { workflowMarkdownRenderSegments } from './review-segments.js';

describe('file path links on wrapped transcript lines', () => {
  beforeEach(() => configStore.__testReset({ projectDir: '/repo' }));
  afterEach(() => configStore.__testReset());

  const links = (text: string, width: number) =>
    markdownConversationRows({ keyPrefix: 'links', text, width })
      .flatMap((row) => row.segments)
      .filter((segment) => segment.href !== undefined)
      .map((segment) => [segment.text, segment.href]);

  it('links every whole path of a check command that the wrap moves to a new line', () => {
    const text = [
      '- V4: npx --no-install vitest run --project unit src/features/workflow/components/approval-prompt/confirm.test.tsx src/features/workflow/components/approval-prompt/document.test.tsx src/app/screens/workflow.test.tsx src/components/composer/composer.test.tsx testing/visual/catalog.test.ts testing/visual/fixtures.test.tsx',
      '- V5: npx --no-install vitest run --project integration testing/integration/ui/inline-stop-menu.test.tsx',
    ].join('\n');

    expect(links(text, 54)).toEqual(
      [
        'src/app/screens/workflow.test.tsx',
        'src/components/composer/composer.test.tsx',
        'testing/visual/catalog.test.ts',
        'testing/visual/fixtures.test.tsx',
        'testing/integration/ui/inline-stop-menu.test.tsx',
      ].map((path) => [path, `file:///repo/${path}`]),
    );
  });

  it('does not link the cut rest of a path in a table column', () => {
    const text = [
      '| file | note |',
      '|---|---|',
      '| src/features/workflow/components/input-footer.tsx | see (x) |',
    ].join('\n');

    expect(links(text, 40)).toEqual([]);
  });

  it('does not link the cut rest of a path in a stacked table cell', () => {
    const text = [
      '| file | n | a | b | c | d | e |',
      '|---|---|---|---|---|---|---|',
      '| src/features/workflow/components/input-footer.tsx | w | a | b | c | d | e |',
    ].join('\n');

    expect(links(text, 28)).toEqual([]);
  });
});

describe('workflow markdown status colors', () => {
  it.each(['FAIL', 'ERROR', 'WARNING', 'WARN', 'DONE', 'PASS', 'OK'])(
    'keeps prose %s in its markdown tone on both documents',
    (word) => {
      const segment = { kind: 'text', text: `Status ${word}, details unchanged.` } as const;
      expect(workflowMarkdownConversationSegments(segment, { projectDir: undefined })).toEqual([
        { text: segment.text, tone: 'text' },
      ]);
      expect(
        workflowMarkdownRenderSegments({ segment, projectDir: undefined, theme: defaultTheme }),
      ).toEqual([{ text: segment.text }]);
    },
  );

  it.each([
    ['FAILED', 'error'],
    ['BLOCKED', 'error'],
    ['NOT VERIFIED', 'error'],
    ['INCONCLUSIVE', 'warning'],
    ['VERIFIED', 'success'],
    ['PASSED', 'success'],
  ] as const)('uses the same %s tone in the transcript and review', (text, tone) => {
    const segment = { kind: 'text', text: `Status ${text}, details unchanged.` } as const;
    const transcript = workflowMarkdownConversationSegments(segment, { projectDir: undefined });
    const review = workflowMarkdownRenderSegments({
      segment,
      projectDir: undefined,
      theme: defaultTheme,
    });
    expect(transcript).toContainEqual({ text, tone });
    expect(review).toContainEqual({ text, style: { color: defaultTheme[tone], bold: false } });
    expect(transcript.find((span) => span.text === 'Status ')?.tone).toBe('text');
  });
});
