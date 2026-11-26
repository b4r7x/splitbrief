import { plainUserMessage } from '../../../core/types/user-input.js';
import {
  BACK_HINT,
  fitKeyLegend,
  formatKeyHints,
  legendSegments,
} from '../../../components/key-legend.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { assertNever } from '../../../utils/type-guards.js';
import { ListRows } from '../../../components/list-row/rows.js';
import { cancelBoundaryPause, requestBoundaryPause } from '../run-requests/boundary.js';
import { requestStopNow, requestResume } from '../run-requests/stop-resume.js';
import { requestLeaveSession } from '../run-requests/departure.js';
import { requestEndRun } from '../run-requests/end-run.js';
import { STOP_SHEET_TITLE, type StopRow, type StopRowId } from './options.js';
import { fitInlineMenuFrame, inlineMenuChrome, inlineMenuLayout } from '../inline-menu/layout.js';
import { inlineMenuKeys, inlineMenuLegend } from '../inline-menu/keys.js';
import { InlineMenuPanel } from '../inline-menu/panel.js';
import { useInlineMenuKeys } from '../inline-menu/use-keys.js';

function performStop(id: StopRowId): void {
  switch (id) {
    case 'resume': {
      const refusal = requestResume(plainUserMessage(''));
      if (refusal !== undefined) feedbackStore.setWarning(refusal);
      return;
    }
    case 'leave':
      requestLeaveSession();
      return;
    case 'retry-stop':
    case 'stop-now':
      requestStopNow();
      return;
    case 'pause-after-brief':
      requestBoundaryPause();
      return;
    case 'keep-running':
      cancelBoundaryPause();
      return;
    case 'end-run':
      requestEndRun();
      return;
    default:
      assertNever(id);
  }
}

export function stopSheetFrame(rows: readonly StopRow[], cols: number, maxHeight?: number) {
  const layout = inlineMenuLayout(rows, cols);
  const boxHeight = Math.min(maxHeight ?? layout.height, layout.height);
  const chrome = inlineMenuChrome(boxHeight, layout.bodyRows);
  return {
    width: layout.width,
    innerWidth: layout.innerWidth,
    ...chrome,
    ...fitInlineMenuFrame(layout, boxHeight, chrome.listRows),
    keys: inlineMenuKeys({ focused: true, rowCount: rows.length, listRows: chrome.listRows }),
  };
}

export function StopSheet({
  rows,
  footer,
  frame,
}: {
  rows: readonly StopRow[];
  footer: string | null;
  frame: ReturnType<typeof stopSheetFrame>;
}) {
  const leave = rows.some((row) => row.id === 'leave');
  const title = leave ? 'Session options' : STOP_SHEET_TITLE;
  // The rows' keys come from the table the handler reads; Escape belongs to the app's stop ladder.
  const legend = [
    ...inlineMenuLegend(frame.keys).map(({ text }) => text),
    formatKeyHints([
      leave ? BACK_HINT : { key: 'esc', verb: 'stop' },
      { key: 'tab', verb: 'close' },
    ]),
  ].join(SOFT_SEP);
  const selectedIndex = useInlineMenuKeys<StopRow>({
    items: rows,
    // The run keeps going behind the sheet and the middle row comes and goes with the running
    // brief, so the cursor is pinned to its row id rather than to a slot End run can slide into.
    keyOf: (row) => row.id,
    focused: true,
    listRows: frame.listRows,
    keys: () => frame.keys,
    onSelect: (row) => {
      overlayStore.close();
      performStop(row.id);
    },
    onTab: () => overlayStore.close(),
  });

  const list = frame.lists[selectedIndex];
  return (
    <InlineMenuPanel
      width={frame.width}
      height={frame.height}
      framed={frame.framed}
      focused
      title={
        frame.titled
          ? fitKeyLegend(
              legendSegments(footer === null ? title : `${title} · ${footer}`),
              frame.innerWidth,
            ).text
          : undefined
      }
      legend={frame.legend ? legend : undefined}
    >
      {list !== undefined && (
        <ListRows
          lines={list.lines}
          window={list.window}
          getKey={(i) => rows[i]?.id ?? ''}
          selectedIndex={selectedIndex}
          focused
          rowBudget={frame.listRows}
          width={frame.innerWidth}
        />
      )}
    </InlineMenuPanel>
  );
}
