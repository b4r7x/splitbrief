import { PanelSurface } from '../../../../components/overlays/surface.js';
import { ThemeText as Text, useTheme } from '../../../../components/theme.js';
import { Box, useInput } from 'ink';
import { ListRows } from '../../../../components/list-row/rows.js';
import { planListRows } from '../../../../components/list-row/plan.js';
import { inlineMenuPageKeys } from '../../inline-menu/keys.js';
import { APPROVAL_HORIZONTAL_CHROME } from '../../prompt-rows/measure.js';
import { RuleHeader } from '../../../../components/rule-header.js';
import { OverlayPanel } from '../../../../components/overlays/panel.js';
import { borderStyleFor, glyph } from '../../../../lib/glyphs.js';
import { withMark } from '../prompt-body.js';
import { closeApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import {
  CONFIRM_QUESTION,
  CONFIRM_REASON_HINTS,
  CONFIRM_REASON_OPTIONAL,
  IRREVERSIBLE_NOTE,
  CHOOSE_HINTS,
  approvalTitle,
  confirmNudge,
  getApprovalConfirmLabel,
  getConfirmOptions,
  isIrreversibleActionClass,
} from '../../prompt-rows/approval.js';
import {
  confirmMark,
  fitConfirmPanel,
  textOfFirstFact,
  type ConfirmFrame,
} from '../../prompt-rows/confirm-panel.js';
import {
  INITIAL_CONFIRM_KEY_STATE,
  confirmKeyStep,
  confirmRowStep,
  type ConfirmKeyResult,
} from '../../prompt-rows/confirm-keys.js';
import type { TieredApprovalRequest } from '../../../../core/approval/types.js';
import { fitKeyLegend, legendSegments } from '../../../../components/key-legend.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { FACT_INDENT } from '../../recovery/prompt-text.js';
import { useKeyState } from '../../../../hooks/use-key-state.js';

export const PROMPT_ZONE_Z = 50;

interface ConfirmApprovalPromptProps {
  request: TieredApprovalRequest;
  frame: ConfirmFrame;
  promptRows: number;
  clampedBoxRows?: number | undefined;
  isActive: boolean;
  /**
   * False while an overlay or the command list covers the panel: no page key turns its facts, and
   * no mark names one.
   */
  pagesActive: boolean;
  /** False while the composer keeps the keys: the rows keep their letters and hide the cursor. */
  focused: boolean;
  /** True in a phase where the composer's plain words queue for a seat (`isQueuePhase`). */
  composerLegend: string;
  onComposerFocus?: (() => void) | undefined;
  graceUntil: number;
}

export function ConfirmApprovalPrompt({
  request,
  frame,
  promptRows,
  clampedBoxRows,
  isActive,
  pagesActive,
  focused,
  composerLegend,
  onComposerFocus,
  graceUntil,
}: ConfirmApprovalPromptProps) {
  const [keys, setKeys, latestKeys] = useKeyState(INITIAL_CONFIRM_KEY_STATE);
  const t = useTheme();
  const rows = terminalSizeStore.use((s) => s.rows);
  // A page that gives the panel no region gives it the terminal.
  const boxRows = Math.min(promptRows, clampedBoxRows ?? rows);
  const fit = fitConfirmPanel({
    actionClass: request.actionClass,
    actionDescription: request.actionDescription,
    frame,
    boxRows,
  });
  const irreversible = isIrreversibleActionClass(request.actionClass);
  const options = getConfirmOptions(request.actionClass);
  const [scrollOffset, setScrollOffset, latestScrollOffset] = useKeyState<number | null>(null);
  const scroll = fit.scroll;
  const last = scroll ? Math.max(0, scroll.lines.length - scroll.height) : 0;
  const positionAt = (offset: number | null) =>
    scroll ? Math.min(offset ?? scroll.start, last) : 0;
  // In a list of one row the pages ride beside the highlighted option, and the reason row takes
  // the opening option's place, so a page is in view only beside a row that carries one.
  const besideRow = keys.step === 'choose' && fit.options === 1 ? keys.selectedIndex : 0;
  const pageInView = fit.beside === undefined || fit.beside.rows[besideRow] === true;
  // The page keys turn the facts in both steps, and also while the composer keeps the keys, where
  // nothing else reads them; the mark names them, the reader takes them and the rows show the page
  // they turn to, all from this one object.
  const pageKeysAt = (offset: number | null) =>
    inlineMenuPageKeys(
      pagesActive && pageInView && scroll
        ? { kind: 'inline', start: positionAt(offset), pageSize: scroll.height, last }
        : undefined,
      isActive,
    );
  const pageKeys = pageKeysAt(scrollOffset);
  const position = positionAt(scrollOffset);
  const page =
    scroll && scrollOffset !== null ? scroll.lines.slice(position, position + scroll.height) : null;
  const shownFacts = (fit.beside ? null : page) ?? fit.subject;
  const titleTone = irreversible ? 'error' : 'warning';
  const tone = t[titleTone];
  const title = approvalTitle(request.actionClass);
  // A mark exists only with the key it names.
  const mark = fit.mark &&
    pageKeys && {
      ...fit.mark,
      text: confirmMark({
        hidden: fit.hidden,
        paged: page !== null,
        key: pageKeys.label,
        width: fit.mark.width,
        room: fit.mark.room,
      }),
    };
  const optionMark = mark?.slot === 'option' ? `${FACT_INDENT}${mark.text}` : '';
  // The list keeps one width while pages turn, so its own mark stays in place.
  const listWidth =
    frame.width -
    (page && mark?.slot === 'option'
      ? getTerminalCellWidth(FACT_INDENT) + mark.width
      : getTerminalCellWidth(optionMark));
  // An option row that the fit pages beside holds the action with the option, and a title with no
  // row of its own rides on its option row in its tone; that row ends at its list mark.
  const rowAction = page?.[0] ?? textOfFirstFact(request);
  const lines = planListRows(
    options.map((option, index) => {
      const rowTitle = fit.rowTitles[index] ?? '';
      const action = fit.beside?.rows[index] ? rowAction : '';
      if (rowTitle === '' && action === '') return option;
      return {
        ...option,
        name: option.name + SOFT_SEP + rowTitle + action,
        nameParts: [
          { text: option.name + SOFT_SEP, tone: 'text' },
          { text: rowTitle, tone: titleTone },
          { text: action, tone: 'text' },
        ],
      };
    }),
    { width: listWidth, end: fit.titleRows > 0 },
  );
  // The reason row takes the opening option's place and its title, and the typed reason gives way
  // before a page of the facts.
  const reasonTitle = fit.rowTitles[0] ?? '';

  const apply = (result: ConfirmKeyResult): void => {
    if (result.kind === 'answer') closeApprovalPrompt(result.answer);
    else setKeys(result.state);
  };

  useInput(
    (input, key) => {
      if (Date.now() < graceUntil) return;
      const offset = pageKeysAt(latestScrollOffset())?.read(input, key);
      if (offset !== undefined) setScrollOffset(offset);
    },
    { isActive: pageKeys !== undefined },
  );

  useInput(
    (input, key) => {
      if (Date.now() < graceUntil) return;
      if (keys.step === 'choose' && key.tab && onComposerFocus) {
        onComposerFocus();
        return;
      }
      apply(
        confirmKeyStep(latestKeys(), input, key, {
          actionClass: request.actionClass,
          optionRows: fit.options,
        }),
      );
    },
    { isActive },
  );

  const body = (
    <PanelSurface
      flexDirection="column"
      {...(fit.framed && {
        borderStyle: borderStyleFor('bold'),
        borderColor: irreversible ? t.error : t.border,
      })}
      // A card pads the panel itself.
      paddingX={fit.framed ? 1 : frame.kind === 'box' ? 2 : 0}
      height={fit.bodyRows}
      width={frame.kind === 'box' ? frame.width + APPROVAL_HORIZONTAL_CHROME : '100%'}
      overflow="hidden"
      flexShrink={0}
    >
      {fit.titleRows > 0 &&
        withMark(
          <Text wrap={fit.titleRows === 1 ? 'truncate' : 'wrap'} color={tone}>
            {title}
          </Text>,
          mark?.slot === 'title' ? mark.text : undefined,
          'title',
          t,
        )}
      {fit.gaps.title && <Text> </Text>}
      {!page && fit.label && (
        <Text color={t.text}>{getApprovalConfirmLabel(request.actionClass)}</Text>
      )}
      {shownFacts.length > 0 && (
        <Text color={t.text} bold>
          {shownFacts.join('\n')}
        </Text>
      )}
      {mark?.slot === 'row' && <Text color={t.textDim}>{mark.text}</Text>}
      {/* Every gate wears the same heavy rule, so weight alone cannot tell an irreversible one apart —
          and it has to be told apart, because `y` is the primary key on one panel and a refused key on
          the other. The banded warning is the silhouette no other gate has, and it is shape, not hue, so
          it survives a terminal with the colour stripped out. */}
      {!page && irreversible && fit.note ? (
        <RuleHeader label={IRREVERSIBLE_NOTE} width={frame.width} labelColor={t.error} />
      ) : null}
      {fit.gaps.options && <Text> </Text>}
      {keys.step === 'choose' ? (
        <>
          <Box flexDirection="row" flexShrink={0}>
            <Box flexDirection="column" flexShrink={0} width={listWidth}>
              <ListRows
                lines={lines}
                focused={focused && isActive}
                selectedIndex={keys.selectedIndex}
                getKey={(i) => options[i]?.key ?? ''}
                rowBudget={fit.options}
                width={listWidth}
                rowZonePrefix="confirm-option"
                rowZoneZ={PROMPT_ZONE_Z}
                onActivate={
                  isActive
                    ? (index) => {
                        const option = options[index];
                        if (option) apply(confirmRowStep(latestKeys(), option.key));
                      }
                    : undefined
                }
              />
            </Box>
            {optionMark && <Text color={t.textDim}>{optionMark}</Text>}
          </Box>
          <Box flexGrow={1} minHeight={fit.gaps.legend ? 1 : 0} />
          {fit.legend &&
            (keys.nudged ? (
              <Text color={t.warning}>
                {fitKeyLegend(legendSegments(confirmNudge(request.actionClass)), frame.width).text}
              </Text>
            ) : (
              <Text color={t.textDim}>
                {
                  fitKeyLegend(legendSegments(focused ? CHOOSE_HINTS : composerLegend), frame.width)
                    .text
                }
              </Text>
            ))}
        </>
      ) : (
        <>
          {fit.question && <Text color={t.text}>{CONFIRM_QUESTION}</Text>}
          <Box height={1} overflow="hidden">
            {/* The typed reason gives way first, never the warning, a page, the mark or the cursor. */}
            <Box flexShrink={0}>
              <Text color={t.text}>{`${glyph('prompt')} `}</Text>
            </Box>
            <Text color={t.text} wrap="truncate-end">
              {keys.reason}
            </Text>
            <Box flexShrink={0}>
              <Text color={t.text}>{glyph('liveBar')}</Text>
            </Box>
            {reasonTitle && (
              <Box flexShrink={0}>
                <Text color={t.textDim}>
                  {SOFT_SEP}
                  <Text color={tone}>{reasonTitle}</Text>
                </Text>
              </Box>
            )}
            {fit.beside && (
              <Box
                flexGrow={1}
                flexShrink={0}
                flexBasis={(reasonTitle ? 0 : getTerminalCellWidth(SOFT_SEP)) + fit.beside.width}
                overflow="hidden"
              >
                <Text color={t.textDim} wrap="truncate-end">
                  {reasonTitle ? '' : SOFT_SEP}
                  {rowAction}
                </Text>
              </Box>
            )}
            {optionMark && (
              <Box flexShrink={0}>
                <Text color={t.textDim}>{optionMark}</Text>
              </Box>
            )}
          </Box>
          {fit.question && <Text color={t.textDim}>{CONFIRM_REASON_OPTIONAL}</Text>}
          <Box flexGrow={1} minHeight={fit.gaps.legend ? 1 : 0} />
          {fit.legend && <Text color={t.textDim}>{CONFIRM_REASON_HINTS}</Text>}
        </>
      )}
    </PanelSurface>
  );
  return frame.kind === 'box' ? (
    body
  ) : (
    <OverlayPanel
      title={frame.card.title}
      density={frame.card.density}
      paddingY={fit.card.padding ? 1 : 0}
      titleSpacing={fit.card.titleGap ? 'gap' : 'tight'}
    >
      {body}
    </OverlayPanel>
  );
}
