import { buildSegments, type BuildSegmentsParams, type SegmentType } from './segments.js';
import { wrapWordVisualLines } from '../../core/editor/grapheme-motions.js';

/**
 * The text a field paints, wrapped into its rows, and how many rows the field shows. The paint and
 * every screen that lays out around a field count through this one function.
 */
export function layoutInputRows({
  rows,
  maxRows,
  columns,
  ...segmentParams
}: BuildSegmentsParams & {
  rows?: number | undefined;
  maxRows?: number | undefined;
  columns: number;
}) {
  const { preCursor, postCursor } = buildSegments(segmentParams);
  // The paint wraps its own rows, so each row fits `columns` and Ink never wraps one. The caret
  // model (findVisualLineStart, text-editing.ts) wraps the same painted text, tabs expanded,
  // through the same function.
  const parts: { text: string; type: SegmentType }[] = [...preCursor, ...postCursor].map(
    (segment) => ({ text: segment.value, type: segment.type }),
  );
  const cursorAt = preCursor.findIndex((segment) => segment.type === 'cursor');
  const caretOffset = (cursorAt === -1 ? preCursor : preCursor.slice(0, cursorAt)).reduce(
    (sum, segment) => sum + segment.value.length,
    0,
  );
  const visualRows = wrapWordVisualLines(
    parts.map((part) => part.text).join(''),
    columns,
    preCursor[cursorAt]?.value ? caretOffset : -1,
  );
  const minRows = rows ?? maxRows ?? 1;
  const capRows = maxRows ?? rows ?? 1;
  return {
    parts,
    caretOffset,
    visualRows,
    visibleRows: Math.max(minRows, Math.min(capRows, visualRows.length)),
  };
}
