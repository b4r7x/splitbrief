import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { formatTasks } from '../../../../engine/spec/formatter.js';
import { TASKS_FILE } from '../../../../core/paths.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { getReviewColumnWidth } from '../../layout/rect.js';
import { glyph } from '../../../../lib/glyphs.js';
import type { UseInputModeResult } from '../../hooks/use-input-mode.js';
import { WorkflowBody } from '../body.js';
import { reviewStore } from '../../../../stores/workflow/review.js';
import { ReviewView } from './view.js';

function reviewInputMode(): UseInputModeResult {
  return {
    mode: 'review',
    hint: '',
    questionEpoch: 0,
    setReviewMode: vi.fn(),
    setQuestionMode: vi.fn(),
    resolve: vi.fn(),
    resetMode: vi.fn(),
  };
}

describe('ReviewView', () => {
  let tmp: string;
  let ui: ReturnType<typeof renderFeature> | null;

  beforeEach(() => {
    forceUnicodeGlyphs();
    resetAllStores();
    tmp = createTempDir('review-view');
    ui = null;
  });

  afterEach(() => {
    ui?.unmount();
    cleanupTempDir(tmp);
  });

  function openReviewFile(name: string, content: string) {
    const file = join(tmp, name);
    writeFileSync(file, content);
    reviewStore.setReviewFile(file);
    return file;
  }

  function codeBlock(lines: readonly string[]): string {
    return ['```txt', ...lines, '```'].join('\n');
  }

  it('renders the shared ↓ N more indicator', async () => {
    const file = join(tmp, 'very-long-directory-name', 'nested-specification-file.md');
    mkdirSync(join(tmp, 'very-long-directory-name'));
    writeFileSync(
      file,
      [
        'This paragraph mentions src/features/workflow/components/review-view.tsx and keeps going long enough to wrap across several terminal rows and then continues with many more words so the rendered output clearly overflows the available content height and forces a scroll footer to appear.',
      ].join('\n'),
    );
    reviewStore.setReviewFile(file);

    ui = renderFeature(<ReviewView height={8} width={24} keysActive />);

    await vi.waitFor(() => {
      expect(reviewStore.get().renderedLineCount).toBeGreaterThan(1);
      expect(ui?.lastFrame()).toContain('↓');
      expect(ui?.lastFrame()).toContain('more');
    });

    const frame = ui.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(8);
  });

  it('advertises the keys that scroll the document, not the arrows the gate menu takes', async () => {
    openReviewFile(
      'plan.md',
      Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join('\n\n'),
    );

    ui = renderFeature(<ReviewView height={10} width={80} keysActive />);

    await vi.waitFor(() => {
      expect(stripAnsiStyles(ui?.lastFrame() ?? '')).toContain('shift+↓ scroll · end bottom');
    });
  });

  it.each([
    { state: 'starts', offset: 0, keys: 'shift+↓ scroll · end bottom' },
    { state: 'is mid-way', offset: 10, keys: 'shift+↑↓ scroll · home/end ends' },
    { state: 'ends', offset: 999, keys: 'shift+↑ scroll · home top' },
  ])('names only the keys that move the document when it $state', async (row) => {
    openReviewFile(
      'plan.md',
      Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join('\n\n'),
    );
    ui = renderFeature(<ReviewView height={10} width={80} keysActive />);
    await vi.waitFor(() => expect(reviewStore.get().renderedLineCount).toBeGreaterThan(10));
    reviewStore.setScrollOffset(row.offset);

    await vi.waitFor(() => {
      const footer = stripAnsiStyles(ui?.lastFrame() ?? '')
        .split('\n')
        .find((line) => line.includes(' more') || line.includes('End of file'));
      expect(
        footer
          ?.replace(/[│|]/gu, '')
          .trim()
          .split(/\s{2,}/u)
          .at(-1),
      ).toBe(row.keys);
    });
  });

  it('names what is below a one-row document and how to scroll to it in its title row', async () => {
    openReviewFile(
      'plan.md',
      Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join('\n\n'),
    );

    ui = renderFeature(<ReviewView height={5} width={80} keysActive />);

    await vi.waitFor(() => {
      const lines = stripAnsiStyles(ui?.lastFrame() ?? '').split('\n');
      expect(lines).toHaveLength(5);
      expect(lines[1]).toContain('plan.md');
      expect(lines[1]).toMatch(/↓ \d+ more · shift\+↓ scroll/);
    });
  });

  it.each([
    {
      pane: 'footer',
      height: 10,
      row: (lines: string[]) => lines.find((line) => /more/u.test(line)),
    },
    { pane: 'title row', height: 5, row: (lines: string[]) => lines[1] },
  ])('names no key in its $pane while the keys do not move it', async ({ height, row }) => {
    openReviewFile(
      'plan.md',
      Array.from({ length: 30 }, (_, index) => `Line ${index + 1}`).join('\n\n'),
    );

    ui = renderFeature(<ReviewView height={height} width={80} keysActive={false} />);

    await vi.waitFor(() => {
      const shown = row(stripAnsiStyles(ui?.lastFrame() ?? '').split('\n'));
      expect(shown).toMatch(/↓ \d+ more\s*│\s*$/u);
    });
  });

  it('clamps an oversized review offset to the rendered document window', async () => {
    openReviewFile(
      'clamp.md',
      codeBlock(['line-0', 'line-1', 'line-2', 'line-3', 'line-4', 'line-5', 'line-6']),
    );

    ui = renderFeature(<ReviewView height={10} width={40} keysActive />);

    await vi.waitFor(() => {
      expect(reviewStore.get().renderedLineCount).toBe(9);
    });
    reviewStore.setScrollOffset(999);

    await vi.waitFor(() => {
      expect(reviewStore.get().scrollOffset).toBe(5);
      const frame = ui?.lastFrame() ?? '';
      expect(frame).toContain('line-4');
      expect(frame).toContain('line-6');
      expect(frame).toContain('End of file');
      expect(frame).not.toContain('more');
    });
  });

  it('clips a multi-line row at the review offset and folds scroll affordance into one footer', async () => {
    openReviewFile('partial-row.md', codeBlock(['line-0', 'line-1', 'line-2', 'line-3', 'line-4']));

    ui = renderFeature(<ReviewView height={8} width={36} keysActive />);

    await vi.waitFor(() => {
      expect(reviewStore.get().renderedLineCount).toBe(7);
    });
    reviewStore.setScrollOffset(2);

    await vi.waitFor(() => {
      const frame = ui?.lastFrame() ?? '';
      expect(frame).not.toContain('↑ 1 more');
      expect(frame).not.toContain('↓ 1 more');
      expect(frame).toContain('more');
      expect(frame).not.toContain('line-0');
      expect(frame).toContain('line-1');
      expect(frame).toContain('line-2');
      expect(frame).not.toContain('line-3');
    });
  });

  it('spans the full content width as a bordered card', async () => {
    openReviewFile(
      'wide.md',
      [
        '# Wide Review',
        'This line should render across the full review column instead of a narrow capped column.',
      ].join('\n'),
    );

    ui = renderFeature(<ReviewView height={10} width={180} keysActive />);

    await vi.waitFor(() => {
      const frame = ui?.lastFrame() ?? '';
      expect(frame).toContain('Wide Review');
      const rule = glyph('divider', 'unicode');
      // The frame stands one gutter in from the pane's edge (getReviewColumnWidth), so the
      // interior rule is four cells narrower than the document column, not than the pane.
      const interiorRuleCells = getReviewColumnWidth(180) - 4;
      const interiorRuleLine =
        frame
          .split('\n')
          .find(
            (line) =>
              (stripAnsiStyles(line).match(new RegExp(rule, 'g')) ?? []).length ===
              interiorRuleCells,
          ) ?? '';
      expect(interiorRuleLine).not.toBe('');
      expect(stripAnsiStyles(interiorRuleLine)).toContain(rule.repeat(interiorRuleCells));
      expect(stripAnsiStyles(interiorRuleLine)).not.toContain(rule.repeat(interiorRuleCells + 1));
    });
  });

  it('renders a custom planner artifact from its in-memory text without a path title', async () => {
    const reviewedText = '# Finalized artifact\n\nThis exact text was approved.';
    reviewStore.setReviewArtifact(reviewedText);

    ui = renderFeature(<ReviewView height={10} width={80} keysActive />);

    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui?.lastFrame() ?? '');
      expect(frame).toContain('Custom planner artifact');
      expect(frame).toContain('Finalized artifact');
      expect(frame).toContain('This exact text was approved.');
    });

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).not.toContain('.custom-runner-review');
    expect(reviewStore.get()).toMatchObject({
      source: { kind: 'artifact', text: reviewedText },
      filePath: null,
    });
  });

  it('redacts review markdown display without changing the raw file', async () => {
    const rawToken = 'abcdefghijklmnopqrstuvwxyz1234567890abcdef';
    const file = openReviewFile(
      'secret-plan.md',
      [
        '# Plan\u001b[31m Review\u001b[0m',
        `Use TOKEN=${rawToken}`,
        '```sh',
        `curl -H "Authorization: Bearer ${rawToken}"`,
        '```',
      ].join('\n'),
    );

    ui = renderFeature(<ReviewView height={10} width={80} keysActive />);

    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui?.lastFrame() ?? '');
      expect(frame).toContain('Plan Review');
      expect(frame).toContain('TOKEN=REDACTED');
      expect(frame).toContain('Authorization: Bearer ***REDACTED***');
    });

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).not.toContain(rawToken);
    expect(frame).not.toContain('\u001b');
    expect(readFileSync(file, 'utf-8')).toContain(rawToken);
  });

  it('fits wide-character file paths and strips controls from review markdown', async () => {
    const dir = join(tmp, '界語', 'deep');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'emoji-👩‍💻-e\u0301.md');
    writeFileSync(
      file,
      [
        '# Safe\u001b[31m heading\u001b[0m',
        'visible \u001b]52;c;clipboard\u0007done \u009b2Ktail',
      ].join('\n'),
    );
    reviewStore.setReviewFile(file);

    ui = renderFeature(<ReviewView height={8} width={24} keysActive />);

    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui?.lastFrame() ?? '');
      expect(frame).toContain('👩‍💻-e\u0301.md');
      expect(frame).toContain('Safe heading');
      expect(frame).toContain('visible done tail');
    });

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame).not.toContain('clipboard');
    expect(frame).not.toContain('\u001b');
    expect(frame).not.toContain('\u009b');
    expect(frame).not.toContain('\u0007');
    expect(frame.split('\n').every((line) => getTerminalCellWidth(line) <= 24)).toBe(true);
  });

  it('the reviewing-briefs phase renders the ordinary review view with the tasks.md path', async () => {
    const file = join(tmp, TASKS_FILE);
    writeFileSync(
      file,
      formatTasks([makeTask({ id: 'T001', title: 'Whole-screen task' })]),
      'utf8',
    );
    reviewStore.setReviewFile(file);

    ui = renderFeature(
      <WorkflowBody
        showSidebar={false}
        sidebarWidth={0}
        inputMode={reviewInputMode()}
        reviewFilePath={file}
        reviewKeysActive
        contentHeight={16}
        contentWidth={80}
      />,
    );

    await vi.waitFor(() => {
      const frame = stripAnsiStyles(ui?.lastFrame() ?? '');
      expect(frame).toContain(TASKS_FILE);
      expect(frame).toContain('Whole-screen task');
    });

    const frame = stripAnsiStyles(ui.lastFrame() ?? '');
    expect(frame.split('\n').length).toBeLessThanOrEqual(16);
  });
});
