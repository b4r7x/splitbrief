import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { getChromeContentWidth, selectRailFormAndLine } from '../layout/chrome-rows.js';
import { resolveImplementerProfiles } from '../../../core/config/accessors/implementer-profiles.js';
import { collapsedReviewSeat } from '../../../core/crew/seats.js';
import type { Config } from '../../../core/schemas/config.js';
import type { RunRecord } from '../../../core/sessions/run/record.js';
import {
  formatSeatToolWord,
  formatSeatModelIdentity,
  isReviewNone,
  type REVIEW_NONE,
  type CrewSeatId,
} from '../../../core/crew/identity.js';
import {
  formatCollapsedSeatSpansFromIdentities,
  packSeatRows,
  seatLineText,
  type SeatLineSpan,
} from '../../../core/crew/seat-line/collapse.js';
import { idsOf, isSeatIdentity, type SeatIds } from '../../../core/crew/seat-ids.js';
import type { RunHalt } from '../../../core/run-view/halt.js';
import { formatResetNote } from '../../../core/recovery/reset-clock.js';
import { crewSeatIdentity, type SeatLabelInput } from './running-seats.js';
import { crewLine } from '../closed/copy/crew-line.js';
import { recordedCrew, type RecordedCrew } from '../closed/view-model.js';

type SeatLabel = Parameters<typeof formatSeatModelIdentity>[0];

export interface HeaderSeats {
  plan: SeatLabel;
  build: SeatLabel;
  review: SeatLabel | typeof REVIEW_NONE | undefined;
  notes?: Partial<Record<CrewSeatId, string>> | undefined;
}

export interface HeaderSeatLines {
  /** Every seat by the name the header shows while there is room. */
  model: readonly SeatLineSpan[];
  /** Every seat by the tool word a narrow header has room for. */
  tool: readonly SeatLineSpan[];
}

/**
 * A halt annotates its own seat, only while it names both the seat and a reset, and only
 * while that seat shows the tool and model the halted call ran on: a seat saved since, or the
 * default BUILD seat beside a named profile that halted, has no limit to wait for.
 */
function seatResetNotes(
  halt: RunHalt | null,
  ranOn: SeatIds | null,
  shown: Readonly<Record<CrewSeatId, SeatIds>>,
): Partial<Record<CrewSeatId, string>> | undefined {
  const seat = halt?.issue.seat;
  const resetAt = Date.parse(halt?.issue.resetAt ?? '');
  if (seat === undefined || ranOn === null || !Number.isFinite(resetAt)) {
    return undefined;
  }
  const onScreen = shown[seat];
  if (!isSeatIdentity(onScreen, ranOn) && !isSeatIdentity(ranOn, onScreen)) return undefined;
  return { [seat]: formatResetNote(resetAt) };
}

/**
 * The seats configured today, as the header names a run that carries no recorded crew of its own:
 * the seat a call runs on stands over the saved one.
 */
export function headerSeats(
  input: SeatLabelInput &
    Readonly<{
      config: Config | null;
      halt: RunHalt | null;
      ranOn: SeatIds | null;
    }>,
): HeaderSeats | null {
  const { config, halt, ranOn } = input;
  if (!config) return null;
  const plan = crewSeatIdentity(input, 'plan', config.planner);
  const build = crewSeatIdentity(
    input,
    'build',
    resolveImplementerProfiles(config).defaultProfile.config,
  );
  const savedReview = collapsedReviewSeat(config);
  const review = isReviewNone(savedReview)
    ? savedReview
    : crewSeatIdentity(input, 'review', savedReview);
  const notes = seatResetNotes(halt, ranOn, {
    plan: idsOf(plan.seat),
    build: idsOf(build.seat),
    review: idsOf(review === undefined || isReviewNone(review) ? plan.seat : review.seat),
  });
  return { plan, build, review, notes };
}

/** The two whole crew lines a header can name beside its rail. */
function headerSeatLines(seats: HeaderSeats): HeaderSeatLines {
  const line = (format: (seat: SeatLabel) => string) =>
    formatCollapsedSeatSpansFromIdentities({
      plan: format(seats.plan),
      build: format(seats.build),
      review:
        seats.review === undefined || isReviewNone(seats.review)
          ? (seats.review ?? null)
          : format(seats.review),
      notes: seats.notes,
    });
  return {
    model: line(formatSeatModelIdentity),
    tool: line(formatSeatToolWord),
  };
}

/** The two whole crew lines one recorded crew names, in the words the header lays out. */
export function recordedCrewSeatLines(seats: RecordedCrew): HeaderSeatLines {
  return {
    model: crewLine({ seats }, Number.POSITIVE_INFINITY, 'model'),
    tool: crewLine({ seats }, Number.POSITIVE_INFINITY, 'tool'),
  };
}

/**
 * The two whole crew lines the header lays its rail beside: the recorded crew's while the run on
 * screen names one, today's otherwise. The screen, the header and the click-zone snapshot read
 * this one answer, so the rail they choose is the rail the crew on display fits beside.
 */
export function displayedSeatLines(
  record: RunRecord | undefined,
  todaySeats: HeaderSeats | null,
): HeaderSeatLines {
  const recorded = record === undefined ? null : recordedCrew(record);
  if (recorded !== null) return recordedCrewSeatLines(recorded);
  return todaySeats === null ? { model: [], tool: [] } : headerSeatLines(todaySeats);
}

/** A closed run can name its crew in its summary. An open run reserves whole rows when even
 * the single-stage rail cannot share a row with all three seats. */
export function wrappedHeaderCrew(
  cols: number,
  singleStageCells: number,
  lines: HeaderSeatLines,
  closed: boolean,
): SeatLineSpan[][] {
  if (closed || lines.tool.length === 0) return [];
  const choice = selectRailFormAndLine({
    cols,
    railWidths: { C: singleStageCells },
    modelLineCells: getTerminalCellWidth(seatLineText(lines.model)),
    toolLineCells: getTerminalCellWidth(seatLineText(lines.tool)),
  });
  return choice.line === 'none'
    ? (packSeatRows(lines.tool, getChromeContentWidth(cols), 3) ?? [])
    : [];
}
