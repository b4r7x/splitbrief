import { PanelSurface } from '../../../components/overlays/surface.js';
import type { ReactNode } from 'react';
import { fitKeyLegend, legendSegments } from '../../../components/key-legend.js';
import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { borderStyleFor } from '../../../lib/glyphs.js';

export function InlineMenuPanel({
  width,
  height,
  framed,
  focused,
  title,
  legend,
  paddingX = framed ? 1 : 2,
  children,
}: {
  width: number;
  height: number;
  framed: boolean;
  focused: boolean;
  title?: ReactNode;
  legend?: string | undefined;
  paddingX?: number | undefined;
  children: ReactNode;
}) {
  const t = useTheme();
  return (
    <PanelSurface
      width={width}
      height={height}
      {...(framed && {
        borderStyle: borderStyleFor('single'),
        borderColor: focused ? t.accent : t.border,
        borderDimColor: !focused,
      })}
      paddingX={paddingX}
      flexDirection="column"
      overflow="hidden"
      flexShrink={0}
    >
      {title !== undefined && <Text color={t.textDim}>{title}</Text>}
      {children}
      {legend !== undefined && (
        <Text color={t.textDim}>{fitKeyLegend(legendSegments(legend), width - 4).text}</Text>
      )}
    </PanelSurface>
  );
}
