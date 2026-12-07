import {
  preparationNotice,
  type PreparationProblem,
} from '../../../components/preparation-problem.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { Box } from 'ink';
import { SOFT_SEP } from '../../../core/separators.js';
import { COMMAND_PALETTE_CHORD } from '../../../core/keybindings/registry.js';
import type { FeedbackState } from '../../../stores/ui/feedback.js';
import { approvalPromptStore } from '../../../stores/prompts/approval.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { fieldPublication } from '../../../utils/display-text/publication.js';
import { sanitizeTerminalDisplayText } from '../../../utils/display-text/sanitize.js';
import {
  getReviewDocumentPromptRows,
  type ReviewArtifact,
} from '../prompt-rows/review-document.js';
import { getReviewPanelBudget } from '../layout/rect.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { controlsStore } from '../../../stores/ui/controls.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import {
  fitKeyLegend,
  KEY_LEGEND_LEADING,
  legendSegments,
} from '../../../components/key-legend.js';
import { MARK_SLOT_CELLS } from '../../../components/row-leading.js';
import { layoutNotice, Notice, type NoticeLayout } from '../../../components/notice.js';
import { hintStateSeverity, resolveInputHint } from '../input-hints.js';
import { questionPromptStore } from '../../../stores/prompts/question.js';
import type { FeedbackDetails } from '../../../hooks/use-feedback-details-key.js';
import { useStopByline } from '../stop/use-byline.js';

// The keys a run answers to while it is working. `esc` opens the stop sheet rather than stopping,
// so the word on the row is the sheet, not the stop.
export const RUNNING_LEGEND = `esc stop options${SOFT_SEP}ctrl+c stop now${SOFT_SEP}${COMMAND_PALETTE_CHORD} commands${SOFT_SEP}/help`;

function summarizeDisplayLine(text: string): string {
  const safeText = sanitizeTerminalDisplayText(text, { preserveLineBreaks: true });
  return (
    safeText
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

// A notice takes the rows it needs up to this many, frame included, two less than on home, so a
// halt panel above keeps every action at 60x18: one text row keeps its frame, more drop it.
const NOTICE_MAX_ROWS = 3;

export function workflowNoticeBudget(
  cols: number,
  rows: number,
  inputRows: number,
  artifact: ReviewArtifact | null,
  confirms: readonly string[],
): number {
  if (artifact === null) return NOTICE_MAX_ROWS;
  const actions = getReviewDocumentPromptRows(artifact, confirms, cols, 0);
  const room = getReviewPanelBudget({ rows, inputRows, feedbackRows: 0 }) - actions;
  return Math.max(1, Math.min(room, NOTICE_MAX_ROWS));
}

// A continuation uses bars to keep the transcript in place when the cause fits on the legend row.
export function layoutWorkflowFeedback(
  feedback: FeedbackState,
  terminalCols: number,
  problem: PreparationProblem | null,
  maxRows: number,
): { layout: NoticeLayout; details: FeedbackDetails | null } | null {
  const standing = feedback.message === null && problem !== null;
  const notice = standing ? preparationNotice(problem) : feedback;
  if (notice.message === null) return null;
  const message = sanitizeTerminalDisplayText(fieldPublication(notice, 'message', notice.message), {
    preserveLineBreaks: true,
  }).trim();
  if (!message) return null;
  const key = problem === null ? 'ctrl' : 'alt';
  const layout = layoutNotice(message, notice.severity, {
    maxWidth: getChromeContentWidth(terminalCols),
    maxRows,
    frame: !standing,
    markOmitted: true,
  });
  return { layout, details: !standing && layout.omittedRows > 0 ? { key, message } : null };
}

export function getFeedbackRows(input: { notice: NoticeLayout | null; panelOwnsLegend: boolean }) {
  return input.notice?.height ?? (input.panelOwnsLegend ? 0 : 1);
}

export function FeedbackRow({
  inputHint = '',
  keyHint = '',
  panelOwnsLegend = false,
  notice = null,
}: {
  inputHint?: string | undefined;
  /** A caller's key legend — the row's own mark grammar, not a message's. */
  keyHint?: string | undefined;
  panelOwnsLegend?: boolean | undefined;
  notice?: NoticeLayout | null | undefined;
}) {
  const inputMode = controlsStore.use((s) => s.inputMode);
  const questions = questionPromptStore.use((s) => s.questions);
  const approvalPending = approvalPromptStore.use((s) => s.status === 'pending');
  const running = lifecycleStore.use((s) => s.status === 'running');
  const stopped = useStopByline();
  const terminalCols = terminalSizeStore.use((s) => s.cols);
  const cols = getChromeContentWidth(terminalCols);
  const t = useTheme();

  // A panel that is on screen owns the legend. Anything this row could add beside it would either
  // repeat a key the panel already names or advertise one the panel has taken away. Question mode
  // owns the row only while a question panel is on screen (questions?.length !== 0): undefined
  // means a recovery or hint panel is up, and [] means Esc closed the round or the reply is prose.
  const owned =
    approvalPending ||
    inputMode === 'review' ||
    (inputMode === 'question' && questions?.length !== 0);
  // One cell short of the edge: a legend that ends in the last column reads as cut off even when
  // every token it names is whole. The leading is spent before the keys are fitted.
  const legendWidth = cols - 1 - KEY_LEGEND_LEADING.length;
  const runningHint = running ? fitKeyLegend(legendSegments(RUNNING_LEGEND), legendWidth).text : '';
  // A seat change stops nothing, so the run keeps the keys it answers to after the seat's words.
  const stopHint =
    stopped === null || stopped.hint === ''
      ? ''
      : fitKeyLegend(
          legendSegments(
            stopped.parts.length === 0 && runningHint !== ''
              ? `${stopped.hint}${SOFT_SEP}${RUNNING_LEGEND}`
              : stopped.hint,
          ),
          legendWidth,
        ).text;

  if (getFeedbackRows({ notice, panelOwnsLegend }) === 0) return null;
  if (notice !== null) return <Notice layout={notice} />;
  const keyHintFitted = fitKeyLegend(legendSegments(keyHint), legendWidth).text;
  let word = '';
  let isLegend = false;
  if (!owned) {
    if (stopHint !== '') {
      word = stopHint;
      isLegend = true;
    } else if (keyHintFitted !== '') {
      word = keyHintFitted;
      isLegend = true;
    } else {
      const inputWord = fitKeyLegend(
        legendSegments(summarizeDisplayLine(resolveInputHint({ inputHint, inputMode }))),
        cols - MARK_SLOT_CELLS,
      ).text;
      if (inputWord !== '') word = inputWord;
      else if (runningHint !== '') {
        word = runningHint;
        isLegend = true;
      }
    }
  }
  // A hint that opens with `Failed` keeps the state-word voice.
  const severity = word !== '' ? hintStateSeverity(word) : null;
  const wordColor = severity === 'error' ? t.error : severity === 'warning' ? t.warning : null;
  const lead = word === '' ? '' : isLegend ? KEY_LEGEND_LEADING : ' '.repeat(MARK_SLOT_CELLS);

  return (
    <Box flexDirection="column" height={1} flexShrink={0}>
      {word &&
        (wordColor !== null ? (
          <StateWordVoice lead={lead} text={word} color={wordColor} />
        ) : (
          <Text color={t.textDim}>
            {lead}
            {word}
          </Text>
        ))}
    </Box>
  );
}

function StateWordVoice({
  lead,
  text,
  color,
}: {
  lead: string;
  text: string;
  color: string | undefined;
}) {
  const t = useTheme();
  const spaceIndex = text.indexOf(' ');
  if (spaceIndex === -1) {
    return (
      <Text>
        <Text color={t.textDim}>{lead}</Text>
        <Text color={color}>{text}</Text>
      </Text>
    );
  }
  return (
    <Text>
      <Text color={t.textDim}>{lead}</Text>
      <Text color={color}>{text.slice(0, spaceIndex)}</Text>
      <Text color={t.textDim}>{text.slice(spaceIndex)}</Text>
    </Text>
  );
}
