import { isIsolationRepairBlocker } from '../core/readiness/checks/isolation.js';
import type { IsolationStrategy } from '../core/schemas/enums.js';
import type { NoticeMessage } from './notice.js';
import { readinessCheckRemediation } from '../core/readiness/json.js';
import { flattenReadinessChecks } from '../core/readiness/status.js';
import type { ReadinessCheck } from '../core/readiness/types.js';
import { sessionPreparationError } from '../core/sessions/errors.js';
import { SOFT_SEP } from '../core/separators.js';
import { glyph } from '../lib/glyphs.js';
import type { PreparationViewState } from '../stores/navigation/preparation.js';
import { sanitizeTerminalDiagnosticText } from '../utils/display-text/diagnostic.js';
import { sanitizeTerminalDisplayText } from '../utils/display-text/sanitize.js';
import { getTerminalCellWidth } from '../utils/display-text/width.js';

export const ISOLATION_REPAIR_CHOICES = [
  { key: 'c', value: 'none', label: 'Alt+C use your checkout' },
  { key: 'w', value: 'worktree', label: 'Alt+W keep the worktree' },
] as const satisfies readonly { key: string; value: IsolationStrategy; label: string }[];

export const ISOLATION_REPAIR_HINT = ISOLATION_REPAIR_CHOICES.map((choice) => choice.label).join(
  SOFT_SEP,
);

export interface PreparationProblem {
  failed: boolean;
  cause: string;
  action?: string | undefined;
  reason?: string | undefined;
  diagnostic?: string | undefined;
  settings: boolean;
  isolationRepair: boolean;
  blockers: readonly ReadinessCheck[];
  warnings: readonly ReadinessCheck[];
  details: readonly string[];
}

/**
 * The cause leads, and it is never a count: a failure with no blocker at all still has to say what
 * went wrong. A blocked check leads with the first blocker it found and that blocker's own fix; a
 * failed one leads with the error it raised.
 */
export function panelModel(state: PreparationViewState): PreparationProblem | null {
  if (state.kind !== 'blocked' && state.kind !== 'failed') return null;
  const checks = state.report ? flattenReadinessChecks(state.report.sections) : [];
  const blockers = checks.filter((check) => check.severity === 'blocker');
  const warnings = checks.filter((check) => check.severity === 'warning');
  const settings = blockers.some(
    (check) => check.nextAction === 'fix-config' && !isIsolationRepairBlocker(check),
  );
  if (state.kind === 'failed') {
    const failure = state.error;
    const session = sessionPreparationError.isIo(failure) ? failure.data : undefined;
    const cause = sanitizeTerminalDiagnosticText(session?.title ?? failure.message).trim();
    return {
      failed: true,
      isolationRepair: false,
      settings,
      cause: cause || 'Tool preparation failed.',
      reason: session?.reason,
      action:
        session?.operation === 'allocate-session'
          ? 'Check the folder and its write permissions.'
          : blockers[0] &&
            sanitizeTerminalDisplayText(readinessCheckRemediation(blockers[0]) ?? ''),
      diagnostic:
        failure.cause instanceof Error
          ? sanitizeTerminalDiagnosticText(failure.cause.message)
          : undefined,
      blockers,
      warnings,
      details: [],
    };
  }
  const isolationRepair = checks.some(isIsolationRepairBlocker);
  const [lead, ...rest] = blockers;
  return {
    failed: false,
    isolationRepair,
    settings,
    cause:
      lead === undefined
        ? sanitizeTerminalDisplayText(state.report.nextAction.reason)
        : sanitizeTerminalDisplayText(lead.summary),
    action: lead && sanitizeTerminalDisplayText(readinessCheckRemediation(lead) ?? ''),
    blockers: rest,
    warnings,
    details: lead?.details ?? [],
  };
}

export function preparationNotice(model: PreparationProblem): NoticeMessage {
  return {
    severity: model.failed ? 'error' : 'warning',
    message: [
      model.cause,
      model.reason,
      model.action && `${glyph('connectorHandoff')} ${model.action}`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

export function preparationHint(
  model: PreparationProblem,
  width: number,
  input: 'composer' | 'setup',
): string {
  return fitHint(
    [
      ...(model.isolationRepair ? [ISOLATION_REPAIR_HINT] : []),
      input === 'composer' ? '⏎ try again' : 'r retry',
      'ctrl+d details',
      ...(model.settings ? [input === 'composer' ? '/settings' : 's settings'] : []),
      'esc dismiss',
    ],
    width,
  );
}

/** The keys shed from the tail, so the repair actions survive the narrowest panel. */
export function fitHint(segments: readonly string[], budget: number): string {
  const kept = [...segments];
  while (kept.length > 1 && getTerminalCellWidth(kept.join(SOFT_SEP)) > budget) kept.pop();
  return kept.join(SOFT_SEP);
}
