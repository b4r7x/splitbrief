import { planListRows, type ListRowModel } from '../../list-row/plan.js';
import { ListRow } from '../../list-row/row.js';
import { CompletionPanel } from './panel.js';

export function CompletionList({
  rows,
  width,
  footer,
  selectedIndex,
  maxVisible,
  above,
}: {
  rows: readonly ListRowModel[];
  width: number;
  footer: string;
  selectedIndex: number;
  maxVisible: number;
  above?: boolean | undefined;
}) {
  const room = Math.max(1, width - 4);
  let lines = planListRows(rows, { width: room });
  if (lines.length > maxVisible) {
    const gutter = String(rows.length).length + 4;
    lines = planListRows(rows, { width: Math.max(1, room - gutter), scrollGutter: true });
  }
  if (lines.length === 0) return null;
  return (
    <CompletionPanel
      width={width}
      above={above}
      items={lines}
      selectedIndex={selectedIndex}
      entryIndex={(line) => line.row}
      maxVisible={maxVisible}
      footer={footer}
      itemKey={(line) => `${line.row}:${line.part}`}
      renderRow={({ item, clipped }) => (
        <ListRow line={item} selected={item.row === selectedIndex} clipped={clipped} />
      )}
    />
  );
}
