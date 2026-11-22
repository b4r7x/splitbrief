import { formatDuration } from '../../utils/format/time.js';
import { formatSeatCandidateIdentity } from '../crew/identity.js';
import type { SeatSwapOfferCandidate } from '../schemas/recovery/schemas.js';
import { SOFT_SEP } from '../separators.js';

const READINESS_LABELS = {
  ready: 'ready',
  'not-ready': 'not ready',
  unchecked: 'not checked yet',
};

export function formatSwapCandidateReadiness(candidate: SeatSwapOfferCandidate): string {
  const label = READINESS_LABELS[candidate.readiness ?? 'unchecked'];
  const age =
    candidate.readinessAgeMs === undefined
      ? ''
      : ` (checked ${formatDuration(candidate.readinessAgeMs)} ago)`;
  return `${formatSeatCandidateIdentity(candidate)}${SOFT_SEP}${label}${age}`;
}
