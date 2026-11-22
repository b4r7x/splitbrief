import { useRef, useState } from 'react';
import { rotateIndex } from '../../../utils/indexing.js';

interface SelectionState {
  key: string;
  index: number;
}

type SelectionSnapshot = {
  selectionKey: string;
  itemCount: number;
};

type SelectedSnapshot<TSnapshot extends SelectionSnapshot> = TSnapshot & {
  effectiveSelectedIndex: number;
};

export function useCompletionSelection<TSnapshot extends SelectionSnapshot>(
  snapshot: TSnapshot,
  initialIndex: -1 | 0 = 0,
) {
  const [selection, setSelection] = useState<SelectionState>({
    key: snapshot.selectionKey,
    index: initialIndex,
  });
  let selectedIndex = selection.index;
  if (selection.key !== snapshot.selectionKey) {
    selectedIndex = initialIndex;
    setSelection({ key: snapshot.selectionKey, index: selectedIndex });
  }
  const effectiveSelectedIndex = Math.min(selectedIndex, Math.max(0, snapshot.itemCount - 1));
  const latestRef = useRef<SelectedSnapshot<TSnapshot> | null>(null);
  latestRef.current = { ...snapshot, effectiveSelectedIndex };

  function moveSelection(latest: SelectedSnapshot<TSnapshot>, direction: -1 | 1): void {
    if (latest.itemCount === 0) return;
    const selected = latest.effectiveSelectedIndex;
    const from = selected === -1 && direction === -1 ? 0 : selected;
    setSelection({
      key: latest.selectionKey,
      index: rotateIndex(from, latest.itemCount, direction),
    });
  }

  return { effectiveSelectedIndex, latestRef, moveSelection };
}
