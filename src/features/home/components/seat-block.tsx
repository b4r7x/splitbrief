import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import { TextSpans } from '../../../components/text-spans.js';
import { Box } from 'ink';
import { configStore } from '../../../stores/project/config.js';
import { detectionStore } from '../../../stores/discovery/detection.js';
import { skillsStore } from '../../../stores/project/skills.js';
import type { SkillMeta } from '../../../core/skills/types.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { resolveImplementerProfiles } from '../../../core/config/accessors/implementer-profiles.js';
import { DETECTING_TOOLS_STATUS } from '../../../core/discovery/copy.js';
import { CREW_LABEL_WIDTH } from '../../../core/crew/identity.js';
import { formatCollapsedSeatRows, seatLineText } from '../../../core/crew/seat-line/collapse.js';
import { useCrewDisplayNames } from '../../../hooks/use-crew-display-names.js';
import {
  CREW_SEAT_ROLES,
  collapsedReviewSeat,
  crewSeatWord,
  deriveCrewSeats,
} from '../../../core/crew/seats.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import type { Config } from '../../../core/schemas/config.js';
import { homeConfigBlockRows } from '../layout.js';
import { deriveHomeToolCheck } from '../tool-check.js';
import { MARK_SLOT_CELLS } from '../../../components/row-leading.js';

const CREW_HINT = 'seats: /crew';
const SKILLS_COMMAND = '/skills';
const SKILLS_HINT = `skills: ${SKILLS_COMMAND}`;
const LABEL_GAP = '  ';

// A count says a number and leaves the reader to open a picker to learn what it counts. The names
// are what every seat is actually carrying, and `none` is a state with a word rather than a zero.
function selectedSkillsText(skills: {
  available: readonly SkillMeta[];
  selected: ReadonlySet<string>;
}): string {
  const names = skills.available
    .filter((skill) => skills.selected.has(skill.id))
    .map((skill) => skill.name);
  return `skills: ${names.length === 0 ? 'none' : names.join(', ')} (${SKILLS_COMMAND})`;
}

function compactCrew(config: Config) {
  return {
    planner: config.planner,
    build: resolveImplementerProfiles(config).defaultProfile.config,
    reviewer: collapsedReviewSeat(config),
  };
}

export function minimumHomeSeatRows(config: Config, width: number, height: number): number {
  if (homeConfigBlockRows(height) > 2) return 1;
  const budget = width - MARK_SLOT_CELLS;
  const seats = compactCrew(config);
  for (const rows of [1, 2]) {
    if (formatCollapsedSeatRows({ ...seats, budget, rows }).length > 0) return rows;
  }
  return 3;
}

export function HomeSeatBlock({
  rows,
  width,
  seatLineRows,
}: {
  rows: number;
  width: number;
  /** The rows the collapsed crew may wrap onto, every seat whole. */
  seatLineRows: number;
}) {
  const theme = useTheme();
  const config = configStore.useConfig();
  const skills = skillsStore.use((s) => s);
  // Dim until the first discovery result ever lands: the seats are what the
  // config says, not yet what the machine confirmed.
  const coldDiscovery = detectionStore.use((s) => s.refresh.readiness.fetchedAt === null);
  // A first check that settled without a result says so above the composer; this line stops
  // saying it is still detecting.
  const settledCold = detectionStore.use((s) => {
    const toolCheck = deriveHomeToolCheck(s.refresh);
    return toolCheck === 'failed' || toolCheck === 'not-run';
  });
  const displayNames = useCrewDisplayNames(config);

  const seats = deriveCrewSeats({ config, displayNames });

  // The block is bare text, so it opens two cells inside the composer's column — where the
  // composer's own caret sits — and its lines have that much less of `width` to spend.
  const textWidth = Math.max(1, width - MARK_SLOT_CELLS);
  const summary = selectedSkillsText(skills);
  const detecting = coldDiscovery && !settledCold ? DETECTING_TOOLS_STATUS : undefined;
  const status =
    [
      [summary, detecting, CREW_HINT],
      [SKILLS_HINT, detecting, CREW_HINT],
      [summary, CREW_HINT],
      [SKILLS_HINT, CREW_HINT],
    ]
      .map((parts) => parts.filter(Boolean).join(SOFT_SEP))
      .find((line) => getTerminalCellWidth(line) <= textWidth) ?? CREW_HINT;

  return (
    <Box flexDirection="column" width={width} flexShrink={0} paddingLeft={MARK_SLOT_CELLS}>
      {homeConfigBlockRows(rows) < seats.length + 1
        ? formatCollapsedSeatRows({
            ...compactCrew(config),
            budget: textWidth,
            rows: seatLineRows,
            displayNames,
          }).map((row) => (
            <Text key={seatLineText(row)} wrap="truncate-end">
              <TextSpans
                parts={row.map((span) => ({
                  text: span.text,
                  tone:
                    coldDiscovery || span.seat === undefined
                      ? 'textDim'
                      : CREW_SEAT_ROLES[span.seat],
                }))}
              />
            </Text>
          ))
        : seats.map((seat) => (
            <Text key={seat.id} wrap="truncate-end">
              <Text color={coldDiscovery ? theme.textDim : theme[CREW_SEAT_ROLES[seat.id]]} bold>
                {seat.label.padEnd(CREW_LABEL_WIDTH)}
              </Text>
              <Text color={theme.textDim}>{LABEL_GAP}</Text>
              <Text color={coldDiscovery ? theme.textDim : theme[CREW_SEAT_ROLES[seat.id]]}>
                {crewSeatWord(seat)}
              </Text>
            </Text>
          ))}
      <Text color={theme.textDim} wrap="truncate-end">
        {status}
      </Text>
    </Box>
  );
}
