import { formatDuration } from '../../utils/format/time.js';
import { formatSeatCandidateIdentity } from '../crew/identity.js';
import { formatPickerStatusLabel, READY_LABEL } from '../readiness/cli-remediation.js';
import type { SeatSwapOfferCandidate } from '../schemas/recovery/schemas.js';
import { SOFT_SEP } from '../separators.js';

export function formatSwapCandidateLabel(candidate: SeatSwapOfferCandidate): string {
  const readiness = candidate.readiness ?? 'unchecked';
  const state = candidate.readinessState ?? (readiness === 'not-ready' ? 'unverified' : readiness);
  const label = state === 'ready' ? READY_LABEL : formatPickerStatusLabel({ state });
  const status =
    candidate.readinessAgeMs === undefined
      ? label
      : `${label} (checked ${formatDuration(candidate.readinessAgeMs)} ago)`;
  return `${formatSeatCandidateIdentity(candidate)}${SOFT_SEP}${status}`;
}
