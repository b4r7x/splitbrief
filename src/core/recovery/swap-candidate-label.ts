import { formatDuration } from '../../utils/format/time.js';
import { formatSeatCandidateIdentity } from '../crew/identity.js';
import { formatPickerStatusLabel } from '../readiness/cli-remediation.js';
import type { SeatSwapOfferCandidate } from '../schemas/recovery/schemas.js';
import { SOFT_SEP } from '../separators.js';

export function formatSwapCandidateLabel(candidate: SeatSwapOfferCandidate): string {
  const readiness = candidate.readiness ?? 'unchecked';
  const state = candidate.readinessState ?? (readiness === 'not-ready' ? 'unverified' : readiness);
  const label = formatPickerStatusLabel({ state });
  const age =
    candidate.readinessAgeMs === undefined
      ? undefined
      : `checked ${formatDuration(candidate.readinessAgeMs)} ago`;
  const status = label === undefined || age === undefined ? (label ?? age) : `${label} (${age})`;
  const identity = formatSeatCandidateIdentity(candidate);
  return status === undefined ? identity : `${identity}${SOFT_SEP}${status}`;
}
