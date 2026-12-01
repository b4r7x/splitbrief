import { getChromeContentWidth } from '../../src/features/workflow/layout/chrome-rows.js';
import {
  approvalTitle,
  formatApprovalActionDescription,
  getApprovalConfirmLabel,
  IRREVERSIBLE_NOTE,
  isIrreversibleActionClass,
} from '../../src/features/workflow/prompt-rows/approval.js';
import { promptBodyRows } from '../../src/features/workflow/prompt-rows/body.js';
import { getApprovalPromptRows } from '../../src/features/workflow/prompt-rows/confirm-panel.js';
import { approvalPromptStore } from '../../src/stores/prompts/approval.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../src/lib/terminal/typeahead-grace.js';
import { getRecoveryPromptRows } from '../../src/features/workflow/prompt-rows/recovery.js';
import { recoveryMenuRows } from '../../src/features/workflow/recovery/menu-label.js';
import { recoveryPromptSummaryRows } from '../../src/features/workflow/recovery/prompt-text.js';
import { stripTerminalControls } from '../../src/utils/display-text/sanitize.js';
import { getTerminalCellWidth } from '../../src/utils/display-text/width.js';
import { completionStore } from '../../src/stores/ui/completion.js';
import { controlsStore } from '../../src/stores/ui/controls.js';
import { overlayStore } from '../../src/stores/ui/overlay.js';
import { runViewStore } from '../../src/stores/workflow/run-view.js';
import { findVisualScenario } from './catalog.js';
import type { CheckpointDefinition, ScenarioDefinition } from './contracts/catalog.js';
import type { Viewport } from './contracts/geometry.js';
import { mountGalleryScenario } from './gallery/mount.js';
import { fixtureHalt, fixturePanelInBody } from './fixtures/workflow/projections.js';
import { workflowFixtureProjectionFor } from './fixtures/workflow/registry.js';
import { flushEffects } from '#testing/helpers/ink.js';
import { feedbackRowsOver } from '#testing/helpers/rule-rows.js';

/**
 * The rule: a panel or a notice never hides words without saying so. A row is whole: it wraps and
 * never ends on `…`. The border gives way before an action hides. A fact or an action that the
 * panel has no row for is marked on screen (`… N more lines`, `… pgdn` on a row with little room,
 * `↓ more`), and the screen names the key that shows it. On a one-row panel whose row has no free
 * cell and shows the selected action whole, a bare page key and a bare `↑↓` at the row's end count
 * as these marks, because there the whole consequence of the selected action wins over their words.
 */

const FRAMED_HORIZONTAL_CHROME = 4;
const FOLD_MARK = /… (?:\d+ more lines?|saved folder|pgup\/pgdn|pgup|pgdn)/u;
const SCROLL_MARK = /[↑↓] more/u;
const LIST_MARK_ROW = /^[↑↓] more(?: · [↑↓] more)?$/u;
const PANEL_LEGEND = /↑↓ select|⏎ |tab back to the actions|typing goes to the composer|pgup\/pgdn/u;
const PAGER_KEY = /pgup\/pgdn|pgdn|pgup/u;
const BARE_MARKS_ROW = new RegExp(`^(?:${PAGER_KEY.source}) +▌.*\\S ↑↓$`, 'u');
const NOTICE_KEY = /(?:ctrl|alt)\+[a-z] (?:details|show|expand)/iu;

function isDivider(line: string): boolean {
  const text = line.trimEnd();
  return text.length > 1 && text[0] === '─' && text.at(-1) === '─';
}

const solid = (text: string): string => text.replace(/\s+/gu, '');

function panelInner(line: string): string {
  return line
    .replace(/^\s*│ ?/u, '')
    .replace(/ ?│\s*$/u, '')
    .trim();
}

/**
 * Two cuts the product keeps on purpose: the provider quote on one row (the full words stay in the
 * transcript Error row), and the `Planner said:` row that ends on `…` on a short panel
 * (docs/APPROVAL-AND-RECOVERY.md, "A brief that cannot be done"). Removing this pattern extends
 * the rule to them.
 */
const KEPT_CUT = /^(?:.+? reported: |Planner said: )/u;
const FOLD_TAIL = new RegExp(`\\s*${FOLD_MARK.source}.*$`, 'u');

/** The row without its `…`, or undefined when the row is whole. */
function cutStem(row: string): string | undefined {
  const text = row.replace(FOLD_TAIL, '');
  return text.endsWith('…') ? solid(text.slice(0, -1)) : undefined;
}

const keptRow = (stem: string, keptFacts: readonly string[]): boolean =>
  keptFacts.some((fact) => solid(fact).includes(stem));

/** A kept fact is on screen when its rows run from its first word to a row that ends on `…`. */
function shownToItsCut(fact: string, rows: readonly string[]): boolean {
  if (!KEPT_CUT.test(fact)) return false;
  const whole = solid(fact);
  const start = rows.findIndex(
    (row) => KEPT_CUT.test(row) && whole.startsWith(cutStem(row) ?? solid(row)),
  );
  if (start < 0) return false;
  let text = '';
  for (const row of rows.slice(start)) {
    const stem = cutStem(row);
    text += stem ?? solid(row);
    if (!whole.startsWith(text)) return false;
    if (stem !== undefined) return true;
  }
  return false;
}

const BORDER_ROW = /^\s*[┌└]/u;

/** The rows of the recovery panel: the bottom of the body, as tall as the panel asks. */
function panelRows(lines: readonly string[], cols: number) {
  const issue = runViewStore.get().halt?.issue;
  const header = lines.findIndex(isDivider);
  const footer = bodyEnd(lines, { inBody: true, ownsLegend: true });
  if (issue === undefined || header < 0 || footer <= header) return { rows: [], framed: false };
  const height = Math.min(getRecoveryPromptRows(issue, cols), footer - header - 1);
  const panel = lines.slice(footer - height, footer);
  return {
    rows: panel.filter((line) => !BORDER_ROW.test(line)).map(panelInner),
    framed: panel.some((line) => BORDER_ROW.test(line)),
  };
}

/** The facts the halt holds, before any fit: each wrapped fact joined back to one string. */
function expectedFacts(cols: number): string[] {
  const issue = runViewStore.get().halt?.issue;
  if (issue === undefined) return [];
  const width = Math.max(1, getChromeContentWidth(cols) - FRAMED_HORIZONTAL_CHROME);
  const facts: string[] = [];
  let headline = '';
  for (const row of promptBodyRows(recoveryPromptSummaryRows(issue, width), width)) {
    if (row.kind === 'headline') headline += ` ${row.row.text}`;
    else if (row.kind === 'message-line') headline += ` ${row.text}`;
    else if (row.kind === 'facts-line' && row.continuation === true) {
      facts[facts.length - 1] = `${facts.at(-1) ?? ''} ${row.text}`;
    } else if (row.kind === 'facts-line') facts.push(row.text);
    else if (row.kind === 'facts-grid-pair') facts.push(row.left, row.right);
  }
  return [headline, ...facts].map((fact) => fact.trim()).filter((fact) => fact !== '');
}

/**
 * The one row of a panel that reads `<page key> ▌<action> ↑↓`, has no free cell and shows its
 * selected action whole. The blanks before the bar but one are free cells.
 */
function bareMarksRow(
  rows: readonly string[],
  room: number,
  actions: readonly { words: string; pattern: RegExp }[],
): string | undefined {
  const row = rows.find((line) => BARE_MARKS_ROW.test(line));
  if (row === undefined) return undefined;
  const selected = actions.find(({ pattern }) => pattern.test(row));
  return rows.length === 1 &&
    getTerminalCellWidth(row.replace(/ +▌/u, ' ▌')) === room &&
    selected !== undefined &&
    solid(row).includes(selected.words)
    ? row
    : undefined;
}

/** The composer's top border: the composer box spans the room of every row in the body. */
function composerTop(lines: readonly string[], footer: number): number {
  return lines.findLastIndex((line, y) => y > footer && [...line][1] === '╭');
}

/**
 * The first row under the body: the rule under the transcript, which draws only over a transcript
 * row. Without it, a panel in the body stands on the feedback row, which a halt's panel owns for its
 * legend. A menu under the transcript leaves it at most one row, read here with the footer's.
 */
function bodyEnd(lines: readonly string[], panel: { inBody: boolean; ownsLegend: boolean }) {
  const header = lines.findIndex(isDivider);
  const rule = lines.findLastIndex(isDivider);
  if (header < 0 || rule > header) return rule;
  if (!panel.inBody) return header + 1;
  const composer = composerTop(lines, header);
  return composer - feedbackRowsOver(lines, composer, panel.ownsLegend);
}

export function panelProblems(lines: readonly string[], cols: number): string[] {
  const issue = runViewStore.get().halt?.issue;
  if (issue === undefined) return ['no halt on screen'];
  const { rows, framed } = panelRows(lines, cols);
  const view = runViewStore.get();
  const actions = recoveryMenuRows(issue, view.briefs, view.reviewNone).map(
    ({ key, name, description }) => ({
      label: `${key} ${name}`,
      words: solid(`${key}${name}${description ?? ''}`),
      pattern: new RegExp(
        `(?:^|[\\s▌])${key}\\s{2,}${name.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`,
        'u',
      ),
    }),
  );
  const firstAction = rows.findIndex((row) => actions.some(({ pattern }) => pattern.test(row)));
  if (firstAction < 0) return [`no action of the panel is on screen:\n${rows.join('\n')}`];
  const listStart = LIST_MARK_ROW.test(rows[firstAction - 1] ?? '') ? firstAction - 1 : firstAction;
  const legendRow = rows.at(-1) ?? '';
  const legend = PANEL_LEGEND.test(legendRow) ? legendRow : '';
  const summary = rows.slice(0, listStart);
  const list = rows.slice(listStart, legend === '' ? undefined : -1);
  const problems: string[] = [];

  const facts = expectedFacts(cols);
  const keptFacts = facts.filter((fact) => KEPT_CUT.test(fact));
  for (const row of rows) {
    const stem = cutStem(row);
    if (stem !== undefined && !keptRow(stem, keptFacts)) problems.push(`row ends on …: "${row}"`);
  }
  const shown = solid(rows.join(''));
  const hiddenFacts = facts.filter(
    (fact) => !shown.includes(solid(fact)) && !shownToItsCut(fact, rows),
  );
  const composer = lines[composerTop(lines, lines.findLastIndex(isDivider))] ?? '';
  const bareMarks = bareMarksRow(rows, getTerminalCellWidth(composer.trim()), actions);
  const summaryMark =
    bareMarks ??
    [...summary, rows[firstAction] ?? ''].find(
      (row) => FOLD_MARK.test(row) || SCROLL_MARK.test(row),
    );
  if (hiddenFacts.length > 0 && summaryMark === undefined) {
    problems.push(
      `facts hidden with no mark: ${hiddenFacts.map((fact) => `"${fact}"`).join(', ')}`,
    );
  }
  if (summaryMark !== undefined && !PAGER_KEY.test(summaryMark) && !PAGER_KEY.test(legend)) {
    problems.push(`mark "${summaryMark}" names no key (legend: "${legend}")`);
  }
  const hiddenActions = actions.filter(({ pattern }) => !rows.some((row) => pattern.test(row)));
  const hidden = hiddenActions.map(({ label }) => `"${label}"`).join(', ');
  if (
    hiddenActions.length > 0 &&
    bareMarks === undefined &&
    !list.some((row) => SCROLL_MARK.test(row))
  ) {
    problems.push(`actions hidden with no ↓ more: ${hidden}`);
  }
  if (hiddenActions.length > 0 && framed) {
    problems.push(`actions hidden while the border takes two rows: ${hidden}`);
  }
  return problems;
}

/** The notice sits between the body and the composer, the composer's keys under it. */
function noticeProblems(lines: readonly string[], footer: number, allowedMenuCut?: RegExp) {
  const composer = composerTop(lines, footer);
  if (footer < 0 || composer < 0) return [];
  const first = isDivider(lines[footer] ?? '') ? footer + 1 : footer;
  const cut = lines
    .slice(first, composer)
    .map((line) => line.replace(/^[\s▌│╭╰]+|[\s▐│╮╯]+$/gu, ''))
    .filter((row) => row.endsWith('…') && !allowedMenuCut?.test(row));
  if (cut.length === 0 || lines.slice(first).some((line) => NOTICE_KEY.test(line))) return [];
  return cut.map((row) => `row under the transcript ends on … and no key shows the rest: "${row}"`);
}

function menuProblems(
  lines: readonly string[],
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
): string[] {
  const rows = lines.map(panelInner);
  const text = rows.join(' ').replace(/\s+/gu, ' ');
  if (scenario.id === 'workflow-stop-sheet-short' && viewport.rows === 9) {
    return /Stop now.*↓ more/u.test(text)
      ? []
      : ['Stop options shows no key for the actions below Stop now'];
  }
  switch (checkpoint.id) {
    case 'ready-override-confirm':
      return text.includes('src/form.ts re-validates on every keystroke')
        ? []
        : ['Apply confirmation cuts the finding about re-validation'];
    case 'review-fix-narrow-rail-stop':
      return text.includes('Pause after this brief') && !text.includes('Pause after t…')
        ? []
        : ['Stop options cuts the pause action label'];
    default:
      return [];
  }
}

const KEYS = {
  '↓': '\u001b[B',
  '↑': '\u001b[A',
  pgdn: '\u001b[6~',
  pgup: '\u001b[5~',
  tab: '\t',
} as const;
type NamedKey = keyof typeof KEYS;
type KeyHint = NamedKey | 'pgup/pgdn';

const MARK_TAIL = new RegExp(`(?:${FOLD_MARK.source}|${SCROLL_MARK.source}).*$`, 'u');

/** The navigation keys the legend row and the marks name. */
function namedKeys(rows: readonly string[]): { keys: KeyHint[]; legend: string } {
  const legendRow = rows.at(-1) ?? '';
  const legend = PANEL_LEGEND.test(legendRow) ? legendRow : '';
  const marks = rows.flatMap((row) => [
    row.match(MARK_TAIL)?.[0] ?? '',
    row.match(/^pgdn\b/u)?.[0] ?? '',
  ]);
  const said = [legend, ...marks].join(' · ');
  const keys: KeyHint[] = [];
  if (/↑↓ select/u.test(legend)) keys.push('↓', '↑');
  if (/pgup\/pgdn/u.test(said)) keys.push('pgup/pgdn');
  else {
    if (/\bpgdn\b/u.test(said)) keys.push('pgdn');
    if (/\bpgup\b/u.test(said)) keys.push('pgup');
  }
  if (/\btab\b/u.test(said)) keys.push('tab');
  return { keys, legend };
}

function onScreen(result: boolean): boolean {
  return (
    (result || controlsStore.get().inputMode === 'question') &&
    overlayStore.get().active === 'none' &&
    !completionStore.get().open
  );
}

async function withPanel(
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
  check: (panel: {
    rows: () => string[];
    press: (key: NamedKey) => Promise<string[]>;
  }) => Promise<string[]>,
): Promise<readonly string[]> {
  const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
  try {
    await handle.waitForCheckpoint();
    const result = scenario.id.startsWith('workflow-ready-');
    if (!onScreen(result)) return [];
    const rows = () => {
      const lines = stripTerminalControls(handle.lastFrame() ?? '', {
        preserveLineBreaks: true,
      }).split('\n');
      if (!result) return panelRows(lines, viewport.cols).rows;
      const start = lines.findIndex((line) => /Close run {2,}|Show diff {2,}/u.test(line));
      const end = lines.findIndex((line, index) => index > start && /^\s*╭/u.test(line));
      return start < 0
        ? []
        : lines
            .slice(start, end)
            .filter((line) => !BORDER_ROW.test(line))
            .map(panelInner);
    };
    const press = async (key: NamedKey) => {
      handle.stdin.write(KEYS[key]);
      await flushEffects();
      return rows();
    };
    const problems = await check({ rows, press });
    return problems.map((problem) => `${viewport.cols}x${viewport.rows} ${problem}`);
  } finally {
    await handle.unmount();
  }
}

/**
 * Class A: each navigation key that the legend or a mark names changes the panel when pressed. Both
 * focus states are read: the one the checkpoint opens on, then the other one after Tab.
 */
export function checkLegendKeys(
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
): Promise<readonly string[]> {
  return withPanel(scenario, checkpoint, viewport, async ({ rows, press }) => {
    const problems: string[] = [];
    if (rows().length === 0) return ['no menu rows on screen'];
    const checkSummaryMark = (lines: string[], legend: string) => {
      const bareMark = lines.find((row) => /^…(?:$|\s*[▌|]?\s*[a-z] {2,})/u.test(row));
      if (bareMark !== undefined && !PAGER_KEY.test(legend)) {
        problems.push(`summary mark "${bareMark}" names no paging key`);
      }
    };
    if (scenario.id === 'workflow-recovery-short' && viewport.rows <= 9) {
      const count = runViewStore.get().halt?.issue.availableActions.length ?? 0;
      for (let step = 0; step < count; step++) {
        checkSummaryMark(rows(), '');
        await press('↓');
      }
    }
    for (let pass = 0; pass < 2; pass++) {
      let before = rows();
      const { keys, legend } = namedKeys(before);
      checkSummaryMark(before, legend);
      for (const key of keys) {
        const unchanged = (after: string[]) => after.join('\n') === before.join('\n');
        let after = await press(key === 'pgup/pgdn' ? 'pgdn' : key);
        if (key === 'pgup/pgdn' && unchanged(after)) after = await press('pgup');
        if (unchanged(after)) {
          problems.push(`"${legend}" names ${key}, but ${key} left the panel unchanged`);
        }
        before = after;
      }
      if (!keys.includes('tab')) await press('tab');
    }
    return problems;
  });
}

const STRIP_MARKS = /\s*(?:[↑↓]+ more(?: tab)?|recommended)\s*/gu;

/**
 * Class B: walks ↓ through every action with the panel focused, and each selected action shows its
 * key, its whole name and its whole consequence.
 */
export function checkSelectedActions(
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
): Promise<readonly string[]> {
  return withPanel(scenario, checkpoint, viewport, async ({ rows, press }) => {
    const issue = runViewStore.get().halt?.issue;
    if (issue === undefined) return ['no halt on screen'];
    const view = runViewStore.get();
    const actions = recoveryMenuRows(issue, view.briefs, view.reviewNone).map((action) => ({
      // The name and the consequence sit in two columns, so each is read in its own order.
      parts: [`${action.key} ${action.name}`, action.description ?? ''].map((part) =>
        part.split(/\s+/u).filter(Boolean),
      ),
      label: `${action.key} ${action.name}`,
      pattern: new RegExp(
        `(?:^|[\\s▌])${action.key}\\s{2,}${action.name.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`,
        'u',
      ),
    }));
    let shown = rows();
    if (!shown.some((row) => row.includes('▌'))) shown = await press('tab');
    if (!shown.some((row) => row.includes('▌'))) return ['tab gave the panel no selected row'];
    const problems: string[] = [];
    for (let step = 0; step < actions.length; step++) {
      const at = shown.findIndex(
        (row) => row.includes('▌') && actions.some(({ pattern }) => pattern.test(row)),
      );
      const action = actions.find(({ pattern }) => pattern.test(shown[at] ?? ''));
      if (action === undefined) {
        problems.push(`after ${step} ↓ the selected action is not on screen:\n${shown.join('\n')}`);
      } else {
        const first = shown[at] ?? '';
        const block = [first.slice(first.search(action.pattern))];
        for (const row of shown.slice(at + 1)) {
          if (
            LIST_MARK_ROW.test(row) ||
            (row === shown.at(-1) && PANEL_LEGEND.test(row)) ||
            actions.some(({ pattern }) => pattern.test(row))
          )
            break;
          block.push(row);
        }
        const tokens = block
          .map((row) => row.replace(FOLD_TAIL, '').replace(STRIP_MARKS, ' '))
          .join(' ')
          .split(/[\s▌]+/u)
          .filter(Boolean);
        const missing = action.parts.flatMap((words) => {
          let next = 0;
          return words.filter((word) => {
            const found = tokens.indexOf(word, next);
            if (found < 0) return true;
            next = found + 1;
            return false;
          });
        });
        if (missing.length > 0) {
          problems.push(
            `selected "${action.label}" loses "${missing.join(' ')}": ${block.map((row) => `"${row}"`).join(' / ')}`,
          );
        }
      }
      shown = await press('↓');
    }
    return problems;
  });
}

const APPROVAL_BORDER_ROW = /^\s*[┏┗┌└]/u;
const APPROVAL_MARK = /… (?:\d+ more lines?|pg(?:up|dn)\b)/u;

/** The rows of the confirm panel: the bottom of the body, as tall as the panel asks. */
function approvalRows(lines: readonly string[], cols: number): string[] {
  const state = approvalPromptStore.get();
  const header = lines.findIndex(isDivider);
  const footer = bodyEnd(lines, { inBody: true, ownsLegend: false });
  if (state.status !== 'pending' || header < 0 || footer <= header) return [];
  const height = Math.min(getApprovalPromptRows(state, cols), footer - header - 1);
  return lines
    .slice(footer - height, footer)
    .filter((line) => !APPROVAL_BORDER_ROW.test(line))
    .map((line) =>
      line
        .replace(/^\s*[┃│] ?/u, '')
        .replace(/ ?[┃│]\s*$/u, '')
        .trim(),
    );
}

/**
 * The warning is on screen whole, or on a title row with no room for it, cut with `…` after its
 * whole first word.
 */
function showsWarning(rows: readonly string[], warning: string): boolean {
  const word = warning.split(' ')[0] ?? warning;
  return (
    solid(rows.join('')).includes(solid(warning)) ||
    rows.some((row) => {
      const cut = row.indexOf('…');
      return cut >= word.length && warning.startsWith(row.slice(0, cut));
    })
  );
}

/**
 * The confirm panel keeps its warning on screen, and a fact it has no room for is counted by a
 * mark that names the page key, in every focus and step.
 */
function approvalProblems(rows: readonly string[]): string[] {
  const state = approvalPromptStore.get();
  if (state.status !== 'pending' || state.request.tier !== 'confirm') return [];
  const { actionClass, actionDescription } = state.request;
  const shown = solid(rows.join(''));
  const problems: string[] = [];
  const warning = approvalTitle(actionClass);
  if (!showsWarning(rows, warning)) problems.push(`the warning "${warning}" is not on screen`);
  const facts = [
    getApprovalConfirmLabel(actionClass),
    ...formatApprovalActionDescription(actionDescription).split('\n'),
    ...(isIrreversibleActionClass(actionClass) ? [IRREVERSIBLE_NOTE] : []),
  ].filter((fact) => fact.trim() !== '' && !shown.includes(solid(fact)));
  if (facts.length === 0) return problems;
  const mark = rows.find((row) => APPROVAL_MARK.test(row));
  if (mark === undefined) {
    problems.push(`facts hidden with no mark: ${facts.map((fact) => `"${fact}"`).join(', ')}`);
  } else if (!PAGER_KEY.test(mark)) {
    problems.push(`mark "${mark}" names no key`);
  }
  return problems;
}

/**
 * The page keys that the confirm panel's mark names change the panel, and the warning stays on
 * screen after each of them.
 */
export async function checkApprovalKeys(
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
): Promise<readonly string[]> {
  const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
  try {
    await handle.waitForCheckpoint();
    const rows = () =>
      approvalRows(
        stripTerminalControls(handle.lastFrame() ?? '', { preserveLineBreaks: true }).split('\n'),
        viewport.cols,
      );
    const state = approvalPromptStore.get();
    if (state.status !== 'pending' || overlayStore.get().active !== 'none') return [];
    const warning = approvalTitle(state.request.actionClass);
    const problems: string[] = [];
    let before = rows();
    const mark = before.find((row) => APPROVAL_MARK.test(row)) ?? '';
    const keys: NamedKey[] = /pgup\/pgdn/u.test(mark)
      ? ['pgdn', 'pgup']
      : (['pgdn', 'pgup'] as const).filter((key) => new RegExp(`\\b${key}\\b`, 'u').test(mark));
    // The panel drops the keys of its first moments, so the keys come after them.
    const fixedNow = Date.now;
    Date.now = () => fixedNow() + PROMPT_TYPEAHEAD_GRACE_MS;
    try {
      for (const key of keys) {
        handle.stdin.write(KEYS[key]);
        await flushEffects();
        const after = rows();
        if (after.join('\n') === before.join('\n')) {
          problems.push(`the mark "${mark}" names ${key}, but ${key} left the panel unchanged`);
        }
        if (!showsWarning(after, warning)) {
          problems.push(`after ${key} the warning is not on screen:\n${after.join('\n')}`);
        }
        before = after;
      }
    } finally {
      Date.now = fixedNow;
    }
    return problems.map((problem) => `${viewport.cols}x${viewport.rows} ${problem}`);
  } finally {
    await handle.unmount();
  }
}

/**
 * Mounts one frame and reads the rule off its text and the stores it rendered from. A panel under
 * an overlay or the completion menu is not on screen, so only its notice rows are read.
 */
export async function checkFrame(
  scenario: ScenarioDefinition,
  checkpoint: CheckpointDefinition,
  viewport: Viewport,
  panel: 'recovery' | 'confirm' | 'none',
): Promise<readonly string[]> {
  const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
  try {
    const frame = stripTerminalControls(await handle.waitForCheckpoint(), {
      preserveLineBreaks: true,
    });
    const lines = frame.split('\n');
    const projection = workflowFixtureProjectionFor(scenario.id, checkpoint.id);
    const footer = bodyEnd(lines, {
      inBody: projection !== undefined && fixturePanelInBody(projection, viewport.cols),
      ownsLegend: projection !== undefined && fixtureHalt(projection) !== undefined,
    });
    const stopFloor =
      scenario.id === 'workflow-stop-sheet-short' && viewport.cols === 40 && viewport.rows === 10;
    const problems = [
      ...noticeProblems(lines, footer, stopFloor ? /^Stop now\b/u : undefined),
      ...menuProblems(lines, scenario, checkpoint, viewport),
    ];
    if (stopFloor && !/Stop now.*….*\n.*↓ more/u.test(frame)) {
      problems.push('the clipped Stop now action loses its ellipsis or the scroll mark');
    }
    const onScreen = overlayStore.get().active === 'none' && !completionStore.get().open;
    // At the sizes it declares, the no-room scenario has no room for Confirm beside the whole
    // warning word and its facts, so it shows no option row. The required sizes give it its rows.
    const confirmFloor =
      scenario.id === 'workflow-approval-confirm-no-room' &&
      findVisualScenario(scenario.id)?.viewports.some(
        ({ cols, rows }) => cols === viewport.cols && rows === viewport.rows,
      ) === true;
    if (panel === 'recovery' && controlsStore.get().inputMode !== 'question') {
      problems.push(`the panel's halt shows input mode ${controlsStore.get().inputMode}`);
    } else if (panel === 'recovery' && onScreen) {
      problems.push(...panelProblems(lines, viewport.cols));
    } else if (panel === 'confirm' && onScreen && confirmFloor) {
      const painted = lines
        .slice(lines.findIndex(isDivider) + 1, footer)
        .filter((line) => line.trim() !== '');
      if (painted.length > 0)
        problems.push(`the panel with no room paints: ${painted.join(' / ')}`);
    } else if (panel === 'confirm' && onScreen) {
      problems.push(...approvalProblems(approvalRows(lines, viewport.cols)));
    }
    return problems.map((problem) => `${viewport.cols}x${viewport.rows} ${problem}`);
  } finally {
    await handle.unmount();
  }
}
