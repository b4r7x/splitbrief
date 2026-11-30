import type { SkillMeta } from '../../src/core/skills/types.js';
import { ELLIPSIS } from '../../src/utils/display-text/truncate.js';
import type { Cell } from './contracts/cells.js';
import { END, highlights } from './list-row-end-rule.js';

/**
 * The rule: a skill in a list takes one row. Its name opens the row, the Skills overlay shows the
 * name, the `/skills` completion the id and the palette `Skill · name`; a name too wide for its
 * column is cut with `…`. The description stands beside the name on the same row, whole or cut
 * with `…`, and two blank cells or more keep it from a value on the right of the row; the scroll
 * count of the completion's gutter stands one blank after it, as the row end rule allows. A cut ends
 * where a right-side value ends: the blank cells at the end of the list's highlight stay blank. No
 * row under it carries on its text. The completion shows the name before the description when the
 * two differ.
 */

/** A border, the selection bar or a scrollbar cell before a row's name. */
const ROW_OPENING = /^(?:[│┃] +)?(?:▌ )?/u;

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface SkillRowResult {
  /** The skill rows the frame holds. */
  readonly rows: number;
  readonly failures: readonly string[];
}

const isBlank = (cell: Cell | undefined): boolean =>
  cell === undefined || (!cell.continuation && cell.grapheme.trim() === '');

/** The count of rows out of view that the composer completion draws one blank after a row. */
const isScrollCount = (row: readonly Cell[], x: number): boolean =>
  /^[↑↓]$/u.test(row[x]?.grapheme ?? '') && /^\d$/u.test(row[x + 1]?.grapheme ?? '');

/** The ink of one row, split where two or more blank cells or a scroll count stand. */
function segments(row: readonly Cell[]): Segment[] {
  const found: Segment[] = [];
  let current: Segment | undefined;
  let blanks = 0;
  for (const [x, cell] of row.entries()) {
    if (isBlank(cell)) {
      blanks += 1;
      if (current !== undefined && blanks >= 2) {
        found.push(current);
        current = undefined;
      }
      continue;
    }
    if (current !== undefined && blanks > 0 && isScrollCount(row, x)) {
      found.push(current);
      current = undefined;
    }
    const text = cell.continuation ? '' : cell.grapheme;
    current =
      current === undefined
        ? { start: x, end: x, text }
        : { ...current, end: x, text: current.text + ' '.repeat(blanks) + text };
    blanks = 0;
  }
  if (current !== undefined) found.push(current);
  return found;
}

/** `text` is `whole`, or the start of it cut with `…`. */
function wholeOrCut(text: string, whole: string): boolean {
  if (text === whole) return true;
  if (!text.endsWith(ELLIPSIS)) return false;
  const kept = text.slice(0, -ELLIPSIS.length).trimEnd();
  return kept.length > 0 && whole.startsWith(kept);
}

/** Each name a list shows for `skill`, with the description it shows beside that name. */
function rowForms(skill: SkillMeta): { name: string; description: string }[] {
  const { name, id, description } = skill;
  return [
    { name, description },
    { name: `Skill · ${name}`, description },
    { name: id, description: [name === id ? '' : name, description].filter(Boolean).join(' — ') },
  ];
}

export function checkSkillRows(
  grid: readonly (readonly Cell[])[],
  skills: readonly SkillMeta[],
): SkillRowResult {
  const failures: string[] = [];
  const spans = highlights(grid);
  let rows = 0;
  for (const [y, row] of grid.entries()) {
    const parts = segments(row);
    // A description can read as a cut name, so the segment after a skill's name is not a name.
    let described = -1;
    for (const [index, part] of parts.entries()) {
      if (index === described) continue;
      const opening = ROW_OPENING.exec(part.text)?.[0] ?? '';
      const label = part.text.slice(opening.length);
      const forms = skills.flatMap(rowForms).filter((form) => wholeOrCut(label, form.name));
      if (forms.length === 0) continue;
      rows += 1;
      const detail = parts[index + 1];
      const form = forms.find(
        ({ description }) =>
          description === '' || (detail !== undefined && wholeOrCut(detail.text, description)),
      );
      if (form === undefined) {
        failures.push(
          `row ${y + 1}: "${label}" has no description on its row, whole or cut with ${ELLIPSIS}: "${detail?.text ?? ''}"`,
        );
        continue;
      }
      if (form.description === '' || detail === undefined) continue;
      described = index + 1;
      const start = part.start + opening.length;
      const below = grid[y + 1] ?? [];
      const carriesOn =
        below.slice(start, detail.start).every(isBlank) &&
        below.slice(detail.start, detail.end + 1).some((cell) => !isBlank(cell));
      if (carriesOn) {
        failures.push(`row ${y + 2}: the description of "${label}" carries on under its row`);
      }
      const list = spans.find((span) => span.start <= part.start && detail.end < span.end);
      const edge = list === undefined ? detail.end : list.end - 1 - END;
      if (detail.text !== form.description && detail.end > edge) {
        failures.push(
          `row ${y + 1}: the cut description of "${label}" ends ${detail.end - edge} cells into the ${END} blank cells at the end of its list's rows`,
        );
      }
    }
  }
  return { rows, failures };
}
