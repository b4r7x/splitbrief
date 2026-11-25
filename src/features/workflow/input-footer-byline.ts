import { fitKeyLegend, legendSegments, type LegendSegment } from '../../components/key-legend.js';
import { MARK_SLOT_CELLS } from '../../components/row-leading.js';
import {
  preparationHintSegments,
  type PreparationProblem,
} from '../../components/preparation-problem.js';
import { glyph } from '../../lib/glyphs.js';
import { sanitizeTerminalDisplayText } from '../../utils/display-text/sanitize.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { getChromeContentWidth } from './layout/chrome-rows.js';
import type { ConversationRowSegment } from './conversation-rows/types.js';
import { bylineSegments, fitByline, type BylineSegment } from './closed/byline.js';
import type { SlowProbeText } from '../../hooks/use-slow-probe-text.js';

function detailsSegment(text: string | null | undefined): BylineSegment {
  return { text: text ?? '', tone: 'textDim', dropOrder: 4 };
}

export interface InputFooterBylineInput {
  cols: number;
  lead: readonly ConversationRowSegment[];
  leadClock?: string | null | undefined;
  hintText?: string | null;
  feedbackDetailsHint?: string | null | undefined;
  queuedText: string | null;
  shortQueuedText?: string | undefined;
  worktreeLabel?: string | null;
}

export function fitCheckingRow(
  input: Readonly<{
    frame: string;
    stage: string;
    slowProbe: SlowProbeText | null;
    cancellable: boolean;
    width: number;
    feedbackDetailsHint?: string | null | undefined;
  }>,
): string {
  const room = input.width - getTerminalCellWidth(`${input.frame} `);
  const stage = { text: input.stage, dropOrder: -1 };
  const cancel = { text: input.cancellable ? 'esc cancel' : '', dropOrder: 1 };
  const details = detailsSegment(input.feedbackDetailsHint);
  if (input.slowProbe === null) return fitKeyLegend([stage, cancel, details], room).text;

  const { name, shortName, check } = input.slowProbe;
  const probe: LegendSegment = {
    text: `${name} ${check}`,
    short: shortName === undefined ? undefined : `${shortName} ${check}`,
    shortOrder: -2,
  };
  const fitted = fitKeyLegend([stage, probe, cancel, details], room);
  return fitted.segments.some(({ segment }) => segment === probe)
    ? fitted.text
    : fitKeyLegend([stage, cancel, details], room).text;
}

export function buildInputFooterByline(
  input: InputFooterBylineInput,
): readonly ConversationRowSegment[] {
  const parts: BylineSegment[] = [
    ...bylineSegments(input.lead, 2),
    { text: input.leadClock ?? '', tone: 'textDim', separator: ' ', dropOrder: 3 },
    ...legendSegments(input.hintText ?? '').map((part) => ({ ...part, tone: 'textDim' as const })),
    detailsSegment(input.feedbackDetailsHint),
    {
      text: input.queuedText ?? '',
      short: input.shortQueuedText,
      tone: 'info',
      dropOrder: 1,
    },
    {
      text: input.worktreeLabel ? `${glyph('cursor')} ${input.worktreeLabel}` : '',
      tone: 'textDim',
      dropOrder: -1,
    },
  ];
  return fitByline(parts, getChromeContentWidth(input.cols));
}

export function fitInputFooterByline(
  input: Readonly<{
    cols: number;
    lead: readonly ConversationRowSegment[];
    leadClock: string | undefined;
    hintText: string | null;
    feedbackDetailsHint?: string | null | undefined;
    recordByline: readonly BylineSegment[] | undefined;
    preparation?: PreparationProblem | null;
    preparationNoticeCut?: boolean;
    canRepair?: boolean;
    queued: Readonly<{ byline: string; shortByline: string }> | null;
    worktreeName: string | undefined;
  }>,
): readonly ConversationRowSegment[] {
  const { preparation, queued, recordByline } = input;
  if (!preparation && recordByline === undefined) {
    return buildInputFooterByline({
      cols: input.cols,
      lead: input.lead,
      leadClock: input.leadClock,
      hintText: input.hintText,
      feedbackDetailsHint: input.feedbackDetailsHint,
      queuedText: queued?.byline ?? null,
      shortQueuedText: queued?.shortByline,
      worktreeLabel: input.worktreeName ? sanitizeTerminalDisplayText(input.worktreeName) : null,
    });
  }

  const parts: BylineSegment[] = preparation
    ? preparationHintSegments(preparation, 'composer', {
        noticeCut: input.preparationNoticeCut ?? false,
        canRepair: input.canRepair ?? true,
      }).map((segment) => ({
        ...segment,
        tone: 'textDim',
      }))
    : [...(recordByline ?? [])];
  parts.push(detailsSegment(input.feedbackDetailsHint));
  if (queued !== null) {
    parts.push({
      text: queued.byline,
      short: queued.shortByline,
      shortOrder: input.preparationNoticeCut ? 1 : -2,
      tone: 'info',
      dropOrder: 1,
    });
  }
  const width = getChromeContentWidth(input.cols) - MARK_SLOT_CELLS;
  const fitted = fitByline(parts, width);
  return fitted.length === 0
    ? []
    : [{ text: ' '.repeat(MARK_SLOT_CELLS), tone: 'textDim' }, ...fitted];
}
