import { isIsolationRepairBlocker } from '../core/readiness/checks/isolation.js';
import type { IsolationStrategy } from '../core/schemas/enums.js';
import type { NoticeMessage } from './notice.js';
import { readinessCheckRemediation } from '../core/readiness/json.js';
import { flattenReadinessChecks } from '../core/readiness/status.js';
import type { ReadinessCheck } from '../core/readiness/types.js';
import { sessionPreparationError } from '../core/sessions/errors.js';
import { glyph } from '../lib/glyphs.js';
import type { PreparationViewState } from '../stores/navigation/preparation.js';
import { sanitizeTerminalDiagnosticText } from '../utils/display-text/diagnostic.js';
import { sanitizeTerminalDisplayText } from '../utils/display-text/sanitize.js';
import { fitKeyLegend, type LegendSegment } from './key-legend.js';

export const ISOLATION_REPAIR_CHOICES = [
  { key: 'c', value: 'none', label: 'use your checkout', short: 'checkout' },
  { key: 'w', value: 'worktree', label: 'keep the worktree', short: 'worktree' },
] as const satisfies readonly {
  key: string;
  value: IsolationStrategy;
  label: string;
  short: string;
}[];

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
  noticeCut: boolean,
): string {
  return fitKeyLegend(preparationHintSegments(model, input, { noticeCut }), width).text;
}

/** A cut notice keeps the key that opens it, so every caller says whether its notice is cut. */
export function preparationHintSegments(
  model: PreparationProblem,
  input: 'composer' | 'setup',
  { noticeCut, canRepair = true }: { noticeCut: boolean; canRepair?: boolean },
): LegendSegment[] {
  return [
    ...(model.isolationRepair && canRepair
      ? ISOLATION_REPAIR_CHOICES.map(({ key, label, short }) => ({
          text: `alt+${key} ${label}`,
          short: `alt+${key} ${short}`,
          shortOrder: noticeCut ? 0 : 2,
          dropOrder: 3,
        }))
      : []),
    { text: input === 'composer' ? '⏎ try again' : 'r retry' },
    { text: 'ctrl+d details', dropOrder: noticeCut ? 4 : 0 },
    ...(model.settings ? [{ text: input === 'composer' ? '/settings' : 's settings' }] : []),
    { text: 'esc dismiss' },
  ];
}
