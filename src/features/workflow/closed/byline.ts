import { stateTone, type StateTone } from '../../../core/theme/state-tone.js';
import type { SummaryView } from './view-model.js';
import {
  fitKeyLegend,
  formatKeyHints,
  type LegendSegment,
  scrollHint,
} from '../../../components/key-legend.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { COMMAND_PALETTE_CHORD } from '../../../core/keybindings/registry.js';
import { type ScrollReach, WORKFLOW_LINE_KEYS } from '../../../core/keybindings/scroll.js';
import { segmentsForRowText } from '../../../utils/display-text/width.js';
import { countNoun } from '../../../utils/pluralize.js';
import { formatDatedClock } from '../../../utils/format/time.js';
import type { ConversationRowSegment } from '../conversation-rows/types.js';
import { separatedSpans } from '../conversation-rows/row-format/text.js';

/**
 * What the user can do next, and — when the run needs one — why. The action is held as it reads
 * standing alone; a reason clause leads the line and lowercases the action behind it.
 */
export type Byline = {
  reason: readonly ConversationRowSegment[] | null;
  action: string;
  shortAction?: string;
};

// The path is the Run block's Patch row; a byline cut at 80 columns would name no file.
const BRING_BACK = 'Bring the changes back with git apply on the Patch file';

export interface BylineSegment extends LegendSegment {
  tone: ConversationRowSegment['tone'];
  spans?: readonly ConversationRowSegment[];
  separatorSpans?: readonly ConversationRowSegment[];
  capitalize?: boolean;
}

export function bylineSegments(
  parts: readonly ConversationRowSegment[],
  dropOrder = 0,
): BylineSegment[] {
  const text = parts.map((part) => part.text).join('');
  let offset = 0;
  return text.split(SOFT_SEP).map((part) => {
    const spans = segmentsForRowText(parts, part, offset);
    const separatorSpans =
      offset === 0 ? [] : segmentsForRowText(parts, SOFT_SEP, offset - SOFT_SEP.length);
    offset += part.length + SOFT_SEP.length;
    return { text: part, tone: 'textDim', spans, separatorSpans, dropOrder };
  });
}

export function fitByline(
  segments: readonly BylineSegment[],
  width: number,
): ConversationRowSegment[] {
  return fitKeyLegend(segments, width).segments.flatMap(({ segment, text, separator }) => {
    const { tone } = segment;
    if (segment.capitalize && separator === '') {
      text = text.slice(0, 1).toUpperCase() + text.slice(1);
    }
    if (separator === ' ') return [{ text: separator + text, tone }];
    return [
      ...(separator === ''
        ? []
        : (segment.separatorSpans ?? [{ text: separator, tone: 'textDim' }])),
      ...(segment.spans ?? [{ text, tone }]),
    ];
  });
}

export function actionByline({ reason, action, shortAction }: Byline): BylineSegment[] {
  return [
    ...bylineSegments(reason ?? [], -1),
    {
      text: reason === null ? action : lowercaseLead(action),
      short: shortAction,
      shortOrder: 0,
      tone: 'textDim',
      capitalize: reason !== null,
      dropOrder: 2,
    },
  ];
}

export function closedByline(view: SummaryView): BylineSegment[] {
  if (view.applyUndo !== null) {
    if (view.applyUndo.conflicts.length === 0) return [];
    return statusByline('Apply undone', 'your later edits were kept', stateTone('attention'));
  }
  if (view.checkpoint?.kind === 'accepted') {
    return statusByline('Accepted', 'nothing left to do', stateTone('passed'));
  }
  if (view.checkpoint?.kind === 'rejected') {
    return statusByline('Rejected', 'its files were restored', stateTone('attention'));
  }
  return actionByline(bylineFor(view));
}

export function statusByline(
  reason: string,
  action: string,
  reasonTone: StateTone,
): BylineSegment[] {
  return [
    ...separatedSpans(reason, reasonTone)
      .filter((part) => part.text !== SOFT_SEP)
      .map((part) => ({ ...part, dropOrder: 1 })),
    { text: action, tone: 'textDim' },
  ];
}

export function lowercaseLead(sentence: string): string {
  return sentence.slice(0, 1).toLowerCase() + sentence.slice(1);
}

function bylineFor(view: SummaryView): Byline {
  const kind = view.outcome.kind;
  if (kind === 'applied' && view.canUndoApply) {
    return { reason: null, action: 'Undo the Apply with /run reject confirm' };
  }
  if (kind === 'ended' && view.files.patch !== null) {
    return { reason: [{ text: 'Ended', tone: stateTone('attention') }], action: BRING_BACK };
  }
  if (view.files.patch !== null) return { reason: null, action: BRING_BACK };
  if (
    kind === 'needs-attention' ||
    (kind === 'ended' && view.review.kind === 'written' && view.review.counts.critical > 0)
  )
    return { reason: null, action: attentionByline(view) };
  // Going home is the legend's: a byline that only repeated it would say nothing.
  return { reason: null, action: '' };
}

/**
 * The words on the rule that ends a closed run's transcript: that it closed, and when. The time is
 * always dated, so it reads right on any later day without a clock.
 */
export function runClosedLabel(closedAt: number | null): string {
  return closedAt === null ? 'Run closed' : `Run closed${SOFT_SEP}${formatDatedClock(closedAt)}`;
}

function attentionByline(view: SummaryView): string {
  const blocking = view.review.kind === 'written' ? view.review.counts.critical : 0;
  if (blocking > 0) {
    return `Read the ${countNoun(blocking, 'blocking finding')} in the summary`;
  }
  const scope = view.scope;
  const deviations = scope.kind === 'checked' && !scope.passed ? scope.errors + scope.warnings : 0;
  if (deviations > 0) {
    return `Check the ${countNoun(deviations, 'scope deviation')} in the summary`;
  }
  const failed = view.briefs.failed;
  if (failed > 0) {
    const briefs = failed === 1 ? 'the failed brief' : `the ${countNoun(failed, 'failed brief')}`;
    return `Fix ${briefs}`;
  }
  return '';
}

const LEGEND_KEYS = [
  'esc home',
  `${COMMAND_PALETTE_CHORD} commands`,
  '/sessions',
  '/help',
] as const;

/**
 * `canGoHome` is false while something else on the screen owns Escape — a tool check beside the
 * composer, say. The key leaves the legend rather than promising an exit it would not take.
 * `canOpenCommands` is false while a tool check to continue the run holds the app shortcuts:
 * the Commands shortcut leaves the legend.
 */
export function legendText(
  input: Readonly<{
    /** Where the transcript can still move under the shifted arrows. */
    scroll: ScrollReach;
    width: number;
    canGoHome?: boolean | undefined;
    canOpenCommands?: boolean | undefined;
  }>,
): string {
  const [home, commands, ...rest] = LEGEND_KEYS;
  const scroll = scrollHint(WORKFLOW_LINE_KEYS, input.scroll);
  const keys = [
    ...(input.canGoHome === false ? [] : [home]),
    ...(scroll === undefined ? [] : [formatKeyHints([scroll])]),
    ...(input.canOpenCommands === false ? [] : [commands]),
    ...rest,
  ];
  return fitKeyLegend(
    keys.map((text) => ({ text })),
    input.width,
  ).text;
}
