import { useState } from 'react';
import { useInput } from 'ink';

interface UseCompletionNavigationOptions<TSnapshot> {
  isActive: boolean;
  latestRef: { current: TSnapshot | null };
  hasItems: (latest: TSnapshot) => boolean;
  onMove: (latest: TSnapshot, direction: -1 | 1) => void;
  onSelect: (latest: TSnapshot) => void;
  onEscape: (latest: TSnapshot) => void;
  onTab?: (latest: TSnapshot) => void;
  onReturn?: (latest: TSnapshot) => void;
}

export function useCompletionNavigation<TSnapshot>(
  options: UseCompletionNavigationOptions<TSnapshot>,
): { inputKey: number; bumpInputKey: () => void; acceptReturn: () => void } {
  const [inputKey, setInputKey] = useState(0);
  const bumpInputKey = () => setInputKey((k) => k + 1);
  const acceptReturn = () => {
    const latest = options.latestRef.current;
    if (!options.isActive || !latest) return;
    if (options.onReturn) options.onReturn(latest);
    else if (options.hasItems(latest)) options.onSelect(latest);
  };
  useInput(
    (_input, key) => {
      const latest = options.latestRef.current;
      if (!latest) return;
      if (key.escape) {
        options.onEscape(latest);
        return;
      }
      if (!options.hasItems(latest)) return;
      if (key.upArrow) {
        options.onMove(latest, -1);
        return;
      }
      if (key.downArrow) {
        options.onMove(latest, 1);
        return;
      }
      if (key.tab) {
        (options.onTab ?? options.onSelect)(latest);
      }
    },
    { isActive: options.isActive },
  );
  return { inputKey, bumpInputKey, acceptReturn };
}
