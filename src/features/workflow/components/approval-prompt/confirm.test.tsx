import chalk from 'chalk';
import { defaultTheme } from '../../../../components/theme.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_VIEWPORT,
  flushEffects,
  renderFeature,
  tick,
  type RenderFeatureDependencies,
} from '#testing/helpers/ink.js';
import { waitPastGrace } from '#testing/helpers/typeahead-grace.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { listRowLead } from '../../../../components/list-row/lead.js';
import { glyph } from '../../../../lib/glyphs.js';
import { ApprovalPrompt } from './prompt.js';
import { openApprovalPrompt, approvalPromptStore } from '../../../../stores/prompts/approval.js';
import { overlayStore } from '../../../../stores/ui/overlay.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import {
  CONFIRM_QUESTION,
  CONFIRM_REASON_HINTS,
  CONFIRM_REASON_OPTIONAL,
  CONFIRM_REASON_UNSTATED,
  CHOOSE_HINTS,
  PROMPT_COMMAND_LEGEND,
  approvalTitle,
  confirmNudge,
  getConfirmOptions,
} from '../../prompt-rows/approval.js';
import {
  fitConfirmPanel,
  getApprovalPromptRows,
  ownConfirmFrame,
  textOfFirstFact,
} from '../../prompt-rows/confirm-panel.js';
import { getChromeContentWidth } from '../../layout/chrome-rows.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { createDraftDocument } from '../../../../core/composer/document.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { approvalTextWidth } from '../../prompt-rows/measure.js';
import { fitKeyLegend, legendSegments } from '../../../../components/key-legend.js';
import { CONFIRM_PHRASE } from '../../../../core/approval/types.js';
import type {
  TieredApprovalRequest,
  TieredApprovalResponse,
} from '../../../../core/approval/types.js';

const ENTER = '\r';
const ESC = '\u001b';
const UP = '\u001b[A';
const DOWN = '\u001b[B';
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';
const PAST_GRACE = PROMPT_TYPEAHEAD_GRACE_MS + 30;
const bar = listRowLead('active');

function frameRows(frame: string | undefined): number {
  return stripAnsiStyles(frame ?? '')
    .replace(/\n$/, '')
    .split('\n').length;
}

function stripColor(frame: string | undefined): string {
  return stripAnsiStyles(frame ?? '');
}

function makeConfirmRequest(
  actionDescription: string,
  actionClass: TieredApprovalRequest['actionClass'] = 'destructive',
): TieredApprovalRequest {
  return {
    tier: 'confirm',
    actionClass,
    actionDescription,
    phase: 'implementing',
  };
}

beforeEach(() => {
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
});

afterEach(() => {
  vi.useRealTimers();
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
  terminalSizeStore.reset();
});

describe('ApprovalPrompt confirm tier', () => {
  it('labels confirm prompts by action class', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const first = openApprovalPrompt(makeConfirmRequest('.splitbrief/state.json', 'destructive'));
    await tick(PAST_GRACE);

    expect(ui.lastFrame() ?? '').toContain('Write to a protected project file');
    expect(ui.lastFrame() ?? '').toContain('.splitbrief/state.json');

    const second = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    await expect(first).resolves.toEqual({ decision: 'deny', reason: 'superseded' });
    await tick(PAST_GRACE);

    expect(ui.lastFrame() ?? '').toContain('package manifest write');
    expect(ui.lastFrame() ?? '').toContain('package.json');

    const third = openApprovalPrompt(makeConfirmRequest('src/feature.ts', 'write_out_of_scope'));
    await expect(second).resolves.toEqual({ decision: 'deny', reason: 'superseded' });
    await tick(PAST_GRACE);

    expect(ui.lastFrame() ?? '').toContain('confirm file write');
    expect(ui.lastFrame() ?? '').toContain('src/feature.ts');

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(third).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('uses the panel text colour for the path the user is asked to confirm', () => {
    const level = chalk.level;
    chalk.level = 3;
    void openApprovalPrompt(makeConfirmRequest('project/file.txt'));
    const ui = renderFeature(<ApprovalPrompt />);
    try {
      const path = ui
        .lastFrame()
        .split('\n')
        .find((line) => stripAnsiStyles(line).includes('project/file.txt'));
      expect(path).toBeDefined();
      const foreground = chalk.hex(defaultTheme.text!)('x').split('x')[0];
      expect(path).toContain(foreground);
    } finally {
      ui.unmount();
      chalk.level = level;
    }
  });

  it('never asks the user to type a confirmation phrase', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config'));
    await waitPastGrace(ui, '.git/config');

    const frame = stripColor(ui.lastFrame());
    expect(frame).not.toContain(CONFIRM_PHRASE);
    expect(frame).not.toContain('to proceed');
    // A destructive Confirm row carries no accelerator key, so its key cell is blank and the
    // label column is set by `r` and `x`.
    expect(frame).toContain(`${bar}   Confirm`);
    expect(frame).toContain('r  Confirm with a reason');
    expect(frame).toContain('x  Deny');
    expect(frame).toContain('this cannot be undone');
    expect(frame).toContain(CHOOSE_HINTS);
    expect(frame).not.toContain(glyph('cursor'));

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('keeps the key letters and aligns the unkeyed Confirm option when the composer has focus', () => {
    void openApprovalPrompt(makeConfirmRequest('.git/config'));
    const ui = renderFeature(<ApprovalPrompt focused={false} />);
    try {
      const rows = stripColor(ui.lastFrame()).split('\n');
      const options = rows.filter(
        (row) => /(?:Confirm|Deny)\s*[|│┃]$/u.test(row) || row.includes('Confirm with a reason'),
      );
      expect(options).toHaveLength(3);
      const [confirm = '', reason = '', deny = ''] = options;
      expect.soft(reason).toContain('r  Confirm with a reason');
      expect.soft(deny).toContain('x  Deny');
      expect(confirm.slice(1, confirm.indexOf('Confirm')).trim()).toBe('');
      expect(confirm.indexOf('Confirm')).toBe(reason.indexOf('Confirm'));
      expect(deny.indexOf('Deny')).toBe(confirm.indexOf('Confirm'));
    } finally {
      ui.unmount();
    }
  });

  it.each([
    { cols: 120, rows: 40 },
    { cols: 80, rows: 24 },
    { cols: 60, rows: 18 },
  ])('spans the workflow composer for a short confirmation at $cols columns', (viewport) => {
    terminalSizeStore.__testReset(viewport);
    void openApprovalPrompt(makeConfirmRequest('.git/config'));
    const ui = renderFeature(<ApprovalPrompt />, viewport);
    try {
      const row = stripColor(ui.lastFrame())
        .split('\n')
        .find((line) => line.includes('.git/config'));
      expect(row).toMatch(/^[|│┃].*[|│┃]$/u);
      expect(row).toHaveLength(viewport.cols - 2);
    } finally {
      ui.unmount();
    }
  });

  it('starts on Confirm and confirms an irreversible write on ⏎', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    expect(stripColor(ui.lastFrame())).toContain(`${bar}   Confirm`);

    ui.stdin.write(ENTER);
    await expect(pending).resolves.toEqual({
      decision: 'confirm',
      phrase: CONFIRM_PHRASE,
      reason: CONFIRM_REASON_UNSTATED,
    });
    ui.unmount();
  });

  it('moves the highlight with ↑↓, wraps it, and takes the highlighted row on ⏎', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    await waitPastGrace(ui, 'package.json');

    expect(stripColor(ui.lastFrame())).toContain(`${bar}y  Confirm`);

    // Up from the first row wraps to the last; ⏎ then takes Deny.
    ui.stdin.write(UP);
    await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain(`${bar}x  Deny`));

    await flushEffects();
    ui.stdin.write(ENTER);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('takes the r row on ⏎ into the reason step, and that ⏎ does not also submit it', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write(DOWN);
    await vi.waitFor(() =>
      expect(stripColor(ui.lastFrame())).toContain(`${bar}r  Confirm with a reason`),
    );

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain(CONFIRM_QUESTION));
    expect(approvalPromptStore.get().status).toBe('pending');

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('reads ↑↓ delivered in the same render as ⏎ through the mirrored index', async () => {
    const ui = renderFeature(<ApprovalPrompt />, DEFAULT_RENDER_VIEWPORT, { inputTurns: false });
    const pending = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    await waitPastGrace(ui, 'package.json');

    ui.stdin.write(DOWN);
    ui.stdin.write(DOWN);
    ui.stdin.write(ENTER);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('answers a bare y on an irreversible write with the nudge and moves the highlight to Confirm', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write(DOWN);
    await vi.waitFor(() =>
      expect(stripColor(ui.lastFrame())).toContain(`${bar}r  Confirm with a reason`),
    );

    await flushEffects();
    ui.stdin.write('y');
    await vi.waitFor(() =>
      expect(stripColor(ui.lastFrame())).toContain(confirmNudge('destructive')),
    );
    expect(approvalPromptStore.get().status).toBe('pending');
    expect(stripColor(ui.lastFrame())).toContain(`${bar}   Confirm`);

    // Any arrow clears the nudge and moves the highlight.
    await flushEffects();
    ui.stdin.write(DOWN);
    await vi.waitFor(() => {
      const cleared = stripColor(ui.lastFrame());
      expect(cleared).not.toContain(confirmNudge('destructive'));
      expect(cleared).toContain(CHOOSE_HINTS);
      expect(cleared).toContain(`${bar}r  Confirm with a reason`);
    });

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('confirms a reversible write on y', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    await waitPastGrace(ui, 'package.json');

    expect(stripColor(ui.lastFrame())).toContain(`${bar}y  Confirm`);
    await flushEffects();

    ui.stdin.write('y');
    await expect(pending).resolves.toEqual({
      decision: 'confirm',
      phrase: CONFIRM_PHRASE,
      reason: CONFIRM_REASON_UNSTATED,
    });
    ui.unmount();
  });

  it('takes an optional typed reason behind r', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write('r');
    await vi.waitFor(() =>
      expect(stripColor(ui.lastFrame())).toContain('Why are you making this change?'),
    );

    await flushEffects();
    ui.stdin.write('migrating the remote');
    await tick(20);
    ui.stdin.write(ENTER);
    await expect(pending).resolves.toEqual({
      decision: 'confirm',
      phrase: CONFIRM_PHRASE,
      reason: 'migrating the remote',
    });
    ui.unmount();
  });

  it('handles queued pasted reason input with no delay', async () => {
    const ui = renderFeature(<ApprovalPrompt />, DEFAULT_RENDER_VIEWPORT, { inputTurns: false });
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write('r');
    ui.stdin.write('pasted reason');
    ui.stdin.write(ENTER);

    await expect(pending).resolves.toEqual({
      decision: 'confirm',
      phrase: CONFIRM_PHRASE,
      reason: 'pasted reason',
    });
    ui.unmount();
  });

  it('leaves the reason step alone for arrows', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write('r');
    await tick(20);
    ui.stdin.write(UP);
    ui.stdin.write(DOWN);
    await tick(20);

    ui.stdin.write('kept');
    await tick(20);
    ui.stdin.write(ENTER);
    await expect(pending).resolves.toEqual({
      decision: 'confirm',
      phrase: CONFIRM_PHRASE,
      reason: 'kept',
    });
    ui.unmount();
  });

  it('denies on x', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    ui.stdin.write('x');
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('ignores keystrokes buffered before the prompt appeared', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    await flushEffects();

    ui.stdin.write('y');
    ui.stdin.write(DOWN);
    ui.stdin.write(ENTER);
    await tick(20);
    expect(approvalPromptStore.get().status).toBe('pending');

    await tick(PAST_GRACE);
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it.each([
    [40, 'destructive' as const, '.splitbrief/sessions/2026-08-10-a/state.json'],
    [60, 'package_change' as const, 'package.json'],
    [80, 'sensitive_change' as const, '.env.local'],
    [120, 'destructive' as const, '.git/config'],
  ])(
    'renders both steps inside the row budget it reports at %i cols',
    async (cols, actionClass, description) => {
      terminalSizeStore.__testReset({ cols, rows: 40 });
      const ui = renderFeature(<ApprovalPrompt />, { cols, rows: 40 });
      const pending = openApprovalPrompt(makeConfirmRequest(description, actionClass));
      await waitPastGrace(ui, approvalTitle(actionClass));

      const budget = getApprovalPromptRows(approvalPromptStore.get(), cols);
      expect(frameRows(ui.lastFrame())).toBe(budget);

      // A row count cannot see a clipped line, so the choose step is judged on what it shows: the
      // title, every option with its padded key cell, and the legend its own row.
      const chooseStep = stripColor(ui.lastFrame());
      const confirmRow = actionClass === 'destructive' ? `${bar}   Confirm` : `${bar}y  Confirm`;
      expect(chooseStep).toContain(approvalTitle(actionClass));
      expect(chooseStep).toContain(confirmRow);
      expect(chooseStep).toContain('Confirm with a reason');
      expect(chooseStep).toContain('Deny');
      expect(chooseStep).toContain(CHOOSE_HINTS);
      expect(chooseStep).not.toContain('…');

      ui.stdin.write('r');
      await vi.waitFor(() => {
        expect(frameRows(ui.lastFrame())).toBe(budget);

        const reasonStep = stripColor(ui.lastFrame());
        expect(reasonStep).toContain(CONFIRM_QUESTION);
        expect(reasonStep).toContain(CONFIRM_REASON_OPTIONAL);
        expect(reasonStep).toContain(CONFIRM_REASON_HINTS);
      });

      await flushEffects();
      ui.stdin.write(ESC);
      await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      ui.unmount();
    },
  );

  it('resets confirmation progress when a pending request is superseded', async () => {
    const ui = renderFeature(<ApprovalPrompt />);
    const first = openApprovalPrompt(makeConfirmRequest('delete temp files'));
    await waitPastGrace(ui, 'delete temp files');

    ui.stdin.write(DOWN);
    await vi.waitFor(() =>
      expect(stripColor(ui.lastFrame())).toContain(`${bar}r  Confirm with a reason`),
    );
    await flushEffects();
    ui.stdin.write('r');
    await tick(20);
    ui.stdin.write('half a reason');
    await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain('half a reason'));

    const second = openApprovalPrompt(makeConfirmRequest('reset repository'));
    await expect(first).resolves.toEqual({ decision: 'deny', reason: 'superseded' });
    await waitPastGrace(ui, 'reset repository');

    const frame = stripColor(ui.lastFrame());
    expect(frame).toContain('reset repository');
    expect(frame).toContain(`${bar}   Confirm`);
    expect(frame).not.toContain('half a reason');
    expect(frame).not.toContain('Why are you making this change?');

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(second).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('fits the choose-step legend and the nudge, shedding whole tail tokens when narrow', async () => {
    terminalSizeStore.__testReset({ cols: 34, rows: 40 });
    const ui = renderFeature(<ApprovalPrompt />, { cols: 34, rows: 40 });
    const pending = openApprovalPrompt(makeConfirmRequest('.git/config', 'destructive'));
    await waitPastGrace(ui, '.git/config');

    const width = approvalTextWidth(34);
    const legend = fitKeyLegend(legendSegments(CHOOSE_HINTS), width).text;
    expect(legend).toBe('↑↓ select · ⏎ confirm');
    const chooseStep = stripColor(ui.lastFrame());
    expect(chooseStep).toContain(legend);
    expect(chooseStep).not.toContain('esc deny');
    expect(chooseStep).not.toContain('…');

    ui.stdin.write('y');
    const nudge = fitKeyLegend(legendSegments(confirmNudge('destructive')), width).text;
    expect(nudge).toBe('⏎ confirms this write');
    await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain(nudge));
    const nudged = stripColor(ui.lastFrame());
    expect(nudged).not.toContain('esc deny');
    expect(frameRows(ui.lastFrame())).toBe(getApprovalPromptRows(approvalPromptStore.get(), 34));

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });
});

describe('unfocused confirmation legends', () => {
  const REQUEST = makeConfirmRequest('package.json', 'package_change');

  function legendFrame(input: { cols: number; draft: string; queues?: boolean }): string {
    terminalSizeStore.__testReset({ cols: input.cols, rows: 40 });
    composerLiveStore.setDraft(createDraftDocument(input.draft));
    void openApprovalPrompt(REQUEST);
    const ui = renderFeature(<ApprovalPrompt focused={false} queues={input.queues ?? true} />, {
      cols: input.cols,
      rows: 40,
    });
    const frame = stripColor(ui.lastFrame());
    ui.unmount();
    return frame;
  }

  function legendRow(frame: string): string | undefined {
    return frame
      .split('\n')
      .map((line) => line.replace(/[│┃|]/g, '').trim())
      .find((line) => line.includes('back to the actions'));
  }

  it('names tab and ⏎ back to the actions under an empty composer', () => {
    const frame = legendFrame({ cols: 80, draft: '' });

    expect(legendRow(frame)).toBe('tab/⏎ back to the actions');
    expect(frame).not.toContain(CHOOSE_HINTS);
  });

  it('names tab and ⏎ back to the actions over a draft of spaces', () => {
    const frame = legendFrame({ cols: 80, draft: '   ' });

    expect(legendRow(frame)).toBe('tab/⏎ back to the actions');
  });

  it('says ⏎ runs a command under a slash command', () => {
    const frame = legendFrame({ cols: 80, draft: '/settings' });

    expect(legendRow(frame)).toBe(`${PROMPT_COMMAND_LEGEND} · tab back to the actions`);
  });

  it('promises no queue for words that no seat takes', () => {
    const frame = legendFrame({ cols: 80, draft: 'also fix the typo', queues: false });

    expect(legendRow(frame)).toBe('tab back to the actions');
  });

  it.each([
    { cols: 60, legend: '⏎ queues the correction · tab back to the actions' },
    { cols: 80, legend: '⏎ queues the typed correction · tab back to the actions' },
    { cols: 120, legend: '⏎ queues the typed correction · tab back to the actions' },
  ])('keeps tab back to the actions under typed words at $cols columns', ({ cols, legend }) => {
    const frame = legendFrame({ cols, draft: 'also fix the typo' });

    expect(legendRow(frame)).toBe(legend);
  });
});

describe('short-viewport clamp on the confirm panel', () => {
  afterEach(() => {
    terminalSizeStore.reset();
  });

  it('sheds its blank rows so the clamped panel keeps its legend and bottom border', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: false });
    const request = makeConfirmRequest('.env.local', 'sensitive_change');
    const pending = openApprovalPrompt(request);
    const budget = getApprovalPromptRows(approvalPromptStore.get(), 60);
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={budget - 2} />);
    await tick(PAST_GRACE);

    const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(budget - 2);
    // The legend sits directly above the last row, so the bottom border is painted too.
    expect(lines.at(-2)).toContain(CHOOSE_HINTS);

    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('keeps the file over the label and lets the title count the cut label', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const pending = openApprovalPrompt(makeConfirmRequest('.env.local', 'sensitive_change'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={6} />);
    await tick(PAST_GRACE);

    const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain(approvalTitle('sensitive_change'));
    expect(lines[0]).toContain('… 1 more line');
    expect(lines[1]).toContain('.env.local');
    expect(lines.join('\n')).not.toContain('CI or secret file write');
    expect(lines.at(-1)).toContain(CHOOSE_HINTS);

    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('keeps the reason input in view under the warning and drops the reason legend when the region holds no legend', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const pending = openApprovalPrompt(makeConfirmRequest('package.json', 'package_change'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={3} />);
    await tick(PAST_GRACE);
    expect(stripColor(ui.lastFrame())).not.toContain(CHOOSE_HINTS);

    // The first r selects the reason row out of view, the second opens it.
    ui.stdin.write('r');
    await tick(20);
    ui.stdin.write('r');
    await vi.waitFor(() => {
      const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain(approvalTitle('package_change'));
      expect(lines[1]).toContain('package.json');
      expect(lines[2]?.startsWith(`  ${glyph('prompt')} `)).toBe(true);
      expect(lines.join('\n')).not.toContain(CONFIRM_REASON_HINTS);
    });

    await flushEffects();
    ui.stdin.write('pin');
    ui.stdin.write(ENTER);
    await expect(pending).resolves.toMatchObject({ decision: 'confirm', reason: 'pin' });
    ui.unmount();
  });
});

const TRUST_DISCLOSURE = [
  'Executable: "/Users/someone/.local/bin/review-bot"',
  'Arguments: "--diff" "--strict"',
  'Contract: direct',
  'Working directory: Project directory',
  'Staging: None',
  'Environment names: "REVIEW_BOT_TOKEN", "REVIEW_BOT_URL"',
  'Environment access: Declared environment references only',
  'Filesystem: Not an OS sandbox; the process can access files available to the current user',
  'Network: Network access is not restricted',
  'Result: Reviewed workspace diff; it writes directly into the project directory',
  '',
  'Exact confirmation stores an owner-only reusable receipt.',
].join('\n');

describe('runner trust panel', () => {
  afterEach(() => {
    terminalSizeStore.reset();
  });

  it('scrolls through every trust fact before a decision on a short terminal', async () => {
    const viewport = { cols: 60, rows: 18 };
    terminalSizeStore.__testReset(viewport);
    const ui = renderFeature(<ApprovalPrompt />, viewport);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
    try {
      await waitPastGrace(ui, 'Executable:');
      const first = stripColor(ui.lastFrame());
      ui.stdin.write('\u001b[6~');
      await vi.waitFor(() => expect(stripColor(ui.lastFrame())).not.toBe(first));
      const last = stripColor(ui.lastFrame());
      const pages = first + '\n' + last;
      for (const fact of [
        'Executable:',
        'Arguments:',
        'Contract:',
        'Working directory:',
        'Staging:',
        'Environment names:',
        'Environment access:',
        'Filesystem:',
        'Network:',
        'Result:',
      ]) {
        expect.soft(pages).toContain(fact);
      }
      expect.soft(last).toContain('reusable receipt.');
      expect(approvalPromptStore.get().status).toBe('pending');
      await flushEffects();
      ui.stdin.write('\u001b[5~');
      await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain('Executable:'));
      await flushEffects();
      ui.stdin.write(ESC);
      await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    } finally {
      ui.unmount();
    }
  });

  it('leaves the facts as they are on a page key that cannot move them', async () => {
    const viewport = { cols: 60, rows: 20 };
    terminalSizeStore.__testReset(viewport);
    const ui = renderFeature(<ApprovalPrompt />, viewport);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'destructive'));
    try {
      await waitPastGrace(ui, 'Executable:');
      const first = stripColor(ui.lastFrame());
      expect(first).toContain('  … 5 more lines · pgdn scroll');
      ui.stdin.write('\u001b[5~');
      await flushEffects();
      expect(stripColor(ui.lastFrame())).toBe(first);
      ui.stdin.write(ESC);
      await expect(pending).resolves.toMatchObject({ decision: 'deny' });
    } finally {
      ui.unmount();
    }
  });

  it('names only the page keys that move the trust facts', async () => {
    const viewport = { cols: 60, rows: 18 };
    terminalSizeStore.__testReset(viewport);
    const ui = renderFeature(<ApprovalPrompt />, viewport);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
    const mark = () =>
      stripColor(ui.lastFrame())
        .split('\n')
        .find((line) => line.includes(' scroll'))
        ?.trim();
    try {
      await waitPastGrace(ui, 'Executable:');
      // The label sits above the first fact, so pgup still has a line to show.
      expect(mark()).toBe('… 5 more lines · pgup/pgdn scroll');
      ui.stdin.write('\u001b[6~');
      await vi.waitFor(() => {
        expect(stripColor(ui.lastFrame())).toContain('reusable receipt.');
        expect(mark()).toBe('pgup scroll');
      });
      await flushEffects();
      ui.stdin.write(ESC);
      await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    } finally {
      ui.unmount();
    }
  });

  it('names the page keys while the reason field takes the letters, and pages the facts on them', async () => {
    const viewport = { cols: 60, rows: 18 };
    terminalSizeStore.__testReset(viewport);
    const ui = renderFeature(<ApprovalPrompt />, viewport);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'package_change'));
    try {
      await waitPastGrace(ui, 'Executable:');
      expect(stripColor(ui.lastFrame())).toContain('pgup/pgdn scroll');
      ui.stdin.write('r');
      await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain(glyph('prompt')));
      const asked = stripColor(ui.lastFrame());
      expect(asked).toContain('pgup/pgdn scroll');
      await flushEffects();
      ui.stdin.write('\u001b[6~');
      await vi.waitFor(() => expect(stripColor(ui.lastFrame())).toContain('reusable receipt.'));
      await flushEffects();
      ui.stdin.write('pin');
      await flushEffects();
      ui.stdin.write(ENTER);
      await expect(pending).resolves.toMatchObject({ decision: 'confirm', reason: 'pin' });
    } finally {
      ui.unmount();
    }
  });

  it('drops the border and the label before a disclosure line in 60 x 18, and keeps the title and the options', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const ui = renderFeature(<ApprovalPrompt />, { cols: 60, rows: 18 });
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
    await waitPastGrace(ui, approvalTitle('runner_trust'));

    const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(18);
    expect(lines[0]).toContain(approvalTitle('runner_trust'));
    const frame = lines.join('\n');
    expect(frame).not.toContain('+---');
    expect(frame).toContain('Arguments: "--diff" "--strict"');
    expect(frame).toContain('Network: Network access is not restricted');
    expect(frame).not.toContain('Exact confirmation stores');
    // The label restates the title, so it goes before any disclosure line.
    expect(frame).not.toContain('runner command from the project config');
    // The count keeps a blank row between it and the options.
    const confirmRow = lines.findIndex((line) => line.includes('y  Confirm'));
    expect(lines[confirmRow - 1]?.trim()).toBe('');
    expect(lines[confirmRow - 2]).toContain('… 5 more lines');
    expect(lines[confirmRow + 1]).toContain('x  Deny');
    expect(lines.at(-1)).toContain(CHOOSE_HINTS);

    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it.each([{ cols: 80, rows: 24, lastSubjectRow: /Exact confirmation stores/ }])(
    'fits an unclamped panel in $cols x $rows and keeps the subject and the options',
    async ({ cols, rows, lastSubjectRow }) => {
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
      const ui = renderFeature(<ApprovalPrompt />, { cols, rows });
      const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
      await waitPastGrace(ui, approvalTitle('runner_trust'));

      const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
      expect(lines.length).toBeLessThanOrEqual(rows);
      // The title sits right under the top border, and the legend right above the bottom one.
      expect(lines[1]).toContain(approvalTitle('runner_trust'));
      const frame = lines.join('\n');
      expect(frame).toContain('runner command from the project config');
      expect(frame).toContain('Executable:');
      expect(frame).toContain('Arguments: "--diff" "--strict"');
      expect(frame).toContain('y  Confirm');
      expect(frame).toContain('x  Deny');
      expect(lines.at(-2)).toContain(CHOOSE_HINTS);
      // The last subject row and the options keep a blank row between them.
      const confirmRow = lines.findIndex((line) => line.includes('y  Confirm'));
      expect(lines[confirmRow - 1]).toMatch(/^\|\s+\|$/);
      expect(lines[confirmRow - 2]).toMatch(lastSubjectRow);

      ui.stdin.write(ESC);
      await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      ui.unmount();
    },
  );

  it('drops the border, then sheds disclosure lines from the bottom, in a clamped panel', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={12} />);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
    await waitPastGrace(ui, approvalTitle('runner_trust'));

    const lines = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
    expect(lines).toHaveLength(12);
    const frame = lines.join('\n');
    expect(frame).toContain(approvalTitle('runner_trust'));
    expect(frame).toContain('Executable:');
    expect(frame).toContain('Arguments:');
    expect(frame).not.toContain('Exact confirmation stores');
    const confirmRow = lines.findIndex((line) => line.includes('y  Confirm'));
    expect(lines[confirmRow - 1]?.trim()).toBe('');
    expect(lines[confirmRow - 2]).toContain('… 6 more lines');
    expect(frame).toContain('x  Deny');
    expect(lines.at(-1)).toContain(CHOOSE_HINTS);

    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  it('offers no reason step: no reason row, r does nothing, y confirms', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const ui = renderFeature(<ApprovalPrompt />);
    const pending = openApprovalPrompt(makeConfirmRequest(TRUST_DISCLOSURE, 'runner_trust'));
    await waitPastGrace(ui, approvalTitle('runner_trust'));

    expect(stripColor(ui.lastFrame())).not.toContain('Confirm with a reason');
    ui.stdin.write('r');
    await tick(20);
    expect(stripColor(ui.lastFrame())).not.toContain(CONFIRM_QUESTION);
    expect(stripColor(ui.lastFrame())).toContain('y  Confirm');

    ui.stdin.write('y');
    await expect(pending).resolves.toMatchObject({ decision: 'confirm', phrase: CONFIRM_PHRASE });
    ui.unmount();
  });
});

describe('a confirm prompt in a short terminal', () => {
  const longPath =
    'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.tsx';

  // One row keeps the warning's first words beside a whole page of the action.
  it.each([
    { height: 1, warning: 'Change a package…', action: 'write package.json' },
    { height: 2, warning: approvalTitle('package_change'), action: 'write package.json' },
    { height: 3, warning: approvalTitle('package_change'), action: 'write package.json' },
    { height: 4, warning: approvalTitle('package_change'), action: 'write package.json' },
    { height: 5, warning: approvalTitle('package_change'), action: 'write package.json' },
  ])('names the action under its warning in $height rows', async ({ height, warning, action }) => {
    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    void openApprovalPrompt(makeConfirmRequest('write package.json', 'package_change'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />);
    await flushEffects();
    const frame = stripColor(ui.lastFrame());
    expect(frame).toContain(warning);
    expect(frame).toContain(action);
    expect(frame).toContain('Confirm');
    ui.unmount();
  });

  it.each([2, 4, 6])('names the path in a panel of %i rows at 60 columns', async (height) => {
    terminalSizeStore.__testReset({ cols: 60, rows: 12, isSmall: true });
    void openApprovalPrompt(makeConfirmRequest(longPath, 'write_out_of_scope'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />);
    await flushEffects();

    const frame = stripColor(ui.lastFrame());
    // Two rows put the path beside the first option, so its row ends sooner.
    expect(frame).toContain('write src/features/workflow/');
    const rows = frame
      .replace(/\n$/, '')
      .split('\n')
      .map((row) => row.trim());
    expect(rows).not.toContain('write');

    ui.unmount();
  });

  it('keeps the warning and the path beside the reason input in a panel of one row', async () => {
    terminalSizeStore.__testReset({ cols: 62, rows: 12, isSmall: true });
    const pending = openApprovalPrompt(makeConfirmRequest(longPath, 'write_out_of_scope'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols: 62, rows: 12 });
    await tick(PAST_GRACE);

    ui.stdin.write('r');
    await tick(20);
    ui.stdin.write('r');
    await vi.waitFor(() => {
      const rows = stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
      const reasonRow = rows.find((row) => row.includes(glyph('prompt')));
      // One row at 62 columns keeps the longest title that leaves a readable page beside Confirm.
      expect(reasonRow).toContain('· Write… write src/features');
    });

    await flushEffects();
    ui.stdin.write(ESC);
    await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    ui.unmount();
  });

  // A destructive action in one row at 62 columns paints no option row, so its reason step opens
  // only at 80 columns.
  it('keeps the warning on the reason row of one row at 80 columns while a long reason is typed', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    const pending = openApprovalPrompt(makeConfirmRequest('.splitbrief/state.json'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols: 80, rows: 12 });
    try {
      await tick(PAST_GRACE);
      ui.stdin.write('r');
      await tick(20);
      ui.stdin.write('r');
      await tick(20);
      for (const word of 'the state file is stale and must be rewritten after the migration ran'.split(
        ' ',
      )) {
        ui.stdin.write(`${word} `);
        await flushEffects();
      }
      await vi.waitFor(() => {
        const reasonRow = stripColor(ui.lastFrame())
          .split('\n')
          .find((row) => row.includes(glyph('liveBar')));
        // From the word "stale" on, the row shows the same cut reason.
        expect(reasonRow).toContain('the state file is s');
        expect(reasonRow).toContain('· Destructive action:');
        // The mark of the cut facts and its key stay at the end of the row.
        expect(reasonRow?.trimEnd().endsWith('  … pgdn')).toBe(true);
      });
      await flushEffects();
      ui.stdin.write(ESC);
      await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
    } finally {
      ui.unmount();
    }
  });
});

describe('a write approval in a short terminal keeps its warning on screen', () => {
  const PAGE_DOWN = '\u001b[6~';
  const PAGE_UP = '\u001b[5~';
  const PAGE_KEY_MARK = /…[^\n]*\bpg(?:up|dn)\b/u;
  const longPath =
    'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key';
  // One row at 80 columns holds the option, the warning's first words and the mark before a cut
  // head.
  const actions = [
    {
      actionClass: 'destructive',
      actionDescription: '.splitbrief/state.json',
      head: '.splitbrief/st',
      oneRowHead: '.splitbrief/st',
      oneRowWarning: approvalTitle('destructive'),
    },
    {
      actionClass: 'sensitive_change',
      actionDescription: longPath,
      head: 'write src/features',
      oneRowHead: 'write src',
      oneRowWarning: 'Change a CI or secret…',
    },
  ] as const;
  const sizes = [
    { cols: 60, heights: [2, 3, 4, 5, 6] },
    { cols: 80, heights: [1, 2, 3, 4, 5, 6] },
  ];
  const cases = actions.flatMap((action) =>
    sizes.flatMap(({ cols, heights }) => heights.map((height) => ({ ...action, cols, height }))),
  );

  it.each(cases)(
    '$actionClass at $cols columns in $height rows shows the warning and a mark with its page key, and pages under the warning',
    async ({ cols, height, actionClass, actionDescription, head, oneRowHead, oneRowWarning }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(makeConfirmRequest(actionDescription, actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />, { cols, rows: 12 });
      try {
        await tick(PAST_GRACE);
        const warning = height === 1 ? oneRowWarning : approvalTitle(actionClass);
        const first = stripColor(ui.lastFrame());
        expect(first).toContain(warning);
        expect(first).toContain(height === 1 ? oneRowHead : head);
        expect(first).toMatch(PAGE_KEY_MARK);
        ui.stdin.write(/\bpgdn\b/u.test(first) ? PAGE_DOWN : PAGE_UP);
        await vi.waitFor(() => expect(stripColor(ui.lastFrame())).not.toBe(first));
        expect(stripColor(ui.lastFrame())).toContain(warning);
        await flushEffects();
        ui.stdin.write(ESC);
        await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a confirm panel in two rows', () => {
  const PAGE_DOWN = '\u001b[6~';
  const cases = [
    { actionClass: 'destructive', actionDescription: '.splitbrief/state.json' },
    {
      actionClass: 'sensitive_change',
      actionDescription:
        'write src/features/workflow/components/approval-prompt/confirm-panel-long-name.key',
    },
    { actionClass: 'package_change', actionDescription: 'write package.json' },
  ] as const;

  it.each(cases.flatMap((action) => [60, 80].map((cols) => ({ ...action, cols }))))(
    '$actionClass at $cols columns shows each page of the facts whole beside the widest option',
    async ({ actionClass, actionDescription, cols }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(makeConfirmRequest(actionDescription, actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={2} />, { cols, rows: 12 });
      const fit = fitConfirmPanel({
        actionClass,
        actionDescription,
        frame: ownConfirmFrame(getChromeContentWidth(cols)),
        boxRows: 2,
      });
      const row = () =>
        stripColor(ui.lastFrame())
          .split('\n')
          .find((line) => line.includes('Confirm with a reason')) ?? '';
      try {
        await tick(PAST_GRACE);
        ui.stdin.write(DOWN);
        await flushEffects();
        for (const page of fit.scroll?.lines.slice(1) ?? []) {
          ui.stdin.write(PAGE_DOWN);
          await vi.waitFor(() => expect(row()).toContain(`Confirm with a reason · ${page}`));
          await flushEffects();
        }
        ui.stdin.write(ESC);
        await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a confirm panel with a row for the title and each option only', () => {
  const PAGE_DOWN = '\u001b[6~';
  const cases = [
    { actionClass: 'package_change', actionDescription: 'write package.json', height: 4 },
    { actionClass: 'destructive', actionDescription: '.splitbrief/state.json', height: 4 },
    {
      actionClass: 'runner_trust',
      actionDescription: ['Executable: "/usr/bin/node"', 'Arguments: "review.mjs"'].join('\n'),
      height: 3,
    },
  ] as const;

  it.each(cases.flatMap((action) => [80, 120].map((cols) => ({ ...action, cols }))))(
    '$actionClass at $cols columns in $height rows paints the warning and every option, with the facts paging beside Confirm only',
    async ({ actionClass, actionDescription, height, cols }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: cols < 120 });
      const pending = openApprovalPrompt(makeConfirmRequest(actionDescription, actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />, { cols, rows: 12 });
      const fit = fitConfirmPanel({
        actionClass,
        actionDescription,
        frame: ownConfirmFrame(getChromeContentWidth(cols)),
        boxRows: height,
      });
      const rows = () => stripColor(ui.lastFrame()).replace(/\n$/, '').split('\n');
      const [, ...others] = getConfirmOptions(actionClass);
      try {
        await tick(PAST_GRACE);
        expect(rows()).toHaveLength(height);
        expect(rows()[0]).toContain(approvalTitle(actionClass));
        expect(rows()[0]).toMatch(/\bpgdn\b/u);
        expect(rows()[1]).toContain(
          `Confirm · ${textOfFirstFact({ actionClass, actionDescription })}`,
        );
        expect(
          rows()
            .slice(2)
            .map((row) => row.trim()),
        ).toEqual(others.map((option) => `${option.key}  ${option.name}`));
        for (const page of fit.scroll?.lines.slice(1) ?? []) {
          ui.stdin.write(PAGE_DOWN);
          await vi.waitFor(() =>
            expect(rows()[1]?.trimEnd().endsWith(`Confirm · ${page}`)).toBe(true),
          );
          await flushEffects();
        }
        ui.stdin.write('x');
        await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a confirm panel in one row', () => {
  const PAGE_DOWN = '\u001b[6~';
  const PAGE_KEY = /\bpg(?:up|dn)\b/u;
  const actionDescription = 'write src/app.ts';
  const cases = (
    [
      'destructive',
      'sensitive_change',
      'package_change',
      'write_out_of_scope',
      'runner_trust',
    ] as const
  ).flatMap((actionClass) =>
    [62, 80]
      // At 62 columns a destructive action paints no option row: Confirm and the warning word leave
      // no readable page.
      .filter((cols) => cols === 80 || actionClass !== 'destructive')
      .map((cols) => ({ actionClass, cols })),
  );

  it.each(cases)(
    '$actionClass at $cols columns keeps its warning word and shows each page of the facts whole beside the title',
    async ({ actionClass, cols }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(makeConfirmRequest(actionDescription, actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 12 });
      const fit = fitConfirmPanel({
        actionClass,
        actionDescription,
        frame: ownConfirmFrame(getChromeContentWidth(cols)),
        boxRows: 1,
      });
      const row = () =>
        stripColor(ui.lastFrame())
          .split('\n')
          .find((line) => line.includes('Confirm')) ?? '';
      try {
        await tick(PAST_GRACE);
        expect(row()).toContain(approvalTitle(actionClass).split(' ')[0]);
        expect(row()).toContain(fit.rowTitles[0]);
        expect(row()).toMatch(PAGE_KEY);
        const listMarks = new Set<number>();
        for (const page of fit.scroll?.lines.slice(1) ?? []) {
          ui.stdin.write(PAGE_DOWN);
          await vi.waitFor(() => expect(row()).toContain(`${fit.rowTitles[0]}${page}`));
          expect(row()).toMatch(PAGE_KEY);
          listMarks.add(row().indexOf('↓ more'));
          await flushEffects();
        }
        // The list's own mark stays in place while the pages turn.
        expect(listMarks.size).toBeLessThanOrEqual(1);
        ui.stdin.write(ESC);
        await expect(pending).resolves.toEqual({ decision: 'deny', reason: 'user_denied' });
      } finally {
        ui.unmount();
      }
    },
  );
});

// The input bridge gives each Enter of a short read its own key, so the keys of one read act as
// the same keys in two reads.
describe('text and ⏎ on the confirm panel through the input bridge', () => {
  const CONFIRMED: TieredApprovalResponse = {
    decision: 'confirm',
    phrase: CONFIRM_PHRASE,
    reason: CONFIRM_REASON_UNSTATED,
  };
  const DENIED: TieredApprovalResponse = { decision: 'deny', reason: 'user_denied' };

  /** Sends `reads` to an open panel: the answer, or `nudge` while the panel shows its nudge. */
  async function answerOf(
    actionClass: TieredApprovalRequest['actionClass'],
    reads: readonly string[],
    dependencies: RenderFeatureDependencies = {},
  ): Promise<TieredApprovalResponse | 'nudge'> {
    const ui = renderFeature(<ApprovalPrompt />, undefined, dependencies);
    let answer: TieredApprovalResponse | undefined;
    void openApprovalPrompt(makeConfirmRequest('package.json', actionClass)).then((value) => {
      answer = value;
    });
    await waitPastGrace(ui, 'package.json');
    for (const read of reads) {
      ui.stdin.write(read);
      await flushEffects();
    }
    try {
      return await vi.waitFor(() => {
        if (answer !== undefined) return answer;
        expect(stripColor(ui.lastFrame())).toContain(confirmNudge(actionClass));
        return 'nudge' as const;
      });
    } finally {
      ui.unmount();
    }
  }

  describe.each(['package_change', 'destructive', 'runner_trust'] as const)('%s', (actionClass) => {
    it.each([
      { text: 'y', expected: CONFIRMED },
      { text: 'n', expected: DENIED },
      { text: 'x', expected: DENIED },
      { text: 'r', expected: CONFIRMED },
      { text: 'no', expected: 'nudge' as const },
      { text: 'yes', expected: 'nudge' as const },
    ])('answers $text and ⏎ in one read as in two reads', async ({ text, expected }) => {
      expect(await answerOf(actionClass, [`${text}${ENTER}`])).toEqual(expected);
      expect(await answerOf(actionClass, [text, ENTER])).toEqual(expected);
    });
  });

  it('denies on n, o and ⏎ in three reads', async () => {
    expect(await answerOf('package_change', ['n', 'o', ENTER])).toEqual(DENIED);
  });

  it('answers ⏎ after a pasted command that starts with y with the nudge', async () => {
    expect(await answerOf('package_change', [`${PASTE_START}yarn add x${PASTE_END}`, ENTER])).toBe(
      'nudge',
    );
  });

  it('confirms on the ⏎ after the nudge that a word and ⏎ give', async () => {
    expect(await answerOf('package_change', [`no${ENTER}`, ENTER])).toEqual(CONFIRMED);
  });

  it('denies on a word and ⏎ in one read once ↓ chose Deny', async () => {
    expect(await answerOf('runner_trust', [DOWN, `no${ENTER}`])).toEqual(DENIED);
  });

  // On a terminal that gave no word on bracketed paste, a row letter and ⏎ of one read are the
  // same bytes as a pasted letter and its line break.
  it.each(['y', 'n'])(
    'answers nothing on %s and ⏎ of one read on a terminal that gave no word, and shows the nudge on the next ⏎',
    async (letter) => {
      const ui = renderFeature(<ApprovalPrompt />, undefined, {
        terminalAnswers: false,
      });
      let answer: TieredApprovalResponse | undefined;
      void openApprovalPrompt(makeConfirmRequest('package.json', 'package_change')).then(
        (value) => {
          answer = value;
        },
      );
      try {
        await waitPastGrace(ui, 'package.json');
        ui.stdin.write(`${letter}${ENTER}`);
        await flushEffects();
        await tick();
        expect(answer).toBeUndefined();
        expect(stripColor(ui.lastFrame())).not.toContain(confirmNudge('package_change'));
      } finally {
        ui.unmount();
      }
      expect(
        await answerOf('package_change', [`${letter}${ENTER}`, ENTER], { terminalAnswers: false }),
      ).toBe('nudge');
    },
  );
});
