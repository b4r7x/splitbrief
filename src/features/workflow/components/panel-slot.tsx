import type { RunRecord } from '../../../core/sessions/run/record.js';
import type { usePanels } from '../hooks/workflow-screen/use-panels.js';
import { ResultMenu, type ResultMenuProps } from '../result/menu.js';
import { showRunDiff } from '../result/show-diff.js';
import { StopSheet } from '../stop/sheet.js';

/** The menu above the composer: the stop sheet, or else the result menu of a run ready to apply. */
export function PanelSlot({
  stop,
  ready,
  panels,
  result,
  keysHeldAbove,
  onCommand,
}: {
  stop: Parameters<typeof StopSheet>[0] | undefined;
  ready: RunRecord | undefined;
  panels: ReturnType<typeof usePanels>;
  result: Pick<ResultMenuProps, 'layout' | 'frame'> | undefined;
  keysHeldAbove: boolean;
  onCommand: (raw: string) => void;
}) {
  if (stop !== undefined) return <StopSheet {...stop} />;
  if (result === undefined) return null;
  return (
    <ResultMenu
      {...result}
      onPage={panels.setResultOffset}
      onConfirmingChange={panels.setConfirming}
      focused={panels.result.focused && !keysHeldAbove}
      onFocusChange={panels.result.setMenu}
      onCommand={onCommand}
      onShowDiff={() => {
        if (ready !== undefined) void showRunDiff(ready);
      }}
    />
  );
}
