import type { InputMode } from '../../core/navigation/types.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { stopStore } from '../../stores/workflow/stop.js';
import { layoutInputRows } from '../input/rows.js';
import {
  computeComposerHintBudget,
  computeComposerInputColumns,
  fitComposerHintKeys,
} from './hint-zones.js';
import { placeholderForMode } from './prompt-mode.js';
import type { ComposerEditor } from './use-editor.js';

/** What the composer's box shows around the draft. */
export interface ComposerInputProps {
  mode: InputMode;
  hint: string;
  width?: number | undefined;
  disabled?: boolean | undefined;
  /** Home keeps its example under the caret; a chat input hides it the moment it is focused. */
  keepPlaceholderWhileFocused?: boolean | undefined;
  boxHints?: { keys: string } | undefined;
  inputPaddingX?: number | undefined;
}

/** The box around the draft: its width, its key hints, the text columns, the placeholder, the focus. */
export function useComposerInputFrame({
  mode,
  hint,
  width,
  disabled,
  keepPlaceholderWhileFocused,
  boxHints,
  inputPaddingX = 1,
}: ComposerInputProps) {
  const cols = terminalSizeStore.use((state) => state.cols);
  const stopping = stopStore.use((state) => state.intent !== 'none');
  const lifecycleRunning = lifecycleStore.use((state) => state.status === 'running');
  const boxWidth = width ?? cols;
  const hintKeys = fitComposerHintKeys(
    boxHints?.keys ?? '',
    computeComposerHintBudget({ boxWidth, paddingX: inputPaddingX }),
  );
  return {
    boxWidth,
    paddingX: inputPaddingX,
    hintKeys,
    columns: computeComposerInputColumns({ boxWidth, paddingX: inputPaddingX, hintKeys }),
    placeholder: placeholderForMode({ mode, stopping, hint }),
    focus: disabled !== true,
    keepPlaceholderWhileFocused: keepPlaceholderWhileFocused === true || lifecycleRunning,
  };
}

/**
 * The input rows the composer shows for the editor's draft, up to `maxRows`. The screen lays its
 * body out around them and the composer paints them, in the render that changed the draft.
 */
export function useComposerInputRows(
  editor: Pick<ComposerEditor, 'view' | 'caret'>,
  input: ComposerInputProps,
  maxRows = 6,
): number {
  const frame = useComposerInputFrame(input);
  return layoutInputRows({
    value: editor.view.text,
    cursorIndex: editor.caret,
    placeholder: frame.placeholder,
    focus: frame.focus,
    keepPlaceholderWhileFocused: frame.keepPlaceholderWhileFocused,
    showCursor: true,
    columns: frame.columns,
    rows: 1,
    maxRows,
  }).visibleRows;
}
