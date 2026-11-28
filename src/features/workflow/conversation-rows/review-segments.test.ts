import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../../../components/theme.js';
import type { MarkdownLayoutSegment } from '../../../utils/markdown/types.js';
import { renderMarkdownRows } from '../components/markdown.js';
import type { MarkdownRenderSegment } from '../components/markdown-style.js';
import { workflowMarkdownRenderSegments } from './markdown-rows/review-segments.js';

function documentLinks(source: string, width: number): (string | undefined)[][] {
  const parts: MarkdownRenderSegment[] = [];
  renderMarkdownRows({
    source,
    width,
    theme: defaultTheme,
    projectDir: '/repo',
    decorateSegment: (input) => {
      const decorated = workflowMarkdownRenderSegments(input);
      parts.push(...decorated);
      return decorated;
    },
  });
  return parts.filter((part) => part.href !== undefined).map((part) => [part.text, part.href]);
}

describe('file path links on wrapped plan card lines', () => {
  it('links every whole path of a check command that the wrap moves to a new line', () => {
    const source = [
      '- V4: npx --no-install vitest run --project unit src/features/workflow/components/approval-prompt/confirm.test.tsx src/features/workflow/components/approval-prompt/document.test.tsx src/app/screens/workflow.test.tsx src/components/composer/composer.test.tsx testing/visual/catalog.test.ts testing/visual/fixtures.test.tsx',
      '- V5: npx --no-install vitest run --project integration testing/integration/ui/inline-stop-menu.test.tsx',
    ].join('\n');

    expect(documentLinks(source, 54)).toEqual(
      [
        'src/app/screens/workflow.test.tsx',
        'src/components/composer/composer.test.tsx',
        'testing/visual/catalog.test.ts',
        'testing/visual/fixtures.test.tsx',
        'testing/integration/ui/inline-stop-menu.test.tsx',
      ].map((path) => [path, `file:///repo/${path}`]),
    );
  });

  it('does not link the cut rest of a path that is wider than the line', () => {
    expect(
      documentLinks('see /repo/src/features/workflow/components/input-footer.tsx:12 now', 30),
    ).toEqual([]);
  });
});

describe('workflowMarkdownRenderSegments', () => {
  it('colors only the status word, leaving the doc region free of accent/state hues', () => {
    const theme = defaultTheme;
    const segment: MarkdownLayoutSegment = {
      kind: 'text',
      text: 'T001 in src/foo.ts is HIGH risk and FAILED',
    };

    const parts = workflowMarkdownRenderSegments({ segment, theme, projectDir: undefined });

    expect(parts).toContainEqual({ text: 'T001' });
    expect(parts).toContainEqual({ text: 'src/foo.ts', style: { color: theme.textDim } });
    expect(parts).toContainEqual({ text: 'HIGH' });
    expect(parts).toContainEqual({
      text: 'FAILED',
      style: { color: theme.error, bold: false },
    });
    expect(
      parts.every(
        (part) =>
          part.text === 'FAILED' || part.style === undefined || part.style.color === theme.textDim,
      ),
    ).toBe(true);
  });

  it('does not color short prose verdict words on the doc surface', () => {
    const theme = defaultTheme;
    const segment: MarkdownLayoutSegment = {
      kind: 'text',
      text: 'all checks PASS and tasks DONE, nothing is OK to skip',
    };

    const parts = workflowMarkdownRenderSegments({ segment, theme, projectDir: undefined });

    expect(parts.every((part) => part.style === undefined)).toBe(true);
    expect(parts.map((part) => part.text).join('')).toBe(
      'all checks PASS and tasks DONE, nothing is OK to skip',
    );
  });

  it('colors an inconclusive verdict as warning', () => {
    const theme = defaultTheme;
    const segment: MarkdownLayoutSegment = { kind: 'text', text: 'result is INCONCLUSIVE' };

    const parts = workflowMarkdownRenderSegments({ segment, theme, projectDir: undefined });

    expect(parts).toContainEqual({
      text: 'INCONCLUSIVE',
      style: { color: theme.warning, bold: false },
    });
  });

  it.each([
    ['FAILED', 'error'],
    ['BLOCKED', 'error'],
    ['NOT VERIFIED', 'error'],
    ['INCONCLUSIVE', 'warning'],
    ['VERIFIED', 'success'],
    ['PASSED', 'success'],
  ] as const)('colors %s with %s', (word, tone) => {
    expect(
      workflowMarkdownRenderSegments({
        segment: { kind: 'text', text: `Result ${word}.` },
        theme: defaultTheme,
        projectDir: undefined,
      }),
    ).toContainEqual({ text: word, style: { color: defaultTheme[tone], bold: false } });
  });
});
