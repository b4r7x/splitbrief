import type {
  ConversationRow,
  ConversationRowKind,
  ConversationRowSegment,
  ConversationRowTone,
} from '../types.js';
import { sanitizeRowDisplayText, sanitizeSegment } from './text.js';

export interface RowInput {
  key: string;
  text: string;
  tone?: ConversationRowTone;
  bold?: boolean;
  kind?: ConversationRowKind;
}

export function row(input: RowInput): ConversationRow {
  return publishedRow({ ...input, text: sanitizeRowDisplayText(input.text) });
}

// A wrap or a fit cuts rows from a text that was masked whole. A second mask on one row reads the
// row's last word as the end of the text, so the shown words would change with the width.
export function publishedRow(input: RowInput): ConversationRow {
  const { key, text, tone = 'text', bold = false, kind = 'message' } = input;
  return { key, kind, segments: [{ text, tone, bold }] };
}

export function blankRow(key: string): ConversationRow {
  return row({ key, text: '', kind: 'spacer' });
}

export function segmentedRow(
  key: string,
  segments: ConversationRowSegment[],
  kind: ConversationRowKind,
): ConversationRow {
  return publishedSegmentedRow(key, segments.map(sanitizeSegment), kind);
}

export function publishedSegmentedRow(
  key: string,
  segments: readonly ConversationRowSegment[],
  kind: ConversationRowKind,
): ConversationRow {
  return { key, kind, segments: [...segments] };
}
