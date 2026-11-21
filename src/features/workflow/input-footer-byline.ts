import { MARK_SLOT_CELLS } from '../../components/row-leading.js';
import {
  ISOLATION_REPAIR_HINT,
  preparationHint,
  type PreparationProblem,
} from '../../components/preparation-problem.js';
import { SOFT_SEP } from '../../core/separators.js';
import { glyph } from '../../lib/glyphs.js';
import { sanitizeTerminalDisplayText } from '../../utils/display-text/sanitize.js';
import { truncateTerminalDisplayText } from '../../utils/display-text/truncate.js';
import { segmentsForRowText } from '../../utils/display-text/width.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { getChromeContentWidth } from './layout/chrome-rows.js';
import type { ConversationRowSegment } from './conversation-rows/types.js';
import { separatedSpans } from './conversation-rows/row-format/text.js';
import { fitFeedbackMessage } from '../../components/composer/feedback-fit.js';
import type { SlowProbeText } from '../../hooks/use-slow-probe-text.js';

export interface InputFooterBylineInput {
  cols: number;
  lead: readonly ConversationRowSegment[];
  /** The lead's own clock. It follows the lead and survives every width: the lead is cut first. */
  leadClock?: string | null | undefined;
  hintText?: string | null;
  queuedText: string | null;
  worktreeLabel?: string | null;
}

function joinBylineParts(parts: readonly (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => part !== null && part !== undefined && part.length > 0)
    .join(SOFT_SEP);
}

/**
 * The text after `frame` on the row of a check the user waits on, fitted to `width` cells with the
 * frame. Keep the full name when it fits, then try the catalog's short name before dropping the stage.
 */
export function fitCheckingRow(
  input: Readonly<{
    frame: string;
    stage: string;
    slowProbe: SlowProbeText | null;
    cancellable: boolean;
    width: number;
  }>,
): string {
  const cancel = input.cancellable ? 'esc cancel' : null;
  const row = (probe: string | null) => joinBylineParts([input.stage, probe, cancel]);
  if (input.slowProbe === null) return row(null);
  const room = input.width - getTerminalCellWidth(`${input.frame} `);
  const { name, shortName, check } = input.slowProbe;
  const named = [`${name} ${check}`];
  if (shortName !== undefined) named.push(`${shortName} ${check}`);
  const fitted = [
    ...named.map(row),
    ...named.map((probe) => joinBylineParts([probe, cancel])),
  ].find((candidate) => getTerminalCellWidth(candidate) <= room);
  return fitted ?? row(null);
}

function bylineCells(text: string): number {
  return getTerminalCellWidth(text);
}

export function buildInputFooterByline(
  input: InputFooterBylineInput,
): readonly ConversationRowSegment[] {
  const leadParts = input.lead;
  const lead = leadParts.map((part) => part.text).join('');
  // The byline renders inside the gutter, so its one measure is the chrome content width.
  const width = getChromeContentWidth(input.cols);
  const queuedPart = input.queuedText && input.queuedText.length > 0 ? input.queuedText : null;
  const hintPart = input.hintText && input.hintText.length > 0 ? input.hintText : null;
  const clockTail = input.leadClock && input.leadClock.length > 0 ? ` ${input.leadClock}` : '';
  const fullLead = `${lead}${clockTail}`;

  const candidates: Array<{ hint: boolean; queued: boolean }> = [
    { hint: true, queued: true },
    { hint: false, queued: true },
    { hint: false, queued: false },
  ];

  let leadOut = lead;
  let hintIncluded = false;
  let queuedIncluded = false;
  let line = '';
  let matched = false;

  for (const candidate of candidates) {
    const candidateStr = joinBylineParts([
      fullLead,
      candidate.hint ? hintPart : null,
      candidate.queued ? queuedPart : null,
    ]);
    if (bylineCells(candidateStr) <= width) {
      line = candidateStr;
      hintIncluded = candidate.hint;
      queuedIncluded = candidate.queued;
      matched = true;
      break;
    }
  }

  if (!matched) {
    leadOut = fitFeedbackMessage(lead, {
      width: Math.max(1, width - bylineCells(clockTail)),
      maxRows: 1,
    });
    line = `${leadOut}${clockTail}`;
  }

  const hintOut =
    hintIncluded && hintPart !== null
      ? leadOut.length + clockTail.length > 0
        ? `${SOFT_SEP}${hintPart}`
        : hintPart
      : '';
  const queuedOut =
    queuedIncluded && queuedPart !== null
      ? leadOut.length + clockTail.length > 0 || hintOut.length > 0
        ? `${SOFT_SEP}${queuedPart}`
        : queuedPart
      : '';
  let restOut = '';

  const worktree =
    input.worktreeLabel && input.worktreeLabel.length > 0 ? input.worktreeLabel : null;
  if (worktree) {
    const labeled = `${glyph('cursor')} ${worktree}`;
    const remaining = width - bylineCells(line) - bylineCells(SOFT_SEP);
    if (remaining > 0) {
      const fitted =
        bylineCells(labeled) <= remaining
          ? labeled
          : truncateTerminalDisplayText(labeled, remaining);
      const combined = joinBylineParts([line, fitted]);
      restOut += combined.slice(line.length);
      line = combined;
    }
  }

  return [
    ...segmentsForRowText(leadParts, leadOut),
    ...(clockTail === ''
      ? []
      : [{ text: clockTail, tone: 'textDim' } satisfies ConversationRowSegment]),
    ...separatedSpans(hintOut, 'textDim'),
    ...separatedSpans(queuedOut, 'info'),
    ...separatedSpans(restOut, 'textDim'),
  ];
}

/**
 * The byline of the footer row. A run at rest states its record byline in place of the lead, with
 * no clock, hint or worktree, and cuts it to leave room for the short queued count. A queued count
 * that does not fit whole falls to its short form.
 */
export function fitInputFooterByline(
  input: Readonly<{
    /** The footer's width, before the gutter. */
    cols: number;
    lead: readonly ConversationRowSegment[];
    leadClock: string | undefined;
    hintText: string | null;
    /** The byline of a run at rest, when no stop leads the row. */
    recordByline: readonly ConversationRowSegment[] | undefined;
    preparation?: PreparationProblem | null;
    queued: Readonly<{ byline: string; shortByline: string }> | null;
    worktreeName: string | undefined;
  }>,
): readonly ConversationRowSegment[] {
  const { preparation, queued } = input;
  const repair = preparation?.isolationRepair === true;
  const hintWidth = getChromeContentWidth(input.cols) - MARK_SLOT_CELLS;
  const repairQueue =
    repair && queued !== null
      ? [queued.byline, queued.shortByline].find(
          (text) => bylineCells(ISOLATION_REPAIR_HINT + SOFT_SEP + text) <= hintWidth,
        )
      : undefined;
  const recordByline = preparation
    ? ([
        {
          text: preparationHint(
            preparation,
            hintWidth - (repairQueue === undefined ? 0 : bylineCells(SOFT_SEP + repairQueue)),
            'composer',
          ),
          tone: 'textDim',
        },
      ] satisfies ConversationRowSegment[])
    : input.recordByline;
  const atRest = recordByline !== undefined;
  const lead = atRest
    ? ([
        { text: ' '.repeat(MARK_SLOT_CELLS), tone: 'textDim' },
        ...recordByline,
      ] satisfies ConversationRowSegment[])
    : input.lead;
  const bylineInput = {
    // Raw width in; the builder owns the framed text measure.
    cols: Math.max(1, input.cols),
    lead:
      atRest && queued !== null && !repair
        ? segmentsForRowText(
            lead,
            truncateTerminalDisplayText(
              lead.map((part) => part.text).join(''),
              getChromeContentWidth(input.cols) -
                getTerminalCellWidth(`${SOFT_SEP}${queued.shortByline}`),
            ),
          )
        : lead,
    leadClock: atRest ? undefined : input.leadClock,
    hintText: atRest ? null : input.hintText,
    queuedText: (repair ? repairQueue : queued?.byline) ?? null,
    worktreeLabel:
      !atRest && input.worktreeName ? sanitizeTerminalDisplayText(input.worktreeName) : null,
  };
  const byline = buildInputFooterByline(bylineInput);
  if (repair || queued === null || byline.some((part) => part.text === queued.byline))
    return byline;
  return buildInputFooterByline({ ...bylineInput, queuedText: queued.shortByline });
}
