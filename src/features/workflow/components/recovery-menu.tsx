import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { Box, useInput } from 'ink';
import { useState } from 'react';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import type { RecoveryAction } from '../../../core/schemas/enums.js';
import { slashHandoffPending } from '../slash-handoff.js';
import { InlineMenuPanel } from '../inline-menu/panel.js';
import { useInlineMenuKeys } from '../inline-menu/use-keys.js';
import { PromptBody } from './prompt-body.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { fitRecoveryMenu } from '../prompt-rows/recovery.js';
import { isCommandDraft } from '../../../core/composer/submission.js';
import { isBlankDraft } from '../../../components/composer/draft-view.js';
import { composerLiveStore } from '../../../stores/ui/composer-live.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { haltReadsNoWords } from '../../../core/run-view/halt.js';
import { completionStore } from '../../../stores/ui/completion.js';
import { ListRow } from '../../../components/list-row/row.js';
import { PanelRow } from '../../../components/overlays/row.js';
import { ScrollIndicator } from '../../../components/scroll-indicator.js';
import type { TextSpan } from '../../../components/text-spans.js';

interface RecoveryMenuProps {
  issue: RecoveryIssue;
  width: number;
  clampedBoxRows: number;
  focused: boolean;
  pagingDisabled?: boolean | undefined;
  onFocusChange: (menuFocused: boolean) => void;
  onResolve: (answer: string) => void;
}

export function RecoveryMenu({
  issue,
  width,
  clampedBoxRows,
  focused,
  pagingDisabled,
  onFocusChange,
  onResolve,
}: RecoveryMenuProps) {
  const briefs = runViewStore.use((view) => view.briefs);
  const workspaceKind = runViewStore.use((view) => view.workspaceKind);
  const reviewNone = runViewStore.use((view) => view.reviewNone);
  const stepReadsNone = runViewStore.use(haltReadsNoWords);
  const actions = recoveryMenuRows(issue, briefs, reviewNone, workspaceKind);
  const initialAction = Math.max(
    0,
    actions.findIndex((item) => item.badge !== undefined),
  );
  const commandDraft = composerLiveStore.use((draft) => isCommandDraft(draft.document));
  const composerEmpty = composerLiveStore.use((draft) => isBlankDraft(draft.document));
  const completionOpen = completionStore.use((completion) => completion.open);
  const [position, setPosition] = useState<{
    issueId: string;
    offset: number;
    owner: RecoveryAction | null;
  }>();
  const selected = useInlineMenuKeys({
    items: actions,
    keyOf: (item) => item.action,
    letterOf: (item) => item.key,
    initialIndex: initialAction,
    focused,
    listRows: clampedBoxRows,
    keys: () => fit.keys,
    isVisible: (index) =>
      fit.actionWindow.some(
        (slot) => slot.kind === 'item' && slot.item.row === index && slot.item.part === 0,
      ),
    onSelect: (item) => onResolve(item.key),
    onTab: () => {
      if (!slashHandoffPending()) onFocusChange(false);
    },
  });
  const action = actions[selected]?.action ?? null;
  const currentPage = position?.issueId === issue.id ? position : undefined;
  const pageOwner = currentPage?.owner ?? null;
  const fit = fitRecoveryMenu({
    issue,
    width,
    boxRows: clampedBoxRows,
    actions,
    selected,
    offset: currentPage?.offset ?? 0,
    pageOwner,
    focused,
    reviewNone,
    stepReadsNone,
    commandDraft,
    composerEmpty,
    pagingDisabled,
    completionOpen,
  });
  const owner = fit.pageOffset > 0 && pageOwner === action ? action : null;
  if (currentPage && (currentPage.offset !== fit.pageOffset || currentPage.owner !== owner)) {
    setPosition({ issueId: issue.id, offset: fit.pageOffset, owner });
  }
  const page = fit.keys.page;
  useInput(
    (input, key) => {
      const offset = page?.read(input, key);
      if (typeof offset === 'number') {
        setPosition({
          issueId: issue.id,
          offset,
          owner: offset === 0 ? null : fit.detailsPager ? action : owner,
        });
      }
    },
    { isActive: page !== undefined },
  );

  return (
    <RecoveryMenuPanel
      fit={fit}
      width={width}
      height={clampedBoxRows}
      selected={selected}
      focused={focused}
    />
  );
}

export function RecoveryMenuPanel({
  fit,
  width,
  height,
  selected,
  focused,
}: {
  fit: ReturnType<typeof fitRecoveryMenu>;
  width: number;
  height: number;
  selected: number;
  focused: boolean;
}) {
  const t = useTheme();
  return (
    <InlineMenuPanel
      width={width}
      height={height}
      framed={fit.framed}
      focused={focused}
      legend={fit.legend}
      paddingX={fit.inline ? 0 : undefined}
    >
      <Box flexDirection={fit.inline ? 'row' : 'column'} flexGrow={1}>
        <PromptBody {...fit.summary} />
        {fit.divided && <Text color={t.border}>{'─'.repeat(fit.innerWidth)}</Text>}
        <Box
          flexDirection="column"
          marginLeft={fit.inline && fit.summary.width > 1 ? 1 : 0}
          flexShrink={0}
        >
          {fit.actionWindow.map((slot) => {
            if (slot.kind === 'indicator') {
              return <ScrollIndicator key={slot.direction} show direction={slot.direction} />;
            }
            if (slot.kind !== 'item') return null;
            const { item } = slot;
            const active = focused && item.row === selected;
            const right: TextSpan[] = [
              ...(item.trailing
                ? (item.trailingParts ?? [{ text: item.trailing, tone: 'textDim' as const }])
                : []),
              ...(slot.scrollMark
                ? [{ text: ` ${slot.scrollMark}`, color: t.scrollIndicator }]
                : []),
              ...(slot.cutMark ? [{ text: slot.cutMark, tone: 'textDim' as const }] : []),
            ];
            return (
              <PanelRow key={`${item.row}:${item.part}`} active={active}>
                <ListRow
                  line={{
                    ...item,
                    trailing: right.map(({ text }) => text).join(''),
                    trailingParts: right.length > 0 ? right : undefined,
                  }}
                  selected={active}
                  width={slot.width}
                  clipped={slot.clippedRows !== undefined}
                />
              </PanelRow>
            );
          })}
        </Box>
      </Box>
    </InlineMenuPanel>
  );
}
