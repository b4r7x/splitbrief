import { segmentsForRowText } from '../../../utils/display-text/width.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { useInput } from 'ink';
import { fitKeyLegend, legendSegments } from '../../../components/key-legend.js';
import { inlineMenuLegend } from '../inline-menu/keys.js';
import { InlineMenuPanel } from '../inline-menu/panel.js';
import { useInlineMenuKeys } from '../inline-menu/use-keys.js';
import { ListRows } from '../../../components/list-row/rows.js';
import { TextSpans } from '../../../components/text-spans.js';
import {
  type resultMenuFrame,
  type resultMenuLayout,
  resultRowCommand,
  type ResultRow,
} from './options.js';

export interface ResultMenuProps {
  layout: ReturnType<typeof resultMenuLayout>;
  frame: ReturnType<typeof resultMenuFrame>;
  focused: boolean;
  onPage: (offset: number | null) => void;
  onConfirmingChange: (confirming: boolean) => void;
  onFocusChange: (menuFocused: boolean) => void;
  onCommand: (raw: string) => void;
  onShowDiff: () => void;
}

export function ResultMenu(props: ResultMenuProps) {
  return <ResultMenuBody key={props.layout.confirming ? 'confirm' : 'menu'} {...props} />;
}

function ResultMenuBody({
  layout,
  frame,
  focused,
  onPage,
  onConfirmingChange,
  onFocusChange,
  onCommand,
  onShowDiff,
}: ResultMenuProps) {
  const t = useTheme();
  const { rows, innerWidth } = layout;
  const { keys } = frame;
  useInput(
    (input, key) => {
      const next = keys.page?.read(input, key);
      if (next !== undefined) onPage(next);
    },
    { isActive: keys.page !== undefined },
  );

  const selectedIndex = useInlineMenuKeys<ResultRow>({
    items: rows,
    keyOf: (row) => row.id,
    focused,
    listRows: frame.listRows,
    keys: () => keys,
    onSelect: (row) => {
      if (row.id === 'apply' && layout.override) {
        onConfirmingChange(true);
        return;
      }
      if (row.id === 'back') {
        onConfirmingChange(false);
        return;
      }
      if (row.id === 'show-diff') {
        onShowDiff();
        return;
      }
      const command = resultRowCommand(row.id);
      if (command !== null) onCommand(command);
      if (row.id === 'confirm-apply') onConfirmingChange(false);
    },
    onTab: () => onFocusChange(false),
  });

  const list = frame.lists[selectedIndex];
  const legend = fitKeyLegend(inlineMenuLegend(keys), innerWidth).text;
  const titleParts = layout.title;
  const title = fitKeyLegend(
    legendSegments(titleParts.map((part) => part.text).join('')),
    innerWidth,
  ).text;
  return (
    <InlineMenuPanel
      width={layout.width}
      height={frame.height}
      framed={frame.framed}
      focused={focused}
      title={frame.titled ? <TextSpans parts={segmentsForRowText(titleParts, title)} /> : undefined}
      legend={frame.legend ? legend : undefined}
    >
      {frame.body.map((line, index) => (
        <Text key={index} color={t.text}>
          {line}
        </Text>
      ))}
      {frame.mark && <Text color={t.textDim}>{frame.mark}</Text>}
      {list !== undefined && (
        <ListRows
          lines={list.lines}
          window={list.window}
          getKey={(i) => rows[i]?.id ?? ''}
          selectedIndex={selectedIndex}
          focused={focused}
          rowBudget={frame.listRows}
          width={innerWidth}
        />
      )}
    </InlineMenuPanel>
  );
}
