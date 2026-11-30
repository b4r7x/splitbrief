import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import {
  flushEffects,
  renderFeature,
  tick,
  type RenderFeatureResult,
} from '#testing/helpers/ink.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { planListRows } from '../../../../components/list-row/plan.js';
import type { TieredApprovalRequest } from '../../../../core/approval/types.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { formatCustomRunnerDisclosure } from '../../../../engine/runners/custom/disclosure.js';
import { glyph } from '../../../../lib/glyphs.js';
import { _resetMouseZones } from '../../../../lib/terminal/mouse-zones.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { getTerminalCellWidth } from '../../../../utils/display-text/width.js';
import { getChromeContentWidth } from '../../layout/chrome-rows.js';
import {
  approvalTitle,
  getConfirmOptions,
  getConfirmPrimaryKey,
} from '../../prompt-rows/approval.js';
import {
  confirmPanelMinRows,
  fitConfirmPanel,
  getConfirmPanelRows,
  ownConfirmFrame,
  ROW_PAGE_CELLS,
} from '../../prompt-rows/confirm-panel.js';
import { PAGE_PAIR } from '../../../../core/keybindings/scroll.js';
import { ELLIPSIS } from '../../../../utils/display-text/truncate.js';
import { FACT_INDENT } from '../../recovery/prompt-text.js';
import { wrappedRows } from '../../prompt-rows/measure.js';
import { ApprovalPrompt } from './prompt.js';

const PAGE_UP = '\x1b[5~';
const PAGE_DOWN = '\x1b[6~';
const COLS = [...Array.from({ length: 51 }, (_, index) => 10 + index), 80, 100, 120];
const ROWS = [...Array.from({ length: 13 }, (_, index) => index), 24, 40];
const TERMINAL = { cols: 120, rows: 40 };
const REASON = 'ok';

const TRUST = `${formatCustomRunnerDisclosure({
  executable: '"tools/review-bot"',
  argv: ['"--diff"'],
  contract: 'direct',
  cwd: 'Project directory',
  stage: 'None',
  environment: ['"REVIEW_BOT_TOKEN"'],
  environmentAccess: 'Declared environment references only',
  filesystem: 'Not an OS sandbox; the process can access files available to the current user',
  network: 'Network access is not restricted',
  result: 'Reviewed workspace diff; it writes directly into the project directory',
})}\n\nExact confirmation stores an owner-only reusable receipt.`;

const REQUESTS: TieredApprovalRequest[] = (
  [
    { actionClass: 'destructive', actionDescription: 'delete src/legacy/old-module.ts' },
    { actionClass: 'package_change', actionDescription: 'write package.json' },
    { actionClass: 'sensitive_change', actionDescription: 'write .github/workflows/release.yml' },
    {
      actionClass: 'write_out_of_scope',
      actionDescription: 'write src/features/workflow/prompt-rows/confirm-panel.ts',
    },
    { actionClass: 'runner_trust', actionDescription: TRUST },
  ] as const
).map((request) => ({ tier: 'confirm', phase: 'implementing', ...request }));

const CASES = REQUESTS.flatMap((request) =>
  (['choose', 'reason'] as const)
    .filter(
      (step) =>
        step === 'choose' ||
        getConfirmOptions(request.actionClass).some((option) => option.key === 'r'),
    )
    .map((step) => ({ request, step, name: `${request.actionClass} in the ${step} step` })),
);

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
/** The panel's left padding and border, in the box glyphs and in their plain forms. */
const LEAD = /^[\s┃│|]*/u;
const CONFIRM_ROW = /(?<!\p{L})Confirm(?! with)(?!\p{L})/u;
const DENY_ROW = /x {2}Deny/u;
const REASON_ROW = new RegExp(
  `${escapeRegExp(glyph('prompt'))} .*${escapeRegExp(glyph('liveBar'))}`,
  'u',
);

/** Each of these keys confirms when its row and the warning are in view. */
const CONFIRM_KEYS = { choose: ['\r', 'y'], reason: ['\r'] } as const;

interface Sweep {
  ui: RenderFeatureResult;
  request: TieredApprovalRequest;
  step: 'choose' | 'reason';
  cols: number;
  problems: string[];
  mounts: number;
}

/** The fit the component builds at this size. */
function fitAt(request: TieredApprovalRequest, cols: number, rows: number) {
  const frame = ownConfirmFrame(getChromeContentWidth(cols));
  return fitConfirmPanel({
    actionClass: request.actionClass,
    actionDescription: request.actionDescription,
    frame,
    boxRows: Math.min(getConfirmPanelRows(request, frame), rows),
  });
}

/** The pager the component builds at this size: how many pgup and pgdn presses reach each end. */
function pageKeyCounts(request: TieredApprovalRequest, cols: number, rows: number) {
  const { scroll } = fitAt(request, cols, rows);
  if (scroll === undefined) return { up: 0, down: 0 };
  const last = Math.max(0, scroll.lines.length - scroll.height);
  return {
    up: Math.ceil(scroll.start / scroll.height),
    down: Math.ceil(last / scroll.height),
  };
}

/**
 * The region holds the title, the Confirm row, the Deny row and the facts: the title with its
 * warning word whole, beside both page keys when the region cuts a fact, the Confirm row with its
 * whole name, every option row, and a row for a fact or a page of `ROW_PAGE_CELLS` cells beside
 * the Confirm row.
 */
function holdsDeny(request: TieredApprovalRequest, cols: number, rows: number, word: string) {
  const frame = ownConfirmFrame(getChromeContentWidth(cols));
  const { width } = frame;
  const options = getConfirmOptions(request.actionClass);
  const lines = planListRows(options, { width });
  const markBeside =
    width - getTerminalCellWidth(`${FACT_INDENT}${PAGE_PAIR}`) >=
    getTerminalCellWidth(word + ELLIPSIS);
  const confirmCells = Math.max(
    ...lines.filter((line) => line.row === 0).map((line) => line.cells),
  );
  const pageBeside = width - confirmCells - getTerminalCellWidth(SOFT_SEP) >= ROW_PAGE_CELLS;
  return (
    width >= getTerminalCellWidth(word) &&
    lines[0]?.name === options[0]?.name &&
    (markBeside || rows >= confirmPanelMinRows(request, frame)) &&
    rows >=
      wrappedRows(approvalTitle(request.actionClass), width) + lines.length + (pageBeside ? 0 : 1)
  );
}

async function settle(ui: RenderFeatureResult, before: string): Promise<void> {
  for (let turn = 0; turn < 3; turn++) {
    await tick();
    if (ui.lastFrame() !== before) {
      await tick();
      return;
    }
  }
}

async function visit(sweep: Sweep, rows: number): Promise<void> {
  const { ui, request, step, cols, problems } = sweep;
  const word = approvalTitle(request.actionClass).split(' ')[0] ?? '';
  const warning = new RegExp(
    `(?:${LEAD.source}|${escapeRegExp(SOFT_SEP)})${escapeRegExp(word)}(?!\\p{L})`,
    'u',
  );
  const confirmZone = new RegExp(
    `^confirm-option:${escapeRegExp(getConfirmPrimaryKey(request.actionClass))}(?::\\d+)?$`,
    'u',
  );
  const answerRow = step === 'choose' ? CONFIRM_ROW : REASON_ROW;
  const denyExpected = step === 'choose' && holdsDeny(request, cols, rows, word);
  const at = `${request.actionClass} ${step} ${cols}x${rows}`;

  approvalPromptStore.__testReset();
  _resetMouseZones();
  let answer: unknown = 'pending';
  void openApprovalPrompt(request).then((given) => {
    answer = given;
  });
  sweep.mounts += 1;
  if (step === 'reason') {
    terminalSizeStore.__testReset({ ...TERMINAL, isSmall: false });
    ui.rerender(<ApprovalPrompt key={sweep.mounts} clampedBoxRows={TERMINAL.rows} />);
    await flushEffects();
    vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    ui.stdin.write('r');
    await flushEffects();
    ui.stdin.write(REASON);
    await flushEffects();
    if (!stripAnsiStyles(ui.lastFrame()).includes(`${glyph('prompt')} ${REASON}`)) {
      problems.push(`${at}: r and a reason at 120x40 did not open the reason step`);
      return;
    }
  }
  terminalSizeStore.__testReset({ cols, rows: TERMINAL.rows, isSmall: cols < 120 });
  ui.rerender(<ApprovalPrompt key={sweep.mounts} clampedBoxRows={rows} />);
  await flushEffects();
  if (step === 'choose') vi.advanceTimersByTime(PROMPT_TYPEAHEAD_GRACE_MS + 30);

  const linesOf = () => {
    const frame = stripAnsiStyles(ui.lastFrame());
    return frame === '' ? [] : frame.split('\n');
  };
  const opening = linesOf();
  const titleAt = opening.findIndex((line) => line.replace(LEAD, '').startsWith(word));
  // I4: while an option is hidden every row the fit counts paints, so the only blank rows are the
  // ones the fit keeps. With every option in view the choose step keeps the reason step's rows.
  const fit = fitAt(request, cols, rows);
  if (
    step === 'choose' &&
    fit.options > 0 &&
    fit.options < getConfirmOptions(request.actionClass).length
  ) {
    const kept =
      Number(fit.gaps.title) +
      Number(fit.gaps.options) +
      Number(fit.gaps.legend) +
      fit.subject.filter((row) => row.trim() === '').length;
    const blank = opening.filter((line) => line.replace(LEAD, '') === '').length;
    if (blank !== kept) {
      problems.push(`${at}: ${blank} blank rows, the fit keeps ${kept}:\n${opening.join('\n')}`);
    }
  }

  /** Asserts I1-I3 on the frame in view; false once a key answered the prompt. */
  const check = async (page: string): Promise<boolean> => {
    const lines = linesOf();
    const state = `${at} ${page}`;
    if (lines.length > rows) {
      problems.push(`${state}: ${lines.length} rows in a region of ${rows}`);
    }
    const titleRow = lines[titleAt];
    if (titleAt >= 0 && !titleRow?.replace(LEAD, '').startsWith(word)) {
      problems.push(`${state}: the title row reads "${titleRow?.trim()}"`);
    }
    if (denyExpected && !lines.some((line) => DENY_ROW.test(line))) {
      problems.push(`${state}: no Deny row:\n${lines.join('\n')}`);
    }
    const asks =
      lines.some((line) => answerRow.test(line)) && lines.some((line) => warning.test(line));
    if (asks) return true;
    const confirms = [...CONFIRM_KEYS[step]].map((key) => () => ui.stdin.write(key));
    if (step === 'choose') {
      const zones = collectClickableZones({ cols: TERMINAL.cols, rows: lines.length });
      for (const [id, click] of zones) if (confirmZone.test(id)) confirms.push(click);
    }
    for (const confirm of confirms) {
      confirm();
      await flushEffects();
      if (answer !== 'pending') {
        problems.push(
          `${state}: a key confirmed with no answer row and whole "${word}" in view:\n${lines.join('\n')}`,
        );
        return false;
      }
    }
    return true;
  };

  if (!(await check('opening'))) return;
  const presses = pageKeyCounts(request, cols, rows);
  for (const [key, name, count] of [
    [PAGE_UP, 'pgup', presses.up],
    [PAGE_DOWN, 'pgdn', presses.down],
  ] as const) {
    for (let page = 1; page <= count; page++) {
      const before = ui.lastFrame();
      ui.stdin.write(key);
      await settle(ui, before);
      if (!(await check(`${name} ${page}`))) return;
    }
  }

  const lines = linesOf();
  if (lines.some((line) => answerRow.test(line)) && lines.some((line) => warning.test(line))) {
    ui.stdin.write('\r');
    await flushEffects();
    if ((answer as { decision?: string }).decision !== 'confirm') {
      problems.push(`${at}: the answer row and the warning are in view, and ⏎ confirms nothing`);
    }
  }
}

describe('a confirm key acts only with its row and the whole warning word in view', () => {
  beforeEach(() => {
    resetAllStores();
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    approvalPromptStore.__testReset();
    _resetMouseZones();
  });

  describe.each(CASES)('$name', ({ request, step }) => {
    it.each(COLS)(
      'keeps the warning, the title row and the Deny row on every page, and no blank row while an option is hidden, at %i columns',
      async (cols) => {
        const sweep: Sweep = {
          ui: renderFeature(<ApprovalPrompt clampedBoxRows={0} />, TERMINAL),
          request,
          step,
          cols,
          problems: [],
          mounts: 0,
        };
        for (const rows of ROWS) await visit(sweep, rows);
        sweep.ui.unmount();
        expect(sweep.problems).toEqual([]);
      },
      120_000,
    );
  });
});
