import { useState } from 'react';
import { CLOSE_HINT, formatKeyHints, scrollHint } from '../../components/key-legend.js';
import { OverlayPanel } from '../../components/overlays/panel.js';
import { ScrollableDocument } from '../../components/scrollable-document/document.js';
import { getScrollViewportContentWidth } from '../../components/scrollbar.js';
import { ThemeText } from '../../components/theme.js';
import { type ScrollLineKeyMode, scrollReach } from '../../core/keybindings/scroll.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { wrapPathAware } from '../../utils/display-text/wrap.js';

const LINE_KEYS: ScrollLineKeyMode = 'plain';

export function FeedbackDetailsOverlay() {
  const [offset, setOffset] = useState(0);
  const message = overlayStore.use((state) => state.focus ?? '');
  const { cols, rows } = terminalSizeStore.use((state) => state);
  const density = 'roomy';
  const { innerRows, innerWidth } = overlayRect({ cols, rows, density });
  const height = Math.max(1, innerRows - 4);
  const full = wrapPathAware(message, innerWidth).split('\n');
  const overflows = full.length > height;
  const lines = overflows
    ? wrapPathAware(message, getScrollViewportContentWidth(innerWidth, 'padding')).split('\n')
    : full;
  const viewHeight = Math.min(height, lines.length);
  const last = lines.length - viewHeight;
  const scroll = scrollHint(LINE_KEYS, scrollReach(offset, last));

  return (
    <OverlayPanel
      title="Notice details"
      density={density}
      hint={formatKeyHints([scroll, CLOSE_HINT].filter((hint) => hint !== undefined))}
    >
      <ScrollableDocument
        rows={lines.map((line, index) => ({
          key: String(index),
          node: <ThemeText wrap="truncate-end">{line || ' '}</ThemeText>,
        }))}
        height={viewHeight}
        width={innerWidth}
        lineKeys={LINE_KEYS}
        scrollOffset={offset}
        onScrollOffsetChange={setOffset}
        showScrollIndicators={false}
        showScrollbar
        barColumn="padding"
      />
    </OverlayPanel>
  );
}
