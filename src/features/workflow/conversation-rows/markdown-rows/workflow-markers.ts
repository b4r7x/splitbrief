import { TaskIdSchema } from '../../../../core/schemas/task.js';
import { stripTerminalControls } from '../../../../utils/display-text/sanitize.js';
import type { MarkdownLayoutSegment, MarkdownWordPiece } from '../../../../utils/markdown/types.js';
import { assertNever } from '../../../../utils/type-guards.js';

export type WorkflowMarkdownMarkerKind = 'taskId' | 'filePath' | 'status' | 'risk';

const WORKFLOW_STATUS_MARKERS = [
  'NOT VERIFIED',
  'INCONCLUSIVE',
  'VERIFIED',
  'PASSED',
  'BLOCKED',
  'FAILED',
] as const;

export type WorkflowStatusMarker = (typeof WORKFLOW_STATUS_MARKERS)[number];

export type WorkflowMarkdownPart =
  | { kind: 'base'; segment: MarkdownLayoutSegment }
  | { kind: 'status'; text: WorkflowStatusMarker }
  | { kind: Exclude<WorkflowMarkdownMarkerKind, 'status'>; text: string };

type WorkflowMarkerMatch = Exclude<WorkflowMarkdownPart, { kind: 'base' }>;

const TASK_ID_PATTERN = /^T\d{3}/;
const FILE_PATH_PATTERN =
  /^(?:\.{1,2}\/|\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./-]*[A-Za-z0-9_-]\.[A-Za-z0-9]+(?::\d+)?/;

const RISK_MARKERS: readonly string[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

export function workflowMarkdownParts(segment: MarkdownLayoutSegment): WorkflowMarkdownPart[] {
  const cleanSegment = cloneSegmentWithText(segment, stripTerminalControls(segment.text));
  if (!isWorkflowScannableSegment(cleanSegment)) return [{ kind: 'base', segment: cleanSegment }];

  // A piece of a word that the wrap cut is read inside its whole word, as one line would read it.
  // A marker that reaches past the piece stays plain text: no line shows all of it.
  const word = segment.cut?.word.text ?? cleanSegment.text;
  const start = segment.cut?.start ?? 0;
  const end = start + cleanSegment.text.length;
  const markers =
    segment.cut === undefined ? workflowMarkers(word) : cutWordMarkers(segment.cut.word);
  const parts: WorkflowMarkdownPart[] = [];
  let index = start;

  for (const { at, marker } of markers) {
    if (at < start || at + marker.text.length > end) continue;
    if (at > index) {
      parts.push({
        kind: 'base',
        segment: cloneSegmentWithText(cleanSegment, word.slice(index, at)),
      });
    }
    parts.push(marker);
    index = at + marker.text.length;
  }

  if (index < end) {
    parts.push({
      kind: 'base',
      segment: cloneSegmentWithText(cleanSegment, word.slice(index, end)),
    });
  }

  return parts;
}

interface WorkflowMarkerAt {
  at: number;
  marker: WorkflowMarkerMatch;
}

function workflowMarkers(text: string): WorkflowMarkerAt[] {
  const markers: WorkflowMarkerAt[] = [];
  let index = 0;
  while (index < text.length) {
    const marker = matchWorkflowMarkerAt(text, index);
    if (marker === undefined) {
      index += 1;
      continue;
    }
    markers.push({ at: index, marker });
    index += marker.text.length;
  }
  return markers;
}

// Every piece of a cut word shares its word object, so the word is read once for all its pieces.
const cutWords = new WeakMap<MarkdownWordPiece['word'], WorkflowMarkerAt[]>();

function cutWordMarkers(word: MarkdownWordPiece['word']): WorkflowMarkerAt[] {
  const read = cutWords.get(word);
  if (read !== undefined) return read;
  const markers = workflowMarkers(word.text);
  cutWords.set(word, markers);
  return markers;
}

function cloneSegmentWithText(segment: MarkdownLayoutSegment, text: string): MarkdownLayoutSegment {
  return { ...segment, text };
}

function isWorkflowScannableSegment(segment: MarkdownLayoutSegment): boolean {
  switch (segment.kind) {
    case 'text':
    case 'heading':
    case 'metadata':
    case 'bold':
    case 'italic':
    case 'boldItalic':
    case 'strikethrough':
    case 'tableHeader':
    case 'codeText':
      return true;
    case 'code':
    case 'rule':
    case 'listMarker':
    case 'blockquoteMarker':
    case 'codeGutter':
    case 'codeLanguage':
    case 'link':
    case 'tableBorder':
      return false;
    default:
      return assertNever(segment.kind);
  }
}

function matchWorkflowMarkerAt(text: string, index: number): WorkflowMarkerMatch | undefined {
  // Every marker starts on a word boundary. Checked first, a long word costs one pattern match
  // per boundary instead of one per cell.
  if (isWordChar(text[index - 1])) return undefined;

  const task = matchPatternAt(text, index, TASK_ID_PATTERN);
  if (task && hasWordBoundary(text, index, task.length) && TaskIdSchema.safeParse(task).success) {
    return { kind: 'taskId', text: task };
  }

  const path = matchPatternAt(text, index, FILE_PATH_PATTERN);
  if (path && hasWordBoundary(text, index, path.length) && !followsUrlScheme(text, index)) {
    return { kind: 'filePath', text: path };
  }

  const status = matchKeywordAt(text, index, WORKFLOW_STATUS_MARKERS);
  if (status) return { kind: 'status', text: status };

  const risk = matchKeywordAt(text, index, RISK_MARKERS);
  if (risk) return { kind: 'risk', text: risk };

  return undefined;
}

// The host of an absolute URL matches the path grammar, so `https://example.com/a.js` would
// otherwise render as a clickable file link to a path that does not exist. The scanner retries
// every offset, so this has to reject the whole scheme prefix, not just its first slash.
const URL_SCHEME_PREFIX = /[A-Za-z][A-Za-z0-9+.-]*:\/*[^\s]*$/;

function followsUrlScheme(text: string, index: number): boolean {
  return URL_SCHEME_PREFIX.test(text.slice(0, index));
}

function matchKeywordAt<T extends string>(
  text: string,
  index: number,
  markers: readonly T[],
): T | undefined {
  const rest = text.slice(index);
  for (const marker of markers) {
    if (rest.startsWith(marker) && hasWordBoundary(text, index, marker.length)) {
      return marker;
    }
  }
  return undefined;
}

function matchPatternAt(text: string, index: number, pattern: RegExp): string | undefined {
  const match = pattern.exec(text.slice(index));
  const value = match?.[0];
  return value && value.length > 0 ? value : undefined;
}

function hasWordBoundary(text: string, index: number, length: number): boolean {
  return !isWordChar(text[index - 1]) && !isWordChar(text[index + length]);
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_-]/.test(char);
}
