import { useSlowProbeText } from '../../hooks/use-slow-probe-text.js';
import { ThemeText as Text, useTheme } from '../../components/theme.js';
import { Box } from 'ink';
import type { ReactNode } from 'react';
import { glyph } from '../../lib/glyphs.js';
import { FIRST_RUN_NOTE } from '../../core/discovery/copy.js';
import { CREW_LABEL_WIDTH, type CrewSeatId } from '../../core/crew/identity.js';
import { crewSeatWord, deriveCrewSeats } from '../../core/crew/seats.js';
import { detectedSeatReady } from '../../core/crew/default.js';
import { useCrewDisplayNames } from '../../hooks/use-crew-display-names.js';
import { useSpinnerFrame } from '../../hooks/use-spinner-frame.js';
import { configStore } from '../../stores/project/config.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { useStores } from '../../stores/use-many.js';
import { assertNever } from '../../utils/type-guards.js';
import type { CliToolDetection } from '../../core/discovery/detection/tool.js';
import type { DiscoverySourceRefresh } from '../../stores/discovery/model-cache/types.js';

interface SeatMarkInput {
  readonly refreshing: boolean;
  readonly landed: boolean;
  readonly detection: CliToolDetection | undefined;
  /** The seat can call: its tool is ready, or its route is one a tool storing no credential serves. */
  readonly ready: boolean;
  readonly isCliSeat: boolean;
  readonly frame: string;
}

function SeatMark({ refreshing, landed, detection, ready, isCliSeat, frame }: SeatMarkInput) {
  const t = useTheme();
  if (isCliSeat && detection !== undefined) {
    if (ready) {
      return <Text color={t.success}>{glyph('check')}</Text>;
    }
    return <Text color={t.warning}>{glyph('statusWarning')}</Text>;
  }
  if (refreshing) return <Text color={t.accent}>{frame}</Text>;
  if (!landed) return <Text color={t.textDim}>·</Text>;
  if (isCliSeat) return <Text color={t.error}>{glyph('statusFailed')}</Text>;
  return <Text color={t.success}>{glyph('check')}</Text>;
}

function LaneMark({
  lane,
  frame,
}: {
  readonly lane: DiscoverySourceRefresh;
  readonly frame: string;
}) {
  const t = useTheme();
  if (lane.refreshing) return <Text color={t.accent}>{frame}</Text>;
  switch (lane.outcome) {
    case 'fresh':
    case 'cached':
    case 'not-modified':
      return <Text color={t.success}>{glyph('check')}</Text>;
    case 'failed':
      return <Text color={t.error}>{glyph('statusFailed')}</Text>;
    // A remembered record hydrates its lane as stale, whatever context wrote
    // it: presentation rows waiting on the live refresh, never a verdict.
    case 'stale':
    case 'uninitialized':
    case 'not-run':
      return <Text color={t.textDim}>·</Text>;
    default:
      return assertNever(lane.outcome);
  }
}

/**
 * First-run loading manifest: the configured crew with live per-seat marks and
 * the discovery lanes ticking in as they land. Sources stay unnamed — the
 * reader cares that the freshest results arrive, not where they come from. A footer (a feedback
 * notice) takes the note's place, so a one-row notice adds no row to the manifest.
 */
export function BootManifest({ footer }: { footer?: ReactNode }) {
  const t = useTheme();
  const config = configStore.useConfig();
  const displayNames = useCrewDisplayNames(config);
  const [{ cliTools, refresh }] = useStores(detectionStore);
  const { frame } = useSpinnerFrame(true);
  const slow = useSlowProbeText();

  const seats = deriveCrewSeats({ config, displayNames });
  const seatColor: Record<CrewSeatId, string | undefined> = {
    plan: t.planner,
    build: t.implementer,
    review: t.reviewer,
  };
  const readinessLanded = refresh.readiness.fetchedAt !== null;

  return (
    <Box flexDirection="column">
      {seats.map((seat) => {
        const runner =
          seat.id !== 'review' || seat.source === 'configured' ? seat.runner : undefined;
        const detection =
          runner?.kind === 'cli'
            ? cliTools.find((candidate) => candidate.tool === runner.tool)
            : undefined;
        return (
          <Box key={seat.id} gap={1}>
            <Text color={seatColor[seat.id]}>▍</Text>
            <Box width={CREW_LABEL_WIDTH} flexShrink={0}>
              <Text color={seatColor[seat.id]}>{seat.label}</Text>
            </Box>
            <Box flexGrow={1} flexShrink={1}>
              <Text color={runner === undefined ? t.textDim : t.text} wrap="truncate-end">
                {crewSeatWord(seat)}
              </Text>
            </Box>
            {runner !== undefined && (
              <Box width={2} paddingLeft={1} flexShrink={0}>
                <SeatMark
                  refreshing={refresh.readiness.refreshing}
                  landed={readinessLanded}
                  detection={detection}
                  ready={
                    runner.kind === 'cli' &&
                    detectedSeatReady(runner, {
                      cliTools,
                      providers: [],
                      cliCatalog: (tool) => modelCacheStore.getCliCatalogRuntime({ tool }),
                    })
                  }
                  isCliSeat={runner.kind === 'cli'}
                  frame={frame}
                />
              </Box>
            )}
          </Box>
        );
      })}
      <Box marginTop={1} flexDirection="column">
        {(
          [
            ['tools', refresh.readiness],
            ['model catalog', refresh.modelsDev],
            ['model lists', refresh.cliModels],
          ] as const
        ).map(([label, lane]) => (
          <Box key={label} gap={1}>
            <LaneMark lane={lane} frame={frame} />
            <Text color={t.textDim}>{label}</Text>
          </Box>
        ))}
      </Box>
      {footer ?? (
        <Box marginTop={1}>
          <Text color={t.textDim}>
            {slow === null ? FIRST_RUN_NOTE : `${slow.name} ${slow.check}`}
          </Text>
        </Box>
      )}
    </Box>
  );
}
