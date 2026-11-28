import { ThemeText as Text, useTheme } from '../../components/theme.js';
import { useState, useEffect } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Box } from 'ink';
import { MultilineInput } from '../../components/input/field.js';
import { OverlayPanel } from '../../components/overlays/panel.js';
import { TextFrame } from '../../components/text-frame.js';
import { CREW_SEAT_LABELS } from '../../core/crew/identity.js';
import { SOFT_SEP } from '../../core/separators.js';
import { BACK_HINT, formatKeyHints } from '../../components/key-legend.js';
import { PICKER_ROLE_SEAT_IDS, type SeatPickerRole } from '../../core/runners/seat-roles.js';
import { glyph } from '../../lib/glyphs.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { sanitizeTerminalDisplayText } from '../../utils/display-text/sanitize.js';
import { overlayAllowsPickerKeys } from '../../core/navigation/types.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { useStores } from '../../stores/use-many.js';

// The input frame's sides and padding (2 + 2) and the prompt with its space (2).
const INPUT_CHROME_COLUMNS = 6;

interface TextInputOverlayProps {
  title: string;
  role: SeatPickerRole;
  stepIndicator?: ReactElement | undefined;
  recap?: ReactElement | undefined;
  label: ReactNode;
  placeholder: string;
  initialValue?: string;
  mask?: string | undefined;
  helper?: string | undefined;
  examples?: string[] | undefined;
  hint?: string | undefined;
  rows?: number;
  maxRows?: number;
  onChange?: ((value: string) => void) | undefined;
  onSubmit: (value: string) => void;
}

export function TextInputOverlay({
  title,
  role,
  stepIndicator,
  recap,
  label,
  placeholder,
  initialValue = '',
  mask,
  helper,
  examples,
  hint,
  rows = 1,
  maxRows = 1,
  onChange,
  onSubmit,
}: TextInputOverlayProps) {
  const t = useTheme();
  const [value, setValue] = useState(initialValue);
  const [visibleRows, setVisibleRows] = useState(rows);
  const focus = overlayStore.use((s) => overlayAllowsPickerKeys(s.active));
  const [{ cols, rows: termRows }] = useStores(terminalSizeStore);
  const { innerWidth } = overlayRect({ cols, rows: termRows, density: 'roomy' });
  const columns = Math.max(1, innerWidth - INPUT_CHROME_COLUMNS);

  useEffect(() => {
    overlayStore.setExclusive(true);
    return () => {
      overlayStore.setExclusive(false);
    };
  }, []);

  const handleChange = (next: string) => {
    setValue(next);
    onChange?.(next);
  };

  const handleSubmit = (text: string) => {
    const trimmed = text.trim();
    if (trimmed) onSubmit(trimmed);
  };

  // Keep the panel height constant while the input grows: the helper line
  // yields first, then the examples. The input reports its actual rendered
  // rows, so word-wrap never outgrows an estimate.
  const showHelper = helper !== undefined && visibleRows < 2;
  const showExamples = examples !== undefined && examples.length > 0 && visibleRows < 3;
  const spacedExamples = helper === undefined;

  return (
    <OverlayPanel
      density="roomy"
      title={sanitizeTerminalDisplayText(
        `${title}${SOFT_SEP}${CREW_SEAT_LABELS[PICKER_ROLE_SEAT_IDS[role]]}`,
      )}
      hint={hint ?? formatKeyHints([{ key: '⏎', verb: 'save' }, BACK_HINT])}
    >
      {stepIndicator ? (
        <Box flexDirection="column">
          {stepIndicator}
          <Box height={1} />
        </Box>
      ) : null}
      {recap ? (
        <Box flexDirection="column">
          {recap}
          <Box height={1} />
        </Box>
      ) : null}
      <Box height={1} overflow="hidden">
        <Text color={t.text} wrap="truncate-end">
          {label}
        </Text>
      </Box>
      <TextFrame width={innerWidth} maxRows={maxRows} color={t.border}>
        <Box>
          <Text color={t.accent}>{`${glyph('prompt')} `}</Text>
          <Box flexGrow={1}>
            <MultilineInput
              value={value}
              textStyle={{ color: t.text }}
              onChange={handleChange}
              onSubmit={handleSubmit}
              rows={rows}
              maxRows={maxRows}
              mask={mask}
              columns={columns}
              placeholder={placeholder}
              keepPlaceholderWhileFocused
              focus={focus}
              onVisibleRowsChange={setVisibleRows}
              keyBindings={{
                submit: (key) => key.return,
                newline: () => false,
              }}
            />
          </Box>
        </Box>
      </TextFrame>
      {showHelper ? (
        <Box height={1} overflow="hidden">
          <Text color={t.textDim} wrap="truncate-end">
            {helper}
          </Text>
        </Box>
      ) : null}
      {showExamples && examples ? (
        <Box flexDirection="column">
          {spacedExamples ? <Box height={1} /> : null}
          {examples.map((example, exampleIndex) => (
            <Box key={example} height={1} overflow="hidden">
              <Text color={t.textDim} wrap="truncate-end">
                {`${exampleIndex === 0 ? 'e.g. ' : '     '}${example}`}
              </Text>
            </Box>
          ))}
        </Box>
      ) : null}
    </OverlayPanel>
  );
}
