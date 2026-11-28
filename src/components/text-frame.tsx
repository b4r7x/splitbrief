import { Box } from 'ink';
import type { ReactNode } from 'react';
import type { ThemeColor } from '../core/theme/palette.js';
import { glyph } from '../lib/glyphs.js';
import { getTerminalCellWidth } from '../utils/display-text/width.js';
import { ThemeText as Text } from './theme.js';

/**
 * One edge of a frame drawn as text, as tall as the content beside it: it holds `maxRows` edges and
 * shows only as many as the row it stands in, so it follows content that grows in the same render.
 */
export function TextFrameSide({
  edge,
  maxRows,
  color,
}: {
  edge: string;
  maxRows: number;
  color: ThemeColor;
}) {
  return (
    <Box width={getTerminalCellWidth(edge)} flexShrink={0} overflow="hidden">
      <Box position="absolute">
        <Text color={color}>{Array.from({ length: maxRows }, () => edge).join('\n')}</Text>
      </Box>
    </Box>
  );
}

/**
 * A rounded frame `width` cells wide around content of at most `maxRows` rows, with one blank cell
 * inside each side. It is drawn as text: text cells take the ground of the surface under them,
 * where Ink border cells keep the terminal colour.
 */
export function TextFrame({
  width,
  maxRows,
  color,
  children,
}: {
  width: number;
  maxRows: number;
  color: ThemeColor;
  children: ReactNode;
}) {
  // A terminal narrower than the panel chrome leaves no cell for the rule.
  const rule = glyph('noticeFrameRule').repeat(Math.max(0, width - 2));
  const side = glyph('noticeFrameSide');
  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Text color={color}>
        {`${glyph('noticeFrameTopStart')}${rule}${glyph('noticeFrameTopEnd')}`}
      </Text>
      <Box>
        <TextFrameSide edge={`${side} `} maxRows={maxRows} color={color} />
        <Box flexDirection="column" flexGrow={1}>
          {children}
        </Box>
        <TextFrameSide edge={` ${side}`} maxRows={maxRows} color={color} />
      </Box>
      <Text color={color}>
        {`${glyph('noticeFrameBottomStart')}${rule}${glyph('noticeFrameBottomEnd')}`}
      </Text>
    </Box>
  );
}
