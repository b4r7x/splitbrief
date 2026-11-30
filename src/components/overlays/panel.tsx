import { ThemeText as Text, useTheme } from '../theme.js';
import type { ReactNode } from 'react';
import { Box } from 'ink';
import { PanelSurface } from './surface.js';
import { borderStyleFor } from '../../lib/glyphs.js';
import { fitKeyLegend, legendSegments } from '../key-legend.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { type OverlayDensity, overlayRect } from '../../core/navigation/overlay-rect.js';
import { useStores } from '../../stores/use-many.js';
import { RuleHeader } from '../rule-header.js';
import { detailTextRows } from './detail.js';
import { truncateTerminalDisplayText } from '../../utils/display-text/truncate.js';

/** The card a page asks a body to paint itself in, so the body can budget the card's rows. */
export interface OverlayCard {
  title: string;
  density: OverlayDensity;
}

/** What the panel tells about the selected row, in a block of the `rows` `overlayDetailRows` gives. */
interface OverlayDetail {
  label: string;
  text: readonly string[];
  rows: number;
}

interface OverlayPanelProps {
  title?: string | undefined;
  hint?: string | undefined;
  /** Stands on the legend at one height, so the rows the body leaves free stay above it. */
  detail?: OverlayDetail | undefined;
  /** `tight` buys back the blank row under the title for panels that budget their own body rows. */
  titleSpacing?: 'gap' | 'tight' | undefined;
  /** `0` buys back the blank rows inside the border, for a body that budgets its own rows. */
  paddingY?: 0 | 1 | undefined;
  density: OverlayDensity;
  children: ReactNode;
}

export function OverlayPanel({
  title,
  hint,
  detail,
  titleSpacing = 'gap',
  paddingY = 1,
  density,
  children,
}: OverlayPanelProps) {
  const t = useTheme();
  const [{ cols, rows }] = useStores(terminalSizeStore);
  const rect = overlayRect({ cols, rows, density });

  // Surface titles stay quiet dim metadata (§1.1 accent budget).
  const titleNode = title && (
    <Box flexShrink={0} marginBottom={titleSpacing === 'tight' ? 0 : 1}>
      <Text color={t.textDim}>{title}</Text>
    </Box>
  );

  const detailNode = detail && (
    <Box flexDirection="column" width={rect.innerWidth} height={detail.rows} flexShrink={0}>
      {/* The label leaves the rule its blank and one cell of divider. */}
      <RuleHeader
        label={truncateTerminalDisplayText(detail.label, rect.innerWidth - 2)}
        width={rect.innerWidth}
      />
      {detailTextRows(detail.text, rect.innerWidth, detail.rows - 1).map((row, index) => (
        <Box key={`detail-${index}`} height={1} flexShrink={0} overflow="hidden">
          <Text color={t.textDim}>{row}</Text>
        </Box>
      ))}
    </Box>
  );

  const hintNode = hint && (
    <Box width={rect.innerWidth} flexShrink={0}>
      <Text color={t.textDim}>{fitKeyLegend(legendSegments(hint), rect.innerWidth).text}</Text>
    </Box>
  );

  return (
    <Box width={cols} height={rows} justifyContent="center">
      <PanelSurface
        flexDirection="column"
        width={rect.width}
        height={rect.height}
        borderStyle={borderStyleFor('round')}
        borderColor={t.border}
        paddingX={2}
        paddingY={paddingY}
      >
        {titleNode}
        {children}
        {(hint || detail) && <Box flexGrow={1} />}
        {detailNode}
        {hintNode}
      </PanelSurface>
    </Box>
  );
}
