import { OverlayPanel } from '../../components/overlays/panel.js';
import { ScrollableDocument } from '../../components/scrollable-document/document.js';
import { getScrollViewportContentWidth } from '../../components/scrollbar.js';
import { ThemeText } from '../../components/theme.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { wrapPathAware } from '../../utils/display-text/wrap.js';

export function FeedbackDetailsOverlay() {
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

  return (
    <OverlayPanel
      title="Notice details"
      density={density}
      hint={overflows ? 'esc close · ↑↓ scroll' : 'esc close'}
    >
      <ScrollableDocument
        rows={lines.map((line, index) => ({
          key: String(index),
          node: <ThemeText wrap="truncate-end">{line || ' '}</ThemeText>,
        }))}
        height={Math.min(height, lines.length)}
        width={innerWidth}
        lineKeys="plain"
        showScrollIndicators={false}
        showScrollbar
        barColumn="padding"
      />
    </OverlayPanel>
  );
}
