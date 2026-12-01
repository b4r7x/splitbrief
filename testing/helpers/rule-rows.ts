import { getFeedbackRows } from '../../src/features/workflow/components/feedback-row.js';
import { glyph, type GlyphName, type GlyphTier } from '../../src/lib/glyphs.js';
import { getTerminalCellWidth } from '../../src/utils/display-text/width.js';

// The screen under test may run at either glyph tier, in this process or in a child.
const TIERS: readonly GlyphTier[] = ['unicode', 'ascii'];
const RULES = TIERS.map((tier) => glyph('divider', tier));

// A chrome rule bleeds edge to edge: the divider glyph takes the first and the last cell, and a
// label sits between them.
export function ruleRows(lines: readonly string[], cols: number): number[] {
  return lines.flatMap((line, row) => {
    const cells = line.trimEnd();
    const rule = RULES.find((candidate) => cells.startsWith(candidate));
    return rule !== undefined && cells.endsWith(rule) && getTerminalCellWidth(cells) === cols
      ? [row]
      : [];
  });
}

export function adjacentRuleRows(lines: readonly string[], cols: number): number[] {
  const rows = ruleRows(lines, cols);
  return rows.filter((row, index) => rows[index + 1] === row + 1);
}

// The rows over the composer that the feedback row takes: a notice, its text between tone bars or
// in a box, or else the one feedback row, which a panel that owns the legend gives up.
export function feedbackRowsOver(
  lines: readonly string[],
  composer: number,
  panelOwnsLegend: boolean,
): number {
  for (const tier of TIERS) {
    const edged = (row: number, start: GlyphName, end: GlyphName) => {
      const text = (lines[row] ?? '').trim();
      return (
        text.length > 1 && text.startsWith(glyph(start, tier)) && text.endsWith(glyph(end, tier))
      );
    };
    if (edged(composer - 1, 'noticeFrameBottomStart', 'noticeFrameBottomEnd')) {
      const top = lines.findLastIndex(
        (_, row) => row < composer - 1 && edged(row, 'noticeFrameTopStart', 'noticeFrameTopEnd'),
      );
      if (top >= 0) return composer - top;
    }
    let top = composer;
    while (edged(top - 1, 'noticeBarStart', 'noticeBarEnd')) top--;
    if (top < composer) return composer - top;
  }
  return getFeedbackRows({ notice: null, panelOwnsLegend });
}

// The run screen's body: the rows under the header rule, down to the rule under the transcript, or
// down to the feedback row above the composer when no transcript row leaves room for that rule.
// The composer is the last box: its top border is the last corner row with a side row under it,
// as `╭` over `│` and, at the ASCII tier, `+` over `|`.
export function bodyRows(lines: readonly string[], cols: number): string[] {
  const [top = -1, bottom] = ruleRows(lines, cols);
  const composer = lines.findLastIndex(
    (line, row) =>
      /^[╭+]/u.test(line.trimStart()) && /^[│|]/u.test((lines[row + 1] ?? '').trimStart()),
  );
  return lines.slice(top + 1, bottom ?? composer - feedbackRowsOver(lines, composer, false));
}
