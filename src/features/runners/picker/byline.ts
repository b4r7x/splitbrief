import { UNSET_EFFORT_WORD } from '../../../core/runners/effort-channel.js';
import { isCliToolId } from '../../../core/runners/cli-tool/catalog.js';
import { declaredCatalogProbe } from '../../../engine/runners/cli-tools/probe/catalog.js';
import { SOFT_SEP } from '../../../core/separators.js';
import {
  fitKeyLegend,
  legendSegments,
  type LegendSegment,
} from '../../../components/key-legend.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { countNoun } from '../../../utils/pluralize.js';
import {
  parseOptionSelection,
  optionAxesOf,
  formatAxisValue,
} from '../model-catalog/option-axis.js';
import type { ModelOption } from '../model-catalog/recency.js';
import { CATALOG_LANE_PENDING, CATALOG_FETCH_FAILED } from '../model-catalog/rows.js';
import { effortLadderFor } from '../model-catalog/axis-rows.js';
import type { CatalogLane } from '../model-catalog/types.js';
import {
  type ModelCatalogDiagnostic,
  isDetectionNotRun,
  DETECT_RETRY,
  formatCatalogDiagnostic,
  commandFailedCopy,
} from './catalog-guidance.js';

// Detection has not run *and* the panel beside the byline is listing rows: those rows are the
// bundled list, so the byline names which list the user is reading instead of denying it exists.
const BUNDLED_LIST = 'Bundled model list';

export const BYLINE_ROWS = 2;

/** A sentence broken on words into at most `maxLines` lines of `cells`; `cut` when words are left over. */
export function wrapOnWords(
  sentence: string,
  cells: number,
  maxLines: number,
): Readonly<{ lines: string[]; cut: boolean }> {
  return wrapWords(sentence.split(' '), cells, maxLines);
}

function wrapWords(words: readonly string[], cells: number, maxLines: number) {
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line === '' ? word : `${line} ${word}`;
    if (line !== '' && getTerminalCellWidth(next) > cells) {
      lines.push(line);
      if (lines.length === maxLines) return { lines, cut: true };
      line = word;
      continue;
    }
    line = next;
  }
  return { lines: line === '' ? lines : [...lines, line], cut: false };
}

function retryTail(text: string) {
  for (const separator of [SOFT_SEP, '. Press ']) {
    const index = text.lastIndexOf(separator);
    if (index < 0) continue;
    const action = text.slice(index + separator.length);
    if (action.startsWith('ctrl+r')) {
      const [key = '', followup = ''] = action.split('; ', 2);
      return { message: text.slice(0, index), separator, key, followup };
    }
  }
  if (!text.startsWith('ctrl+r')) return null;
  const [key = '', followup = ''] = text.split('; ', 2);
  return { message: '', separator: '', key, followup };
}

export function wrapPickerByline(text: string, cells: number, maxLines: number) {
  const words = text.split(SOFT_SEP).flatMap((part, index) => {
    const retry = retryTail(part);
    const tokens =
      retry === null
        ? part.split(' ')
        : [
            ...(retry.message ? `${retry.message}. Press`.split(' ') : []),
            retry.followup ? `${retry.key};` : retry.key,
            ...retry.followup.split(' '),
          ];
    return index === 0 ? tokens : ['·', ...tokens];
  });
  return wrapWords(words.filter(Boolean), cells, maxLines);
}

export function measurePickerByline(text: string, width: number): number {
  const wrapped = wrapPickerByline(text, width, BYLINE_ROWS);
  return wrapped.cut ? Infinity : Math.max(0, ...wrapped.lines.map(getTerminalCellWidth));
}

function laneStatus(lane: CatalogLane): string | undefined {
  if (lane === 'pending') return CATALOG_LANE_PENDING;
  if (lane === 'failed') return `${CATALOG_FETCH_FAILED}${SOFT_SEP}ctrl+r`;
  return undefined;
}

/** The catalog status the byline must show whichever column has focus, or undefined when there is none. */
export function bylineDiagnostic(input: {
  diagnostic: ModelCatalogDiagnostic | undefined;
  modelCount: number;
  toolName: string;
  budget: number;
}): string | undefined {
  const { diagnostic } = input;
  if (diagnostic === undefined) return undefined;
  // An alias lane by design is not a failure: claude-code lists rows and still reports `unsupported`.
  if (input.modelCount > 0 && diagnostic.kind === 'unsupported') return undefined;
  // Rows are listed and detection has not run: they are the bundled list. Saying detection has not
  // run would contradict the column beside it, so name the list the user is reading instead.
  const commandFailed =
    diagnostic.kind === 'probe-failed' && diagnostic.failure === 'command-failed';
  const text =
    input.modelCount > 0 && isDetectionNotRun(diagnostic)
      ? `${BUNDLED_LIST}${DETECT_RETRY}`
      : commandFailed
        ? commandFailedCopy(input.toolName, diagnostic.cause.trim().replace(/\s+/gu, ' '))
        : formatCatalogDiagnostic(diagnostic, input.toolName);
  const retry = retryTail(text);
  const segments: LegendSegment[] =
    retry === null
      ? [{ text }]
      : [
          { text: retry.message, ...(commandFailed && { shortenMessage: true as const }) },
          { text: retry.key, separator: retry.separator, dropOrder: 1 },
          { text: retry.followup, separator: '; ', dropOrder: 1 },
        ];
  return fitKeyLegend(segments, input.budget, (text) => measurePickerByline(text, input.budget))
    .text;
}

/**
 * The Tools column answers for the tool. A catalog diagnostic is the whole line: it measures more
 * than the panel is wide, so there is nothing it could be joined to.
 */
export function formatToolsByline(input: {
  toolName: string;
  version: string | undefined;
  modelCount: number;
  toolId: string;
  diagnostic: ModelCatalogDiagnostic | undefined;
  lane: CatalogLane;
  capabilities: readonly string[];
  budget: number;
}): string {
  const status = bylineDiagnostic({
    diagnostic: input.diagnostic,
    modelCount: input.modelCount,
    toolName: input.toolName,
    budget: input.budget,
  });
  if (status !== undefined) return status;

  const lane = laneStatus(input.lane);
  const probe = isCliToolId(input.toolId) ? declaredCatalogProbe(input.toolId) : undefined;
  const count = probe?.kind === 'not-run' ? undefined : countNoun(input.modelCount, 'model');
  return fitKeyLegend(
    [
      { text: input.toolName, dropOrder: 3 },
      { text: input.version ?? '', dropOrder: 1 },
      { text: count ?? '', dropOrder: 2 },
      ...legendSegments(lane ?? '').map((part) => ({ ...part, dropOrder: 2 })),
      ...input.capabilities.map((text) => ({ text })),
    ],
    input.budget,
  ).text;
}

/**
 * The Models column names the highlighted label, model ID, axes, and tool-call support.
 */
export function formatModelsByline(input: {
  label: string;
  id: string;
  axes: readonly string[];
  supportsToolCalls?: boolean | undefined;
  autoRow?: { toolName: string } | undefined;
}): string {
  if (input.autoRow !== undefined) {
    return `${input.autoRow.toolName} chooses the model`;
  }
  const parts = [input.label];
  if (input.id !== '' && input.id !== input.label) parts.push(input.id);
  parts.push(...input.axes);
  if (input.supportsToolCalls === false) parts.push('no tool calls');
  return parts.join(SOFT_SEP);
}

/**
 * The ladder is the authoritative effort where a route publishes one; the id's tokens are not a
 * second one, and an axis the row has not moved from its default states nothing. The words are the
 * ones `formatSeatIdentity` states — bare, unlabelled — so the byline and the seat identity spell
 * one selection one way.
 */
export function modelBylineAxes(input: {
  model: ModelOption;
  id: string;
  effortDraft: string | null;
}): string[] {
  const variants = input.model.variants ?? [];
  const providerPrefix =
    variants.find((variant) => variant.fullId === input.id)?.providerPrefix ?? '';
  const ladder = effortLadderFor(input.model, input.id);
  const selection = parseOptionSelection(input.id);
  const words: string[] = [];
  const draft = input.effortDraft ?? '';
  if (ladder.length > 0 && ladder.includes(draft)) words.push(draft);
  for (const axis of optionAxesOf(variants, providerPrefix)) {
    if (axis.axis === 'effort') {
      if (ladder.length > 0) continue;
      if (selection.effort !== UNSET_EFFORT_WORD) words.push(selection.effort);
      continue;
    }
    if (formatAxisValue(axis.axis, selection) === 'on') words.push(axis.axis);
  }
  return words;
}
