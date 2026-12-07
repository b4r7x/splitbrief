import { relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTuiShots } from '../../scripts/tui-shots.js';
import { createCaptureRequest } from '../../scripts/tui-shots/selection.js';
import { ACTIVE_OVERLAYS, ALL_SCREENS } from '../../src/core/navigation/types.js';
import { formatAttachmentFailure } from '../../src/core/attachments/failure.js';
import type { InputFileFailureReason } from '../../src/core/attachments/resolve.js';
import { configStore } from '../../src/stores/project/config.js';
import { routerStore } from '../../src/stores/navigation/router.js';
import { closeApprovalPrompt } from '../../src/stores/prompts/approval.js';
import { composerLiveStore } from '../../src/stores/ui/composer-live.js';
import { feedbackStore } from '../../src/stores/ui/feedback.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { selectRailFormAndLine } from '../../src/features/workflow/layout/chrome-rows.js';
import {
  listVisualScenarios,
  findVisualScenario,
  REQUIRED_VIEWPORTS,
  WIDE_VIEWPORTS,
  REQUIRED_WORKFLOW_CHECKPOINT_IDS,
  REQUIRED_WORKFLOW_CHECKPOINT_KINDS,
  VISUAL_CATALOG,
  VISUAL_CATALOG_VERSION,
  VISUAL_FIXTURE_VERSION,
} from './catalog.js';
import { formatViewport, viewport } from './contracts/geometry.js';
import { checkpointId, scenarioId } from './contracts/identifiers.js';
import { overlayFixtureRegistry } from './fixtures/overlay-fixtures.js';
import { screenFixtureRegistry, VISUAL_FIXTURE_PROJECT_DIR } from './fixtures/screen-fixtures.js';
import {
  assertProjectionBounds,
  WORKFLOW_FIXTURE_BOUNDS,
} from './fixtures/workflow/projections.js';
import {
  workflowCheckpointPredicates,
  workflowFixtureRegistry,
  workflowProjectionRegistry,
  workflowTranscriptText,
} from './fixtures/workflow/registry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { editorHandoverScenarios } from './gallery/editor-handover.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function plainFrame(frame: string): string {
  return frame.replace(/[\u2500-\u257F]/g, ' ').replace(/\s+/g, ' ');
}

const CARD_TOP_LEFT = '\u256D';
const CARD_TOP_RIGHT = '\u256E';
const CARD_BOTTOM_LEFT = '\u2570';
const CARD_BOTTOM_RIGHT = '\u256F';
const CARD_HORIZONTAL = '\u2500';
const CARD_VERTICAL = '\u2502';
const CARD_EDGE = new Set([
  CARD_TOP_LEFT,
  CARD_TOP_RIGHT,
  CARD_BOTTOM_LEFT,
  CARD_BOTTOM_RIGHT,
  CARD_VERTICAL,
]);

function rightCardRows(frame: string): string[] {
  const lines = frame.split('\n');
  const span = rightCardSpan(lines);
  if (span === undefined) {
    // A narrow Tools pane puts the diagnostic after an inset rule. Scope to that region so
    // a matching tool row or a message below the card cannot satisfy the assertion.
    const divider = lines.findIndex((line) => /^\s*│\s*─+\s*│\s*$/u.test(line));
    const close = lines.findIndex(
      (line, index) => index > divider && line.includes(CARD_BOTTOM_RIGHT),
    );
    if (divider < 0 || close < 0) throw new Error('Picker detail region absent');
    return lines
      .slice(divider + 1, close)
      .map((line) => line.slice(line.indexOf(CARD_VERTICAL) + 1, line.lastIndexOf(CARD_VERTICAL)));
  }
  return lines
    .slice(span.top + 1, span.bottom)
    .map((line) => line.slice(span.left + 1, span.right));
}

function rightCardText(frame: string): string {
  return rightCardRows(frame)
    .join('\n')
    .replace(/[\u2500-\u257F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rightCardSpan(
  lines: readonly string[],
): { left: number; right: number; top: number; bottom: number } | undefined {
  const horizontalRun = `${CARD_HORIZONTAL}*`;
  const pattern = new RegExp(
    [
      `${CARD_TOP_LEFT}${horizontalRun}${CARD_TOP_RIGHT}`,
      `${CARD_BOTTOM_LEFT}${horizontalRun}${CARD_BOTTOM_RIGHT}`,
      `${CARD_VERTICAL}[^${CARD_VERTICAL}]*${CARD_VERTICAL}`,
    ].join('|'),
    'gu',
  );
  let anchor: { left: number; right: number; row: number } | undefined;
  for (let row = 0; row < lines.length; row += 1) {
    pattern.lastIndex = 0;
    const boxes: Array<{ left: number; right: number }> = [];
    for (const match of (lines[row] ?? '').matchAll(pattern)) {
      const left = match.index;
      if (left === undefined) continue;
      boxes.push({ left, right: left + match[0].length - 1 });
    }
    const card = boxes.length < 2 ? undefined : boxes[boxes.length - 1];
    if (card === undefined) continue;
    anchor = { left: card.left, right: card.right, row };
    break;
  }
  if (anchor === undefined) return undefined;
  let top = anchor.row;
  while (top > 0 && cardEdge(lines[top - 1] ?? '', anchor.left, anchor.right)) top -= 1;
  let bottom = anchor.row;
  while (
    bottom + 1 < lines.length &&
    cardEdge(lines[bottom + 1] ?? '', anchor.left, anchor.right)
  ) {
    bottom += 1;
  }
  const topLine = lines[top] ?? '';
  const bottomLine = lines[bottom] ?? '';
  if (topLine[anchor.left] !== CARD_TOP_LEFT || topLine[anchor.right] !== CARD_TOP_RIGHT) {
    return undefined;
  }
  if (
    bottomLine[anchor.left] !== CARD_BOTTOM_LEFT ||
    bottomLine[anchor.right] !== CARD_BOTTOM_RIGHT
  ) {
    return undefined;
  }
  return { left: anchor.left, right: anchor.right, top, bottom };
}

function cardEdge(line: string, left: number, right: number): boolean {
  const start = line[left];
  const end = line[right];
  return start !== undefined && end !== undefined && CARD_EDGE.has(start) && CARD_EDGE.has(end);
}

function twoColumnFrame(leftLines: readonly string[], rightLines: readonly string[]): string {
  const columnWidth = (lines: readonly string[]): number =>
    lines.reduce((width, line) => Math.max(width, line.length), 0);
  const leftWidth = columnWidth(leftLines);
  const rightWidth = columnWidth(rightLines);
  const cap = (leftChar: string, rightChar: string, size: number): string =>
    `${leftChar}${CARD_HORIZONTAL.repeat(size)}${rightChar}`;
  const row = (text: string, size: number): string =>
    `${CARD_VERTICAL}${text.padEnd(size)}${CARD_VERTICAL}`;
  const joinColumns = (left: string, right: string): string => `${left}   ${right}`;
  const body = Array.from({ length: Math.max(leftLines.length, rightLines.length) }, (_, index) =>
    joinColumns(row(leftLines[index] ?? '', leftWidth), row(rightLines[index] ?? '', rightWidth)),
  );
  return [
    joinColumns(
      cap(CARD_TOP_LEFT, CARD_TOP_RIGHT, leftWidth),
      cap(CARD_TOP_LEFT, CARD_TOP_RIGHT, rightWidth),
    ),
    ...body,
    joinColumns(
      cap(CARD_BOTTOM_LEFT, CARD_BOTTOM_RIGHT, leftWidth),
      cap(CARD_BOTTOM_LEFT, CARD_BOTTOM_RIGHT, rightWidth),
    ),
  ].join('\n');
}

function expectConsecutiveToolRows(frame: string, names: readonly string[]): void {
  const lines = frame.split('\n');
  const start = lines.findIndex((line) => line.includes(names[0] ?? ''));
  if (start < 0 || names[0] === undefined) throw new Error('tool row missing');
  for (let offset = 0; offset < names.length; offset += 1) {
    const name = names[offset];
    if (name === undefined) throw new Error('tool row missing');
    expect(lines[start + offset], name).toContain(name);
  }
}

/** Scenarios whose surface cannot mount at the default matrix and say so in the catalog. */
const SCENARIO_VIEWPORT_EXCEPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['workflow-review-resumed', ['120x40', '80x24', '60x18', '120x60']],
  ['workflow-review-long', ['120x40', '80x24', '60x18', '60x40']],
  ['workflow-cli-stop-continued', ['120x40', '80x24', '60x18', '120x60']],
  ['workflow-resumed-kept-work', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-resumed-cut-brief', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-paused-cut-seat', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-base-rerun-long-command', ['140x40', '120x40']],
  ['workflow-check-timed-out', ['120x40']],
  ['workflow-rail-click-first-build', ['120x24']],
  ['home-empty', ['120x40', '80x24', '60x18', '41x18', '40x18']],
  ['home-cold-detecting', ['80x40', '120x40']],
  ['home-cold-detecting-long-draft', ['80x24']],
  ['home-preparing-slow-long', ['60x18', '68x20', '80x24']],
  ['home-starting-slow-long', ['60x18', '68x20', '80x24', '120x40']],
  ['setup-starting-slow-long', ['60x18', '68x20', '80x24', '120x40']],
  ['setup-crew-reason-states', ['39x24']],
  ['workflow-continuing-slow-long', ['60x18', '68x20', '80x24', '120x40']],
  ['home-cold-failed', ['120x40', '80x24', '60x18', '160x45']],
  ['home-recent-check-failed', ['120x40', '80x24', '60x18', '160x45']],
  ['home-skills-completion', ['120x40', '80x24', '60x18', '160x45', '60x14']],
  ['overlay-skills', ['120x40', '80x24', '60x18', '160x45']],
  ['overlay-skills-list', ['120x40', '80x24', '60x18', '160x45']],
  ['overlay-settings-crew-full', ['120x40', '80x24', '60x18', '160x45']],
  [
    'home-preparation-runner-trust',
    ['120x40', '80x24', '60x18', '160x45', '42x30', '39x40', '40x20'],
  ],
  ['home-preparation-runner-trust-changed', ['120x40', '80x24', '60x18', '160x45']],
  ['home-cold-crew', ['120x40', '80x24', '60x18', '200x50']],
  ['home-wide-crew', ['120x40', '80x24', '60x18', '40x18']],
  ['workflow-crew-wide', ['120x40', '80x24', '60x18', '160x45', '200x50']],
  ['workflow-crew-wide-review-none', ['120x40', '80x24', '60x18', '160x45']],
  ['overlay-reviewer-picker-none', ['120x40', '80x24', '60x18', '160x45']],
  ['overlay-planner-picker-kilo', ['120x40', '80x24', '60x18', '105x40']],
  ['workflow-crew-kilo', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-crew-claude-resolved', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-seat-switched-balance', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-consult-quota-fallback', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-planning-seat-change', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-final-review-seat-change', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-resumed-review-fix-seat', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-seat-change', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-implementation-seat-change', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-build-brief-check-seat-change', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-implementation-shell-seat', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-implementation-shell-seat-resolved', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-seat-crew-changed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-seat-review-no-image', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-closed-summary', ['120x40', '80x24', '60x18', '160x45', '80x16']],
  ['workflow-final-review-checks-fold', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-final-review-checks-failed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-final-review-checks-running', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-final-review-checks-base', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-closed-ended', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-fix-cycles', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-stuck-planner', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-corrected', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-settled-passed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-settled-set-aside', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-settled-failed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-settled-unverified', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-task-cadence', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-task-cadence-settled', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-task-out-of-scope', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-complete-after-fix-tasks', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-fix-no-change', ['120x40', '80x24', '60x18', '160x45']],
  // At 60x12, moving the result menu selection must leave the transcript height fixed.
  ['workflow-ready-to-apply', ['120x40', '80x24', '60x18', '160x45', '60x12']],
  ['workflow-ready-crew-saved', ['120x40', '80x24', '60x18', '160x45', '200x50']],
  ['workflow-ready-seat-moved-auto', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-ready-seat-moved-model-line', ['100x30']],
  ['workflow-at-rest-crashed-build', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-apply-conflict', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-applying', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-applying-home-queued', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-applying-quit-queued', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-other-process-applying', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-at-rest-other-process-applying-clock', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-continuous-transcript', ['120x40', '80x24', '60x18', '160x45', '200x50']],
  ['workflow-continuous-transcript-ready', ['120x40', '80x24', '60x18', '160x45', '200x50']],
  ['workflow-recovery-balance-spent', ['120x40', '80x24', '60x18', '160x45', '200x50']],
  ['workflow-recovery-cursor-refusal', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-route-signed-out', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-model-not-listed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-model-refused', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-retry-exhausted', ['120x40', '80x24', '60x18', '140x16', '140x14', '140x12']],
  ['workflow-recovery-long-question', ['120x40', '80x24', '60x18', '100x20']],
  ['workflow-recovery-long-question-draft', ['60x18']],
  ['workflow-approval-confirm', ['120x40', '80x24', '60x18', '120x16', '120x14', '120x12']],
  ['workflow-approval-confirm-secret', ['120x40', '80x24', '60x18', '120x16', '120x14', '120x12']],
  ['workflow-recovery-plan-input-too-large', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-plan-output-limit', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-plan-seat', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-review-model-not-listed', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-seat-switched', ['120x40', '80x24', '60x18', '160x45', '64x20', '56x18']],
  ['workflow-seat-switched-manual', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-spent-b2-replay', ['200x50', '60x18']],
  ['workflow-recovery-fallback-used', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-apply-conflict', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-recovery-apply-partial-words', ['120x40', '80x24', '60x18', '60x30']],
  ['workflow-recovery-review-contract', ['120x40', '80x24', '60x18', '60x30']],
  ['home-recent-sessions', ['120x40', '80x24', '60x18']],
  ['home-recent-focus-short', ['80x16']],
  ['workflow-implementation', ['120x40', '80x24', '60x18', '160x45', '220x45']],
  ['workflow-implementation-silent', ['120x40', '80x24', '60x18', '160x45', '220x45']],
  ['workflow-review-check-running', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-check-reused', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-implementation-retry', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-implementation-escalated', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-review-fix-narrow-rail', ['22x45', '160x45', '120x40', '80x24', '60x18']],
  ['workflow-task-statuses', ['160x45', '80x24']],
  ['workflow-sidebar-command', ['160x45']],
  ['workflow-planning-cut-paths', ['60x18']],
  ['workflow-plan-card', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-edited', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-commenting', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-typed-command', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-steer-row', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-request-empty', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-render-note', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-no-image-reviewer', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-card-shared-command', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-plan-activity', ['120x40', '80x24', '60x18', '160x45', '220x45']],
  ['workflow-output-limit-warning', ['120x40', '160x45']],
  ['workflow-question', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-question-default', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-question-input', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-question-overflow', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-stop-menu-ended-rewound-gate', ['120x40', '80x24', '60x18', '60x40']],
  ['workflow-attempt-reverted', ['120x40', '80x24', '60x18', '60x40']],
  ['workflow-attempt-reverted-checkout', ['120x40', '80x24', '60x18', '60x40']],
  ['workflow-stop-sheet-fix-inserted', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-stop-sheet', ['120x40', '80x24', '60x18', '160x45']],
  [
    'workflow-stop-sheet-short',
    ['80x15', '80x14', '80x12', '80x10', '80x9', '60x12', '40x12', '40x10', '60x18'],
  ],
  [
    'workflow-approval-confirm-short',
    ['120x40', '80x24', '60x18', '80x11', '80x10', '80x9', '80x8', '60x10', '40x20'],
  ],
  ['workflow-approval-confirm-no-room', ['44x10', '48x10', '31x13']],
  [
    'workflow-approval-confirm-long-path',
    ['60x9', '60x11', '60x13', '60x14', '60x15', '80x11', '37x13'],
  ],
  [
    'workflow-approval-confirm-over-draft',
    [
      '120x40',
      '80x24',
      '60x18',
      '80x13',
      '80x12',
      '80x11',
      '80x10',
      '80x9',
      '80x8',
      '60x10',
      '40x20',
    ],
  ],
  [
    'workflow-approval-confirm-reason',
    [
      '120x40',
      '80x24',
      '60x18',
      '80x13',
      '80x12',
      '80x11',
      '80x10',
      '80x9',
      '80x8',
      '60x10',
      '40x20',
    ],
  ],
  [
    'workflow-plan-card-short',
    ['120x40', '80x24', '60x18', '80x12', '80x10', '80x9', '80x8', '60x10'],
  ],
  [
    'workflow-plan-card-long-gate',
    ['120x40', '80x24', '60x18', '160x45', '80x12', '80x10', '80x9', '80x8', '60x10'],
  ],
  ['workflow-question-short', ['80x13', '80x11', '80x10', '60x12']],
  ['workflow-planner-question-short', ['80x12', '80x10', '80x9']],
  ['workflow-planner-question-free-short', ['80x10', '80x9', '80x8']],
  ['workflow-recovery-short', ['80x15', '80x13', '80x11', '80x10', '80x8', '80x7', '60x11']],
  ['workflow-ready-planner-accept-short', ['80x14', '80x12', '80x10', '60x12']],
  ['workflow-stop-menu-pause', ['120x40', '80x24', '60x18', '160x45']],
  ['workflow-run-lock-not-released', ['120x40', '80x24', '60x18', '140x40']],
  ['workflow-recovery-typed-words', ['120x40', '80x24', '60x18', '140x40']],
  ['workflow-ready-typed-words', ['120x40', '80x24', '60x18', '140x40']],
  ['workflow-stop-sheet-typed-words', ['120x40', '80x24', '60x18', '140x40']],
]);

afterEach(() => {
  vi.unstubAllGlobals();
});

it('renders the review fix question at normal and short terminal sizes', () => {
  const scenario = findVisualScenario('workflow-review-fix-question');
  expect(scenario?.viewports.map(({ cols, rows }) => `${cols}x${rows}`)).toEqual(
    expect.arrayContaining(['80x24', '60x18']),
  );
});

describe('copy completion scenarios', () => {
  const ids = ['workflow-command-argument', 'workflow-copy-target-completion'];

  it('registers both copy completion IDs with the same fixture', () => {
    const [original, added] = ids.map((id) => screenFixtureRegistry.get(scenarioId(id)));
    expect(original).toBeDefined();
    expect(added).toBe(original);
  });

  it('lists both copy completion IDs in tui-shots --list', async () => {
    const stdout: string[] = [];
    const exitCode = await runTuiShots(['--list'], {
      io: { stdout: (line) => stdout.push(line), stderr: () => undefined },
    });
    expect(exitCode).toBe(0);
    expect(stdout.map((line) => line.split('\t')[0])).toEqual(expect.arrayContaining(ids));
  });

  it('selects each copy completion ID independently', async () => {
    const targets = await Promise.all(
      ids.map(async (id) => {
        const { selection } = await createCaptureRequest(
          {
            scenario: [id],
            viewport: ['120x40'],
            element: ['completion'],
            output: '.test-artifacts/ui',
            profile: 'unicode-color',
          },
          async (output) => resolve(output),
        );
        return selection.targets.map((target) => target.provenance.scenarioId);
      }),
    );
    expect(targets).toEqual(ids.map((id) => [id]));
  });

  it('shows message and command in both copy completion scenarios', async () => {
    for (const id of ids) {
      const scenario = findVisualScenario(id);
      const checkpoint = scenario?.checkpoints[0];
      const viewport = scenario?.viewports.find((size) => size.cols === 120 && size.rows === 40);
      if (scenario === undefined || checkpoint === undefined || viewport === undefined) {
        throw new Error(`Missing capture details for ${id}`);
      }

      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const rows = Array.from(
          frame.matchAll(/^[ │▌]*(message|brief|path|command)[ │]*$/gmu),
          ([, name]) => name,
        );
        expect(rows, `${id}\n${frame}`).toEqual(['message', 'command']);
      } finally {
        await handle.unmount();
      }
    }
  });
});

describe('visual catalog', () => {
  it('joins wrapped card text without intervening tool names', () => {
    const frame = twoColumnFrame(
      [' Claude Code CLI ', ' OpenCode CLI '],
      [' The review seat ', ' runs the planner '],
    );
    const card = rightCardText(frame);
    expect(plainFrame(frame)).not.toContain('The review seat runs the planner');
    expect(card).toContain('The review seat runs the planner');
    expect(card).not.toContain('Claude Code CLI');
    expect(card).not.toContain('OpenCode CLI');
  });

  it('does not satisfy a card assertion with text from the Tools column', () => {
    const columns = twoColumnFrame(
      [' Install the tested OpenAI Codex CLI version '],
      [' Unavailable '],
    );
    const frame = `${columns}\nstale models retained`;
    expect(plainFrame(frame)).toContain('Install the tested OpenAI Codex CLI version');
    expect(rightCardText(frame)).not.toContain('Install the tested OpenAI Codex CLI version');
    expect(rightCardText(frame)).toContain('Unavailable');
    expect(plainFrame(frame)).toContain('stale models retained');
  });

  it('rejects unrelated oversized content in the streamed projection', () => {
    const oversized = `unrelated ${'x'.repeat(WORKFLOW_FIXTURE_BOUNDS.maxStringLength)}`;
    expect(() =>
      assertProjectionBounds({
        scenarioId: scenarioId('workflow-implementation-streamed-targets'),
        feature: oversized,
        events: [],
        inputMode: 'normal',
        sidebarVisible: false,
      }),
    ).toThrow('workflow-implementation-streamed-targets exceeds the string bound');
  });

  it('does not exempt streamed payloads in other projections', () => {
    const absolute = resolve(VISUAL_FIXTURE_PROJECT_DIR, 'src/engine/calls/activity-memory.ts');
    const relativeTarget = relative(VISUAL_FIXTURE_PROJECT_DIR, absolute);
    const payload = JSON.stringify({ file_path: absolute });
    const absoluteEscaped = JSON.stringify(absolute).slice(1, -1);
    const relativeEscaped = JSON.stringify(relativeTarget).slice(1, -1);
    const normalizedPayload = payload.split(absoluteEscaped).join(relativeEscaped);
    const bound = WORKFLOW_FIXTURE_BOUNDS.maxStringLength;
    const filler =
      payload.length > bound && normalizedPayload.length <= bound
        ? ''
        : 'x'.repeat(Math.max(0, bound - normalizedPayload.length));
    const value = `${payload}${filler}`;
    expect(value.length).toBeGreaterThan(bound);
    expect(normalizedPayload.length + filler.length).toBeLessThanOrEqual(bound);
    expect(() =>
      assertProjectionBounds({
        scenarioId: scenarioId('workflow-planning'),
        feature: value,
        events: [],
        inputMode: 'normal',
        sidebarVisible: false,
      }),
    ).toThrow('workflow-planning exceeds the string bound');
  });

  it.each([
    ['home-preparation-runner-trust', 'Tool check failed'],
    ['home-preparation-runner-trust-changed', 'Tools not checked'],
  ])('keeps the notice under the %s capture fixture', async (id, notice) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error(`Missing capture scenario ${id}`);

    const viewport = scenario.viewports.find((size) => size.cols === 80);
    if (!viewport) throw new Error(`Missing 80-column viewport for ${id}`);

    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = await handle.waitForCheckpoint({
        predicate: ({ output }) => output.includes('Deny'),
      });
      expect(stripAnsiStyles(frame)).not.toContain(notice);
      closeApprovalPrompt();
      await vi.waitFor(() => {
        expect(stripAnsiStyles(handle.lastFrame() ?? '')).toContain(
          `${notice} · /refresh to retry`,
        );
      });
      expect(scenario.viewports.map(formatViewport)).toEqual(
        expect.arrayContaining(['80x24', '120x40', '160x45']),
      );
    } finally {
      await handle.unmount();
    }
  });

  it('shows a catalog model with the same name in the Settings crew and fallback rows', async () => {
    const scenario = findVisualScenario('overlay-settings-fallback-catalog');
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports.find((size) => size.cols === 120);
    if (!scenario || !checkpoint || !viewport) throw new Error('Missing catalog fallback scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('Crew');
      expect(frame).toContain('Fallback');
      expect(frame.match(/OpenAI Codex CLI · GPT-6-Luna/g)?.length).toBeGreaterThanOrEqual(2);
      expect(frame).not.toContain('GPT-6 Luna');
    } finally {
      await handle.unmount();
    }
  });

  it('shows the saved custom model the crew row opened as a closed row that confirms', async () => {
    const scenario = findVisualScenario('overlay-picker-custom-model-no-children');
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports.find((size) => size.cols === 120);
    if (!scenario || !checkpoint || !viewport) throw new Error('Missing custom model scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      const row = rightCardRows(frame).find((line) => line.includes('Zz Custom Model'));
      expect(row).toContain('▌');
      expect(row).not.toContain('▴');
      expect(frame).toContain('⏎ confirm · esc cancel');
    } finally {
      await handle.unmount();
    }
  });

  it.each(REQUIRED_VIEWPORTS)(
    'keeps the same-seat refusal visible in the picker byline at $cols x $rows',
    async (viewport) => {
      const scenario = findVisualScenario('overlay-fallback-picker-same-seat');
      const checkpoint = scenario?.checkpoints[0];
      if (!scenario || !checkpoint) throw new Error('Missing same-seat fallback scenario');
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        expect(feedbackStore.get()).toEqual({
          message: 'BUILD runs OpenAI Codex CLI · GPT-6-Astra now · choose another tool or model',
          severity: 'warning',
        });
        // The byline notice wraps the refusal, so its words are read across the bar edges.
        const words = acrossNoticeEdges(frame);
        expect(words).toContain('BUILD runs OpenAI Codex CLI · GPT-6-Astra now');
        expect(words).toContain('another tool or model');
        expect(frame).not.toContain('no --model flag');
      } finally {
        await handle.unmount();
      }
    },
  );

  it.each([
    ['overlay-picker-version-timeout-signed-out', 'Needs sign-in', 'Sign in to OpenAI Codex CLI'],
    ['overlay-picker-version-timeout-signed-in', 'Unverified', 'Verify OpenAI Codex CLI against'],
  ])('names the next step after a slow version probe in %s', async (id, state, step) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error('Missing version timeout scenario');
    for (const viewport of REQUIRED_VIEWPORTS) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const card = rightCardText(frame);
        expect(card).toContain(state);
        expect(card).toContain(step);
        expect(card).toContain('Its models show here when it is ready.');
        expect(card).toContain('Saved choice:');
        expect(frame).not.toContain('does not support model listing');
        expect(frame).not.toContain('Model detection timed out');
        expect(frame).not.toContain('Bundled model list');
      } finally {
        await handle.unmount();
      }
    }
  });

  it.each([
    ['overlay-picker-older-tool', 'Incompatible', 'Install the tested OpenAI Codex CLI version'],
    [
      'overlay-picker-older-tool-stale',
      'Incompatible',
      'Install the tested OpenAI Codex CLI version',
    ],
    ['overlay-picker-unread-version', 'Unverified', 'Verify OpenAI Codex CLI against'],
    [
      'overlay-picker-signed-out-stale',
      'Needs sign-in',
      'Sign in to OpenAI Codex CLI, then ctrl+r.',
    ],
  ])('names the status and the remedy in %s', async (id, state, remedy) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error('Missing readiness scenario');
    for (const viewport of REQUIRED_VIEWPORTS) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const card = rightCardText(frame);
        expect(card).toContain(state);
        expect(card).toContain(remedy);
        expect(card).toContain('Its models show here when it is ready.');
        const rows = rightCardRows(frame).map((row) => row.trim());
        const saved = rows.indexOf('Saved choice:');
        expect(saved).toBeGreaterThan(-1);
        expect(rows.slice(saved + 1).join(' ')).not.toContain('…');
        expect(frame).not.toContain('does not support model listing');
        expect(frame).not.toContain('Bundled model list');
        expect(frame).not.toContain('Models from an earlier check');
        expect(frame).not.toContain('stale models retained');
        expect(frame).not.toContain('7 stale models retained');
        expect(frame).not.toContain('Model detection timed out');
      } finally {
        await handle.unmount();
      }
    }
  });

  it.each([
    {
      id: 'overlay-picker-tool-not-installed',
      title: 'Unavailable',
      remedy: 'Install Cursor Agent CLI, then ctrl+r.',
    },
    {
      id: 'overlay-picker-tool-unverified',
      title: 'Unverified',
      remedy: 'Verify Kilo Code CLI against tested version',
    },
    {
      id: 'overlay-picker-tool-unverified-auth',
      title: 'Unverified',
      remedy: 'If a call to Cursor Agent CLI fails to authenticate, sign in again.',
    },
    {
      id: 'overlay-picker-tool-incompatible',
      title: 'Incompatible',
      remedy: 'Install the tested OpenAI Codex CLI version',
    },
    {
      id: 'overlay-picker-tool-untrusted',
      title: 'Untrusted',
      remedy: 'Install OpenCode CLI outside the project',
    },
    {
      id: 'overlay-picker-tool-disabled',
      title: 'Disabled',
      remedy: 'Enable Command Code CLI before selecting it',
    },
  ])('shows the $title card for $id', async ({ id, title, remedy }) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error(`Missing readiness card ${id}`);
    for (const viewport of REQUIRED_VIEWPORTS) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const card = rightCardText(frame);
        expect(card).toContain(title);
        expect(card).toContain(remedy);
        expect(card).toContain('Its models show here when it is ready.');
        expect(frame).toContain('↑↓ select · esc cancel · ctrl+r refresh');
        expect(frame).not.toContain('⏎');
        expect(frame).not.toContain('Models');
        expect(frame).not.toContain('Add custom model');
        expect(frame).not.toContain('Saved choice:');
        expect(frame).not.toContain('Bundled model list');
        expect(frame).not.toContain('Models from an earlier check');
      } finally {
        await handle.unmount();
      }
    }
  });

  it.each(REQUIRED_VIEWPORTS)(
    'shows the untrusted-tool card without route rows at $cols x $rows',
    async (viewport) => {
      const scenario = findVisualScenario('overlay-picker-routes-unchecked');
      const checkpoint = scenario?.checkpoints[0];
      if (!scenario || !checkpoint) throw new Error('Missing routes-unchecked scenario');
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const card = rightCardText(frame);
        expect(card).toContain('Untrusted');
        expect(card).toContain('Install OpenCode CLI outside the project');
        expect(card).toContain('Its models show here when it is ready.');
        expect(card).toContain('Saved choice:');
        expect(frame).not.toContain('opencode-go');
        expect(frame).not.toContain('needs sign-in');
        expect(frame).toContain('↑↓ select · esc cancel · ctrl+r refresh');
        expect(frame).not.toContain('⏎');
      } finally {
        await handle.unmount();
      }
    },
  );

  it('keeps the whole remedy on the unverified-auth card at 60x18', async () => {
    const scenario = findVisualScenario('overlay-picker-tool-unverified-auth');
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error('Missing unverified-auth scenario');
    const handle = await mountGalleryScenario({
      scenario,
      checkpoint,
      viewport: viewport({ cols: 60, rows: 18 }),
    });
    try {
      const card = rightCardText(stripAnsiStyles(await handle.waitForCheckpoint()));
      expect(card).toContain('only a real call does.');
    } finally {
      await handle.unmount();
    }
  });

  it('keeps the saved choice below the full remedy at 60x18', async () => {
    const scenario = findVisualScenario('overlay-picker-routes-unchecked');
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error('Missing routes-unchecked scenario');
    const handle = await mountGalleryScenario({
      scenario,
      checkpoint,
      viewport: viewport({ cols: 60, rows: 18 }),
    });
    try {
      const rows = rightCardRows(stripAnsiStyles(await handle.waitForCheckpoint()))
        .map((row) => row.trim())
        .filter((row) => row !== '');
      expect(rows).toContain('Saved choice:');
      expect(rows.at(-1)).not.toMatch(/…$/);
    } finally {
      await handle.unmount();
    }
  });

  it.each(REQUIRED_VIEWPORTS)(
    'keeps the ready tool models and the stale footer at $cols x $rows',
    async (viewport) => {
      const scenario = findVisualScenario('overlay-picker-ready-stale');
      const checkpoint = scenario?.checkpoints[0];
      if (!scenario || !checkpoint) throw new Error('Missing ready-stale scenario');
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        const plain = plainFrame(frame);
        expect(plain).toContain('GPT-6-Astra');
        expect(plain).toContain('GPT-6-Sol');
        expect(plain).toContain('stale models retained');
        expect(plain).toContain('Models');
        expect(plain).not.toContain('Its models show here when it is ready.');
      } finally {
        await handle.unmount();
      }
    },
  );

  it.each([
    ['overlay-planner-picker-antigravity', 'medium'],
    ['overlay-planner-picker-antigravity-listed', 'high'],
    ['overlay-planner-picker-antigravity-low', 'low'],
    ['overlay-settings-antigravity-low', 'low'],
  ])('shows the saved Antigravity level in %s', async (id, level) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports.find((size) => size.cols === 120);
    if (!scenario || !checkpoint || !viewport) throw new Error('Missing Antigravity scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(configStore.get().config?.planner).toMatchObject({
        model: `gemini-3.8-flash-${level}`,
      });
      expect(configStore.get().config?.planner).not.toHaveProperty('effort');
      if (id.startsWith('overlay-planner-picker')) {
        expect(frame).toContain(`gemini-3.8-flash-${level} · ${level}`);
        expect(frame).toContain('Claude Opus 5.5');
        expect(frame).toContain('Claude Sonnet 5.5');
        expect(frame).not.toContain('Gemini 3.7');
      } else {
        expect(frame).toContain(`Google Antigravity CLI · Gemini 3.8 Flash · ${level}`);
      }
    } finally {
      await handle.unmount();
    }
  });

  it('lists idle and filtered tools in one order without group rows', async () => {
    const idleNames = [
      'OpenAI Codex CLI',
      'Claude Code CLI',
      'Kilo Code CLI',
      'Command Code CLI',
      'Cursor Agent CLI',
      'Google Antigravity CLI',
      'OpenCode CLI',
    ];
    const filteredNames = [
      'OpenAI Codex CLI',
      'Claude Code CLI',
      'Kilo Code CLI',
      'Command Code CLI',
      'OpenCode CLI',
    ];
    for (const [id, names] of [
      ['overlay-picker-tool-order', idleNames],
      ['overlay-picker-tool-order-filter', filteredNames],
    ] as const) {
      const scenario = findVisualScenario(id);
      const checkpoint = scenario?.checkpoints[0];
      const size = scenario?.viewports.find((item) => item.cols === 120);
      if (!scenario || !checkpoint || !size) throw new Error(`Missing ${id}`);
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        expectConsecutiveToolRows(frame, names);
        expect(frame).not.toContain('+ Add custom command');
        expect(frame).not.toContain('Local connections');
        expect(frame).not.toContain('CLI tools');
        if (id === 'overlay-picker-tool-order-filter') {
          expect(frame).not.toContain('Cursor Agent CLI');
          expect(frame).not.toContain('Google Antigravity CLI');
        }
      } finally {
        await handle.unmount();
      }
    }
  });

  it('registers the historical smoke replay and expanded recovery checkpoints', () => {
    const replay = findVisualScenario('workflow-spent-b2-replay');
    expect(replay?.viewports.map(formatViewport)).toEqual(['200x50', '60x18']);
    expect(replay?.checkpoints[0]).toMatchObject({ id: 'spent-b2-replay', kind: 'implementation' });
    expect(workflowFixtureRegistry.has(scenarioId('workflow-spent-b2-replay'))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId('spent-b2-replay'))).toBe(true);
    expect(replay?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'spent-b2-replay',
      'spent-b2-replay-t001-activity',
      'spent-b2-replay-t001-completion',
      'spent-b2-replay-t002-activity',
      'spent-b2-replay-t002-completion',
    ]);
    const switched = findVisualScenario('workflow-seat-switched');
    expect(switched?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'seat-switched',
      'seat-switched-expanded-recovery',
    ]);
    expect(workflowCheckpointPredicates.has(checkpointId('seat-switched-expanded-recovery'))).toBe(
      true,
    );
    const consult = findVisualScenario('workflow-consult-quota-fallback');
    expect(consult?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'consult-quota-fallback',
      'consult-quota-fallback-expanded-recovery',
    ]);
    expect(workflowFixtureRegistry.has(scenarioId('workflow-consult-quota-fallback'))).toBe(true);
    for (const checkpoint of consult?.checkpoints ?? []) {
      expect(workflowCheckpointPredicates.has(checkpoint.id)).toBe(true);
    }
  });

  it('captures both lines of the planner answer at the multiline checkpoint', async () => {
    const scenario = findVisualScenario('workflow-question-input');
    const checkpoint = scenario?.checkpoints.find(
      (value) => value.id === 'question-input-multiline',
    );
    const size = scenario?.viewports[0];
    if (!scenario || !checkpoint || !size) throw new Error('Missing multiline question checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('Review the current diff');
      expect(frame).toContain('Keep the public API.');
    } finally {
      await handle.unmount();
    }
  });

  it.each([
    [
      'spent-b2-replay-t001-activity',
      ['BUILD activity  5 updates', '+2 earlier', 'Edit    test/text.test.js'],
    ],
    ['spent-b2-replay-t001-completion', ['src/text.js · test/text.test.js']],
    [
      'spent-b2-replay-t002-activity',
      ['BUILD activity  4 updates', '+1 earlier · ctrl+o', 'Edit    test/preview.test.js'],
    ],
    ['spent-b2-replay-t002-completion', ['src/preview.js · test/preview.test.js']],
  ])('captures visible replay rows at 60x18 for %s', async (id, markers) => {
    const scenario = findVisualScenario('workflow-spent-b2-replay');
    const checkpoint = scenario?.checkpoints.find((value) => value.id === id);
    const narrow = scenario?.viewports.find((value) => value.cols === 60 && value.rows === 18);
    if (!scenario || !checkpoint || !narrow) throw new Error(`Missing replay checkpoint ${id}`);
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: narrow });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      for (const marker of markers) expect(frame).toContain(marker);
      const predicate = workflowCheckpointPredicates.get(checkpoint.id);
      expect(predicate?.({ scenario, checkpoint, viewport: narrow, output: '' })).toBe(false);
    } finally {
      await handle.unmount();
    }
  });

  it.each(['120x40', '80x24', '60x18', '160x45'])(
    'opens the check group of a passed final review with ctrl+o at %s',
    async (size) => {
      const scenario = findVisualScenario('workflow-final-review-checks-fold');
      const checkpoint = scenario?.checkpoints.find(
        (value) => value.id === 'final-review-checks-fold-expanded',
      );
      const view = scenario?.viewports.find((value) => formatViewport(value) === size);
      if (!scenario || !checkpoint || !view) throw new Error(`Missing check group view ${size}`);
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: view });
      try {
        await handle.waitForCheckpoint();
      } finally {
        await handle.unmount();
      }
    },
  );

  it.each([
    ['workflow-recovery-no-fallback', 'Change BUILD tool'],
    ['workflow-recovery-fallback-used', 'Change BUILD tool'],
    ['workflow-recovery-fallback-not-installed', 'Change BUILD tool'],
    ['workflow-seat-switched', 'BUILD  OpenCode CLI'],
    ['workflow-seat-switched-manual', 'BUILD  OpenCode CLI'],
  ])('registers %s at every required viewport', (id, marker) => {
    const scenario = findVisualScenario(id);
    expect(scenario, id).toBeDefined();
    expect(scenario?.viewports).toEqual(
      id === 'workflow-recovery-no-fallback' || id === 'workflow-recovery-fallback-not-installed'
        ? REQUIRED_VIEWPORTS
        : id === 'workflow-seat-switched'
          ? [...WIDE_VIEWPORTS, viewport({ cols: 64, rows: 20 }), viewport({ cols: 56, rows: 18 })]
          : WIDE_VIEWPORTS,
    );
    expect(scenario?.checkpoints[0]?.marker).toBe(marker);
  });

  it('registers the tool-details activity scenario at every required viewport', () => {
    const scenario = findVisualScenario('workflow-implementation-tool-details');
    const shell = findVisualScenario('workflow-implementation-shell-wrapper');
    expect(scenario?.title).toBe(
      'Workflow · read ranges, edit line counts and command descriptions in the activity rows',
    );
    expect(scenario?.viewports).toEqual(REQUIRED_VIEWPORTS);
    expect(scenario?.checkpoints[0]).toMatchObject({
      id: 'implementation-tool-details',
      title: 'Each activity row tells its call apart',
      kind: 'implementation',
      marker: 'Count the action flags',
    });
    expect(scenario?.elements.map((element) => element.id)).toEqual(
      shell?.elements.map((element) => element.id),
    );
    expect(workflowFixtureRegistry.has(scenarioId('workflow-implementation-tool-details'))).toBe(
      true,
    );
    expect(workflowCheckpointPredicates.has(checkpointId('implementation-tool-details'))).toBe(
      true,
    );
  });

  it.each([
    ['workflow-review-task-cadence', 'Review T002'],
    ['workflow-review-task-cadence-settled', 'Final review after 1 fix cycle passed'],
    ['workflow-review-task-out-of-scope', 'Review T001 passed'],
  ])('registers %s with its review checkpoint and sidebar viewport', (id, marker) => {
    const scenario = findVisualScenario(id);
    expect(scenario?.checkpoints[0]?.marker).toBe(marker);
    expect(scenario?.viewports.map(formatViewport)).toEqual(['120x40', '80x24', '60x18', '160x45']);
    expect(scenario?.elements.map((element) => element.id)).toContain('sidebar');
    expect(workflowFixtureRegistry.has(scenarioId(id))).toBe(true);
  });

  it.each([
    [
      'workflow-command-image-refused',
      'command-image-refused',
      'A command sends no image',
      'failure',
    ],
    ['workflow-plan-card-usage-refused', 'plan-card-usage-refused', 'takes no argument', 'failure'],
    ['workflow-plan-card-steer-row', 'plan-card-steer-row', 'Send a correction now', 'review'],
  ] as const)('registers %s with its command checkpoint', (id, checkpoint, marker, kind) => {
    const scenario = findVisualScenario(id);
    expect(scenario?.checkpoints[0]).toMatchObject({ id: checkpoint, marker, kind });
    expect(workflowFixtureRegistry.has(scenarioId(id))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId(checkpoint))).toBe(true);
  });

  it('registers the refusal checkpoints beside their base scenarios', () => {
    const ids = VISUAL_CATALOG.map((scenario) => scenario.id);
    expect(ids.indexOf(scenarioId('workflow-apply-recheck-words-refused'))).toBe(
      ids.indexOf(scenarioId('workflow-apply-recheck-review-none')) + 1,
    );
    expect(ids.indexOf(scenarioId('workflow-stop-steer-refused'))).toBe(
      ids.indexOf(scenarioId('workflow-stopping')) + 1,
    );

    const apply = findVisualScenario('workflow-apply-recheck-words-refused');
    expect(apply?.checkpoints[0]).toMatchObject({
      id: 'apply-recheck-words-refused',
      kind: 'implementation',
      marker: 'Apply takes no message',
    });
    expect(apply?.viewports).toEqual(REQUIRED_VIEWPORTS);
    expect(apply?.elements.map((element) => element.id)).toEqual([
      'header',
      'transcript',
      'composer',
    ]);
    expect(workflowFixtureRegistry.has(scenarioId('workflow-apply-recheck-words-refused'))).toBe(
      true,
    );
    expect(workflowCheckpointPredicates.has(checkpointId('apply-recheck-words-refused'))).toBe(
      true,
    );

    const stop = findVisualScenario('workflow-stop-steer-refused');
    expect(stop?.checkpoints[0]).toMatchObject({
      id: 'stop-steer-refused',
      kind: 'implementation',
      marker: 'Finish stopping before steering',
    });
    expect(stop?.viewports).toEqual(REQUIRED_VIEWPORTS);
    expect(stop?.elements.map((element) => element.id)).toEqual([
      'header',
      'transcript',
      'composer',
    ]);
    expect(workflowFixtureRegistry.has(scenarioId('workflow-stop-steer-refused'))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId('stop-steer-refused'))).toBe(true);

    expect(findVisualScenario('workflow-apply-recheck-review-none')?.checkpoints[0]?.id).toBe(
      'apply-recheck-review-none',
    );
    expect(findVisualScenario('workflow-stopping')?.checkpoints[0]?.id).toBe('stopping');
  });

  it('keeps the image reason and the command line with its image at 120 columns', async () => {
    const scenario = findVisualScenario('workflow-command-image-refused');
    const checkpoint = scenario?.checkpoints[0];
    const size = scenario?.viewports.find((value) => value.cols === 120 && value.rows === 40);
    if (!scenario || !checkpoint || !size) throw new Error('Missing image refusal scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(feedbackStore.get()).toEqual({
        severity: 'warning',
        message: 'A command sends no image. Remove the image.',
      });
      expect(frame).toContain('A command sends no image. Remove the image.');
      expect(frame).toContain('/steer fix the layout [image #1]');
    } finally {
      await handle.unmount();
    }
  });

  it('gives /end with an argument back over the whole plan card at 120 columns', async () => {
    const scenario = findVisualScenario('workflow-plan-card-usage-refused');
    const checkpoint = scenario?.checkpoints[0];
    const size = scenario?.viewports.find((value) => value.cols === 120 && value.rows === 40);
    if (!scenario || !checkpoint || !size) throw new Error('Missing usage refusal scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(feedbackStore.get()).toEqual({
        severity: 'warning',
        message: '/end takes no argument. Usage: /end',
      });
      expect(frame).toContain('/end takes no argument. Usage: /end');
      expect(frame).toContain('› /end now');
      expect(frame).toContain('Approve plan and start the build');
    } finally {
      await handle.unmount();
    }
  });

  it.each([120, 160])('shows the whole /steer description at %s columns', async (cols) => {
    const scenario = findVisualScenario('workflow-plan-card-steer-row');
    const checkpoint = scenario?.checkpoints[0];
    const size = scenario?.viewports.find((value) => value.cols === cols);
    if (!scenario || !checkpoint || !size) throw new Error('Missing steer row scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      const row = frame.split('\n').find((line) => line.includes('/steer'));
      expect(row).toContain('Send a correction now; a running call stops first');
      expect(frame).not.toContain('Approve plan and start the build');
    } finally {
      await handle.unmount();
    }
  });

  it('keeps the /steer row and the start of its description at 60 columns', async () => {
    const scenario = findVisualScenario('workflow-plan-card-steer-row');
    const checkpoint = scenario?.checkpoints[0];
    const size = scenario?.viewports.find((value) => value.cols === 60 && value.rows === 18);
    if (!scenario || !checkpoint || !size) throw new Error('Missing steer row scenario');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      const row = frame.split('\n').find((line) => line.includes('/steer'));
      expect(row).toContain('Send a correction now');
      expect(frame.replace(/[│▌]/gu, ' ').replace(/\s+/gu, ' ')).toContain(
        'Send a correction now; a running call stops first',
      );
    } finally {
      await handle.unmount();
    }
  });

  it('covers Form C with inserted fixes and status words with a sidebar', () => {
    const narrow = findVisualScenario('workflow-review-fix-narrow-rail');
    expect(narrow?.checkpoints[0]?.marker).toBe('4/7 briefs passed');
    expect(narrow?.viewports.map(formatViewport)).toEqual([
      '22x45',
      '160x45',
      '120x40',
      '80x24',
      '60x18',
    ]);
    expect(narrow?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'review-fix-narrow-rail',
      'review-fix-narrow-rail-stop',
    ]);
    expect(
      selectRailFormAndLine({
        cols: 22,
        railWidths: { B: 27, BShort: 21, C: 10 },
        modelLineCells: 60,
        toolLineCells: 42,
      }).form,
    ).toBe('C');
    const statuses = findVisualScenario('workflow-task-statuses');
    expect(statuses?.viewports.map(formatViewport)).toEqual(['160x45', '80x24']);
  });

  it('covers the moved BUILD seat keeping the model line beside the one-stage rail', () => {
    const scenario = findVisualScenario('workflow-ready-seat-moved-model-line');
    const moved = findVisualScenario('workflow-ready-seat-moved-auto');

    expect(scenario?.viewports.map(formatViewport)).toEqual(['100x30']);
    expect(scenario?.checkpoints[0]).toMatchObject({
      id: 'ready-seat-moved-model-line',
      kind: 'ready',
      marker: 'Ready to apply',
    });
    expect(scenario?.elements.map((element) => element.id)).toEqual(
      moved?.elements.map((element) => element.id),
    );
    expect(workflowFixtureRegistry.has(scenarioId('workflow-ready-seat-moved-model-line'))).toBe(
      true,
    );
    expect(workflowCheckpointPredicates.has(checkpointId('ready-seat-moved-model-line'))).toBe(
      true,
    );
    const projection = workflowProjectionRegistry.get(
      scenarioId('workflow-ready-seat-moved-model-line'),
    );
    const movedProjection = workflowProjectionRegistry.get(
      scenarioId('workflow-ready-seat-moved-auto'),
    );
    expect(projection).toEqual({
      ...movedProjection,
      scenarioId: scenarioId('workflow-ready-seat-moved-model-line'),
    });
  });

  it('covers the running inserted fix pause copy and the sidebar above 120 columns', () => {
    const scenario = findVisualScenario('workflow-stop-sheet-fix-inserted');
    expect(scenario?.checkpoints[0]?.marker).toBe('finish T006');
    expect(scenario?.viewports.map(formatViewport)).toEqual(['120x40', '80x24', '60x18', '160x45']);
  });

  it.each([
    ['workflow-continuous-transcript', 'continuous-transcript', 'implementation'],
    ['workflow-continuous-transcript-ready', 'continuous-transcript-ready', 'success'],
  ])('covers %s with a registered transcript checkpoint', (id, checkpoint, kind) => {
    const scenario = findVisualScenario(id);
    expect(scenario?.checkpoints[0]).toMatchObject({ id: checkpoint, kind });
    expect(scenario?.viewports).toEqual([...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })]);
    expect(scenario?.elements.map((element) => element.id)).toEqual([
      'header',
      'transcript',
      'sidebar',
    ]);
    expect(workflowFixtureRegistry.has(scenarioId(id))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId(checkpoint))).toBe(true);
  });

  it.each([
    'workflow-implementation-narration',
    'workflow-implementation-adjacent-narration',
    'workflow-implementation-fenced-handback',
  ])('rejects raw file-link markdown in the %s checkpoint', (id) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports[0];
    const predicate = checkpoint && workflowCheckpointPredicates.get(checkpoint.id);
    if (!scenario || !checkpoint || !viewport || !predicate)
      throw new Error(`Missing narration checkpoint ${id}`);
    expect(
      predicate({
        scenario,
        checkpoint,
        viewport,
        output: `${checkpoint.marker}\nbriefs passed\n[src/row.ts](file:///tmp/src/row.ts)`,
      }),
    ).toBe(false);
  });

  it('keeps the recovery stop-sheet predicate separate from generic ready checkpoints', () => {
    const scenario = findVisualScenario('workflow-stop-sheet-recovery');

    expect(scenario?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual([
      'stop-sheet-recovery',
    ]);
    expect(workflowCheckpointPredicates.has(checkpointId('stop-sheet-recovery'))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId('ready'))).toBe(false);
  });

  it('rejects recovery stop-sheet frames that offer pause or typed correction', () => {
    const scenario = findVisualScenario('workflow-stop-sheet-recovery');
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports[0];
    const predicate = workflowCheckpointPredicates.get(checkpointId('stop-sheet-recovery'));
    if (
      scenario === undefined ||
      checkpoint === undefined ||
      viewport === undefined ||
      predicate === undefined
    ) {
      throw new Error('Missing recovery stop-sheet checkpoint');
    }
    const context = { scenario, checkpoint, viewport, output: 'Stop options\nStop now\nEnd run' };

    expect(predicate(context)).toBe(true);
    for (const stale of ['Pause after this brief', 'tab to type a correction']) {
      expect(predicate({ ...context, output: `${context.output}\n${stale}` })).toBe(false);
    }
  });

  it('requires the balance headline before capturing a spent-balance frame', () => {
    const scenario = findVisualScenario('workflow-recovery-balance-spent');

    expect(scenario?.checkpoints[0]?.marker).toBe(
      'Seat down · Balance spent on deepseek (OpenCode CLI)',
    );
  });

  it('covers an automatic balance switch and its sidebar at a wide viewport', () => {
    const scenario = findVisualScenario('workflow-seat-switched-balance');

    expect(scenario?.checkpoints[0]?.marker).toBe('BUILD  OpenCode CLI');
    expect(scenario?.viewports.map(formatViewport)).toEqual(['120x40', '80x24', '60x18', '160x45']);
    expect(scenario?.elements.map((element) => element.id)).toContain('sidebar');
  });

  it('keeps the interrupted fix row stopped while the continued brief runs', async () => {
    const scenario = findVisualScenario('workflow-fix-check-stopped-continued');
    if (scenario === undefined) throw new Error('Missing stopped-check scenario');
    const checkpoint = scenario.checkpoints[0];
    const viewport = scenario.viewports.find((size) => size.cols === 80);
    if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('Fix check V2 · npm test · stopped');
      expect(frame).toContain('working on T904');
      expect(frame).toContain('Stopped at T904');
      expect(frame).not.toContain('Stopped mid-turn');
      expect(frame).not.toContain('Fix check V2 · npm test · running');
      expect(frame).not.toContain('running 0:40');
    } finally {
      await handle.unmount();
    }
  });
  it.each([80, 120])(
    'shows render collection and its twelve-second clock at %s columns',
    async (cols) => {
      const scenario = findVisualScenario('workflow-review-render-running');
      if (scenario === undefined) throw new Error('Missing render scenario');
      const checkpoint = scenario.checkpoints[0];
      const viewport = scenario.viewports.find((size) => size.cols === cols);
      if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        const frame = stripAnsiStyles(await handle.waitForCheckpoint());
        expect(frame).toContain('3/3 briefs passed');
        expect(frame).toContain('Review · Render workflow-review');
        expect(frame).toContain('running 0:12');
        expect(frame).toContain('Review · Render workflow-review 0:12');
        const plain = workflowTranscriptText();
        for (const id of ['T901', 'T902', 'T903']) expect(plain).toContain(`● ${id}`);
        expect(plain).toMatch(/● T902[^\n]*registry\.ts/);
        expect(plain).toMatch(/● T903[^\n]*review-fixture\.md/);
        expect(frame).toContain('Render workflow-plan-compiled · rendered · 14.2s');
        expect(frame).toContain('Render workflow-implementation · failed · 11.0s');
        expect(frame).toContain('Render workflow-review · running');
        expect(frame).not.toContain('npm run tui-shots');
      } finally {
        await handle.unmount();
      }
    },
  );
  it.each([80, 120])('names the consult brief in build progress at %s columns', async (cols) => {
    const scenario = findVisualScenario('workflow-build-consult');
    if (scenario === undefined) throw new Error('Missing consult scenario');
    const checkpoint = scenario.checkpoints[0];
    const viewport = scenario.viewports.find((size) => size.cols === cols);
    if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain(
        'PLAN · Claude Code CLI · Claude Sonnet 4 · answering the consult on T901',
      );
    } finally {
      await handle.unmount();
    }
  });

  it.each([80, 120])('names the plan seat on a fix-task consult at %s columns', async (cols) => {
    const scenario = findVisualScenario('workflow-build-fix-consult');
    if (scenario === undefined) throw new Error('Missing fix consult scenario');
    const checkpoint = scenario.checkpoints[0];
    const viewport = scenario.viewports.find((size) => size.cols === cols);
    if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain(
        'PLAN · Claude Code CLI · Claude Sonnet 4 · answering the consult on T904',
      );
      expect(frame).toContain('PLAN → T904: guidance');
    } finally {
      await handle.unmount();
    }
  });

  it.each([80, 120])('keeps fix-check phrases whole at %s columns', async (cols) => {
    const scenario = findVisualScenario('workflow-fix-check-done');
    if (scenario === undefined) throw new Error('Missing fix-check scenario');
    const checkpoint = scenario.checkpoints[0];
    const viewport = scenario.viewports.find((size) => size.cols === cols);
    if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame.replaceAll('\u00a0', ' ')).toContain('npm test · failed · 1 failure');
      for (const phrase of [
        '1 left to T905',
        '1 of 2 failures gone',
        '2 others left for their fix briefs or the next review',
      ]) {
        expect(frame).toContain(phrase.replaceAll(' ', '\u00a0'));
      }
    } finally {
      await handle.unmount();
    }
  });

  it('leaves the shared failure to a fix brief of the same review and re-runs the command of the red', async () => {
    const scenario = findVisualScenario('workflow-fix-check-done');
    const checkpoint = scenario?.checkpoints[0];
    const viewport = scenario?.viewports.find((size) => size.cols === 120);
    if (scenario === undefined || checkpoint === undefined || viewport === undefined) {
      throw new Error('Missing fix-check scenario');
    }
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('Reviewer check V2 · npm test · 1\u00a0new, 0\u00a0pre-existing');
      expect(frame).toContain('fixes T904 T905');
      expect(frame.match(/Fix check V2 · npm test · /g)).toHaveLength(2);
      expect(frame).not.toContain('test-ci');
    } finally {
      await handle.unmount();
    }
  });

  it.each([
    ['workflow-review-context-insufficient', true],
    ['workflow-review-call-failed', false],
  ] as const)('renders recovery copy for %s', async (id, needsContext) => {
    const scenario = findVisualScenario(id);
    if (scenario === undefined) throw new Error(`Missing scenario ${id}`);
    const checkpoint = scenario.checkpoints[0];
    const viewport = scenario.viewports.find((size) => size.cols === 120);
    if (checkpoint === undefined || viewport === undefined) throw new Error('Missing checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('Try again');
      expect(frame.includes('/crew review')).toBe(needsContext);
      expect(frame).not.toContain('/resume');
    } finally {
      await handle.unmount();
    }
  });

  it('shows a failed task beside the retried task at a sidebar viewport', async () => {
    const scenario = findVisualScenario('workflow-implementation-retry');
    if (scenario === undefined) throw new Error('Missing retry scenario');
    const checkpoint = scenario.checkpoints[0];
    const wide = scenario.viewports.find((size) => size.cols > 120);
    if (checkpoint === undefined || wide === undefined) throw new Error('Missing wide checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: wide });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame).toContain('attempt 7');
      expect(frame.split('\n').some((row) => /Register.*failed/.test(row))).toBe(true);
    } finally {
      await handle.unmount();
    }
  });

  it('marks the plan-seat halt on the rail and keeps the sidebar to its empty note', async () => {
    const scenario = findVisualScenario('workflow-recovery-plan-seat');
    if (scenario === undefined) throw new Error('Missing plan-seat scenario');
    const checkpoint = scenario.checkpoints[0];
    const wide = scenario.viewports.find((size) => size.cols > 120);
    if (checkpoint === undefined || wide === undefined) throw new Error('Missing wide checkpoint');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: wide });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(frame.split('\n')[0]).toContain('✗ Plan');
      expect(frame).toContain('No briefs yet');
      expect(frame).not.toContain('Planning stopped');
    } finally {
      await handle.unmount();
    }
  });

  it.each([
    ['home-preparation-failed', 'Could not create the session folder', 's settings'],
    ['workflow-start-readiness-warning', 'This run edits your checkout', 'reverted/'],
    ['workflow-at-rest-follower', 'Viewing live', '⏎ to continue'],
    [
      'workflow-at-rest-follower-waiting',
      'Waiting for an answer in another terminal',
      '⏎ to continue',
    ],
    ['workflow-at-rest-follower-stale', 'Viewing last saved activity', '⏎ to continue'],
  ])(
    'shows the actual start or follow outcome in %s at each terminal size',
    async (id, shown, hidden) => {
      const scenario = findVisualScenario(id);
      const checkpoint = scenario?.checkpoints[0];
      if (!scenario || !checkpoint) throw new Error(`Missing ${id}`);
      for (const viewport of REQUIRED_VIEWPORTS) {
        const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
        try {
          const frame = stripAnsiStyles(await handle.waitForCheckpoint());
          expect(frame).toContain(shown);
          expect(frame).not.toContain(hidden);
        } finally {
          await handle.unmount();
        }
      }
    },
  );

  it.each([
    ['home-preparation-failed', 'Recent sessions'],
    ['setup-preparation-blocked', 'ctrl+d details'],
  ])('shows preparation in context in %s', async (id, marker) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    if (!scenario || !checkpoint) throw new Error(`Missing ${id}`);
    for (const viewport of REQUIRED_VIEWPORTS) {
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      try {
        expect(stripAnsiStyles(await handle.waitForCheckpoint())).toContain(marker);
      } finally {
        await handle.unmount();
      }
    }
  });

  it('plans one preset description column and shows all inline reasons or none', async () => {
    for (const [id, cols] of [
      ['setup-initial', 120],
      ['setup-signed-out-tools', 80],
    ] as const) {
      const scenario = findVisualScenario(id);
      const checkpoint = scenario?.checkpoints[0];
      const size = REQUIRED_VIEWPORTS.find((viewport) => viewport.cols === cols);
      if (!scenario || !checkpoint || !size) throw new Error(`Missing ${id}`);
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
      try {
        const rows = stripAnsiStyles(await handle.waitForCheckpoint()).split('\n');
        const presetRows = rows.filter((row) => /crew, .* review|plan, .* build/u.test(row));
        expect(presetRows).toHaveLength(3);
        if (id === 'setup-initial') {
          const columns = presetRows.map((row) => {
            const details = / {2,}(?=\S)/u.exec(row.slice(row.indexOf('│') + 5).trimEnd());
            return details ? details.index + details[0].length : -1;
          });
          expect(columns).not.toContain(-1);
          expect(new Set(columns).size).toBe(1);
        } else {
          for (const row of presetRows) {
            expect(row).toMatch(/\bUnavailable\s*[│|]\s*$/u);
          }
        }
      } finally {
        await handle.unmount();
      }
    }
  });

  it.each([
    ['home-preparation-blocked', 'choose another tool in Settings > Crew > PLAN'],
    ['home-preparation-isolation-blocked', '`workflow.isolation: worktree` to keep the worktree'],
  ])('shows both repair choices in %s', async (id, repair) => {
    const scenario = findVisualScenario(id);
    const checkpoint = scenario?.checkpoints[0];
    const size = REQUIRED_VIEWPORTS.find(({ cols }) => cols === 120);
    if (!scenario || !checkpoint || !size) throw new Error(`Missing ${id}`);
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(acrossNoticeEdges(frame)).toContain(repair);
    } finally {
      await handle.unmount();
    }
  });

  it('uses all session rows above a narrow refusal', async () => {
    const scenario = findVisualScenario('overlay-sessions-refused-applying');
    const checkpoint = scenario?.checkpoints[0];
    const size = REQUIRED_VIEWPORTS.find(({ cols }) => cols === 60);
    if (!scenario || !checkpoint || !size) throw new Error('Missing Sessions refusal');
    const handle = await mountGalleryScenario({ scenario, checkpoint, viewport: size });
    try {
      const frame = stripAnsiStyles(await handle.waitForCheckpoint());
      expect(acrossNoticeEdges(frame)).toContain('Apply is still writing to your checkout.');
      const rows = frame.split('\n');
      const notice = rows.findIndex((row) => row.includes('Apply is still writing'));
      expect(rows[notice - 1]).toContain('↓ more');
      expect(rows.filter((row) => /[◌●] /u.test(row))).toHaveLength(5);
    } finally {
      await handle.unmount();
    }
  });

  it('retains fixtures for the changed composer, preparation, usage and picker surfaces', () => {
    for (const id of [
      'home-preparing',
      'home-preparation-failed',
      'home-preparation-blocked',
      'home-preparation-isolation-blocked',
      'workflow-continuing',
      'home-draft-image',
      'home-draft-outside-image',
      'home-attachment-not-found',
      'home-attachment-not-a-file',
      'home-attachment-too-large',
      'home-attachment-unreadable',
      'home-attachment-not-text',
      'workflow-start-attached-files',
      'workflow-composer-outside-file',
      'workflow-question-outside-file',
      'home-draft-path',
      'workflow-planning-path-notice',
      'workflow-start-readiness-warning',
      'workflow-start-variant-not-applied',
    ]) {
      expect(findVisualScenario(id), id).toBeDefined();
    }
  });

  it.each([
    {
      reason: 'not-found',
      path: '/Users/me/notes/product-planning/archive/receiving-workflow/brief.md',
      prompt: 'use this brief',
    },
    {
      reason: 'not-a-file',
      path: '/Users/me/notes/product-planning/archive/',
      prompt: 'use this folder',
    },
    {
      reason: 'too-large',
      path: '/Users/me/exports/receiving-dump.log',
      prompt: 'summarize this',
    },
    {
      reason: 'unreadable',
      path: '/Users/me/notes/product-planning/archive/receiving-workflow/brief.md',
      prompt: 'use this brief',
    },
    {
      reason: 'not-text',
      path: '/Users/me/exports/archive.zip',
      prompt: 'read this archive',
    },
  ] satisfies { reason: InputFileFailureReason; path: string; prompt: string }[])(
    'renders a retained draft that matches the $reason refusal',
    async ({ reason, path, prompt }) => {
      const scenario = findVisualScenario(`home-attachment-${reason}`);
      const checkpoint = scenario?.checkpoints[0];
      if (scenario === undefined || checkpoint === undefined) {
        throw new Error(`Missing attachment fixture: ${reason}`);
      }
      const feedback = formatAttachmentFailure({ action: 'send', reason, path });
      for (const viewport of REQUIRED_VIEWPORTS) {
        const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
        try {
          const frame = await handle.waitForCheckpoint();
          expect(composerLiveStore.get().text).toBe(`@${path} ${prompt}`);
          expect(feedbackStore.get()).toEqual({ message: feedback, severity: 'warning' });
          const plain = stripTerminalControls(frame).replace(/\s+/g, ' ');
          expect(plain).toContain(feedback.slice(0, feedback.indexOf('. ')));
          if (viewport.cols === 120) expect(plain).toContain(feedback);
        } finally {
          await handle.unmount();
        }
      }
    },
  );

  it('covers the exact router screen and overlay unions with unique versioned scenarios', () => {
    const screens = VISUAL_CATALOG.flatMap((scenario) =>
      scenario.surface.kind === 'screen' ? [scenario.surface.screen] : [],
    );
    const overlays = VISUAL_CATALOG.flatMap((scenario) =>
      scenario.surface.kind === 'overlay' ? [scenario.surface.overlay] : [],
    );
    const scenarioIds = VISUAL_CATALOG.map((scenario) => scenario.id);
    const duplicateIds = scenarioIds.filter((id, index) => scenarioIds.indexOf(id) !== index);

    expect(sorted(new Set(screens))).toEqual(sorted(ALL_SCREENS));
    expect(sorted(new Set(overlays))).toEqual(sorted(ACTIVE_OVERLAYS));
    expect(duplicateIds).toEqual([]);
    expect(VISUAL_CATALOG_VERSION).toBe(1);
    expect(
      VISUAL_CATALOG.every(
        (scenario) =>
          scenario.fixtureVersion === VISUAL_FIXTURE_VERSION &&
          scenario.title.length > 0 &&
          scenario.checkpoints.length > 0,
      ),
    ).toBe(true);
  });

  it('contains the required viewport matrix, workflow checkpoints, and named crops', () => {
    const checkpointIds = new Set<string>(
      VISUAL_CATALOG.flatMap((scenario) => scenario.checkpoints.map((checkpoint) => checkpoint.id)),
    );
    const checkpointKinds = new Set(
      VISUAL_CATALOG.flatMap((scenario) =>
        scenario.checkpoints.map((checkpoint) => checkpoint.kind),
      ),
    );

    expect(REQUIRED_VIEWPORTS.map(formatViewport)).toEqual(['120x40', '80x24', '60x18']);
    expect(REQUIRED_WORKFLOW_CHECKPOINT_IDS.every((id) => checkpointIds.has(id))).toBe(true);
    expect(REQUIRED_WORKFLOW_CHECKPOINT_KINDS.every((kind) => checkpointKinds.has(kind))).toBe(
      true,
    );
    expect(VISUAL_CATALOG.every((scenario) => scenario.elements.length > 0)).toBe(true);
  });

  it('keeps every scenario on the required viewport matrix except where the catalog says so', () => {
    for (const scenario of VISUAL_CATALOG) {
      expect(scenario.viewports.map(formatViewport)).toEqual(
        SCENARIO_VIEWPORT_EXCEPTIONS.get(scenario.id) ?? REQUIRED_VIEWPORTS.map(formatViewport),
      );
    }
  });

  it.each([
    [
      'workflow-approval-confirm-draft-deleted',
      'approval-confirm-draft-deleted',
      'tab/⏎ back to the actions',
    ],
    [
      'workflow-approval-confirm-words-stay',
      'approval-confirm-words-stay',
      'tab back to the actions',
    ],
  ])('registers %s with its checkpoint at every required viewport', (id, checkpoint, marker) => {
    const scenario = findVisualScenario(id);
    expect(scenario?.checkpoints[0]).toMatchObject({ id: checkpoint, kind: 'review', marker });
    expect(scenario?.viewports).toEqual(REQUIRED_VIEWPORTS);
    expect(workflowFixtureRegistry.has(scenarioId(id))).toBe(true);
    expect(workflowCheckpointPredicates.has(checkpointId(checkpoint))).toBe(true);
  });

  it('pairs every scenario with a fixture and leaves no fixture unreferenced', () => {
    const registered = [
      ...workflowFixtureRegistry.keys(),
      ...screenFixtureRegistry.keys(),
      ...overlayFixtureRegistry.keys(),
      ...editorHandoverScenarios.keys(),
    ];

    expect(new Set(registered).size).toBe(registered.length);
    expect(sorted(registered)).toEqual(sorted(VISUAL_CATALOG.map((scenario) => scenario.id)));
  });

  it('keeps distinct fixture factories outside the copy completion alias', () => {
    const screenFactories = [...screenFixtureRegistry]
      .filter(([id]) => id !== 'workflow-command-argument')
      .map(([, factory]) => factory);
    const factories = [...screenFactories, ...overlayFixtureRegistry.values()];

    expect(new Set(factories).size).toBe(factories.length);
  });

  it('lists the catalog without changing stores or starting network work', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const routeBefore = routerStore.get();
    const configBefore = configStore.get();

    const scenarios = listVisualScenarios();
    expect(scenarios).toEqual(VISUAL_CATALOG);
    expect(routerStore.get()).toBe(routeBefore);
    expect(configStore.get()).toBe(configBefore);
    expect(fetch).not.toHaveBeenCalled();
  });
});
