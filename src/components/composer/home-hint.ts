import { CREW_SEAT_LABELS } from '../../core/crew/identity.js';
import { fitKeyLegend, legendSegments, type LegendSegment } from '../key-legend.js';
import { preparationNotice, type PreparationProblem } from '../preparation-problem.js';
import type { FeedbackDetails } from '../../hooks/use-feedback-details-key.js';
import type { FeedbackState } from '../../stores/ui/feedback.js';
import { fieldPublication } from '../../utils/display-text/publication.js';
import { sanitizeTerminalDisplayText } from '../../utils/display-text/sanitize.js';
import { formatAttachmentFailure } from '../../core/attachments/failure.js';
import type { DraftSubmission } from '../../core/composer/submission.js';
import { formatSeatIdentity } from '../../core/crew/identity.js';
import { resolveSeatDisplayName } from '../../engine/providers/model/display-names.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { configStore } from '../../stores/project/config.js';
import { matchKnownFeedbackMessage, type FeedbackMessageInput } from './feedback-fit.js';
import { layoutNotice, type NoticeLayout, type NoticeMessage } from '../notice.js';

const RESUME_INTERRUPTED_PREFIX = 'Cannot resume "';
const RESUME_INTERRUPTED_SUFFIX = '": interrupted before it made progress — start it again.';
const SESSION_FAILED_PREFIX = 'Session "';
const SESSION_FAILED_SUFFIX = '" failed without a summary to display';
const NO_VISION_PREFIX = `Cannot attach: ${CREW_SEAT_LABELS.plan} seat `;
const NO_VISION_SUFFIX = ' cannot see images — /crew plan';
// The rows the Home notice may take, frame included: 3 text rows in a frame, or 5 on bars.
const HOME_NOTICE_ROWS = 5;

export function noVisionFeedbackMessage(seatIdentity: string): string {
  return `${NO_VISION_PREFIX}${seatIdentity}${NO_VISION_SUFFIX}`;
}

export function formatSubmissionFailure(
  submission: Extract<DraftSubmission, { ok: false }>,
): string {
  if (submission.reason === 'command') {
    return 'A slash command is not a message. Run it from the composer.';
  }
  const config = configStore.get().config;
  return submission.reason === 'no-vision'
    ? config === null
      ? 'Cannot send image: the planner cannot see images. Choose a vision model with /crew plan.'
      : noVisionFeedbackMessage(
          formatSeatIdentity({
            seat: config.planner,
            displayName: resolveSeatDisplayName(config.planner, 'planner', modelCacheStore),
          }),
        )
    : formatAttachmentFailure({
        action: 'send',
        reason: submission.reason,
        path: submission.path,
      });
}

function structureKnownFeedbackMessage(message: string): FeedbackMessageInput {
  return (
    matchKnownFeedbackMessage(message, RESUME_INTERRUPTED_PREFIX, RESUME_INTERRUPTED_SUFFIX) ??
    matchKnownFeedbackMessage(message, SESSION_FAILED_PREFIX, SESSION_FAILED_SUFFIX) ??
    matchKnownFeedbackMessage(message, NO_VISION_PREFIX, NO_VISION_SUFFIX) ??
    message
  );
}

/**
 * The notice Home shows above the box, fitted to the Home width: feedback over a standing
 * preparation problem over a standing notice. A cut notice opens whole on its key, as on the run
 * screen; the standing problem opens on the preparation details instead.
 */
export function layoutHomeNotice(
  feedback: FeedbackState,
  standing: NoticeMessage | undefined,
  problem: PreparationProblem | null,
  width: number,
): { layout: NoticeLayout; details: FeedbackDetails | null } | null {
  const preparation = feedback.message === null && problem !== null;
  const notice =
    feedback.message !== null ? feedback : problem !== null ? preparationNotice(problem) : standing;
  if (notice === undefined || notice.message === null) return null;
  const message = sanitizeTerminalDisplayText(fieldPublication(notice, 'message', notice.message), {
    preserveLineBreaks: true,
  });
  const fitted = structureKnownFeedbackMessage(message);
  // A known message shortens its title to keep its remedy; any other message marks the rows it hides.
  const layout = layoutNotice(fitted, notice.severity, {
    maxWidth: Math.max(1, width),
    maxRows: HOME_NOTICE_ROWS,
    markOmitted: typeof fitted === 'string',
  });
  const key = problem === null ? 'ctrl' : 'alt';
  return { layout, details: !preparation && layout.omittedRows > 0 ? { key, message } : null };
}

// The hint line above the notice slot. A check the user waits on — the start check's status, then
// the running tool check — keeps the line above a notice too, without the drop affordance; the
// hint gives the line to a notice. A focused chat input paints no placeholder
// (segments.ts), so the drop affordance rides the hint line — the one home row that renders while
// the box is live enough to take a drop. It is the optional half of that line: it goes whole, or
// not at all, never clipped. The key that opens a cut notice whole is the last to leave the line.
export function deriveHomeHintLine(opts: {
  active: boolean;
  homeHint: string | undefined;
  status: string | undefined;
  notice: readonly LegendSegment[] | undefined;
  noticeShown: boolean;
  details: string | undefined;
  width: number;
  dropEnabled: boolean;
}): string | null {
  const { active, homeHint, status, notice, noticeShown, details, dropEnabled } = opts;
  if (!active || homeHint === undefined) return null;
  const segments: LegendSegment[] =
    status !== undefined
      ? legendSegments(status)
      : notice !== undefined
        ? [...notice]
        : noticeShown
          ? []
          : legendSegments(homeHint).map((segment) => ({
              ...segment,
              dropOrder: /^(ctrl\+|esc )/u.test(segment.text) ? 1 : 0,
            }));
  if (details !== undefined) segments.push({ text: details, dropOrder: 4 });
  if (segments.length === 0) return null;
  if (status === undefined && !noticeShown && dropEnabled) {
    segments.push({ text: 'drop an image', dropOrder: -1 });
  }
  return fitKeyLegend(segments, opts.width).text;
}
