import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { glyph } from '../../../../lib/glyphs.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { createDraftDocument } from '../../../../core/composer/document.js';
import type { TieredApprovalRequest } from '../../../../core/approval/types.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { completionStore } from '../../../../stores/ui/completion.js';
import { composerLiveStore } from '../../../../stores/ui/composer-live.js';
import { overlayStore } from '../../../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { getChromeContentWidth } from '../../layout/chrome-rows.js';
import { approvalTitle, getConfirmOptions } from '../../prompt-rows/approval.js';
import { fitConfirmPanel, ownConfirmFrame } from '../../prompt-rows/confirm-panel.js';
import { ApprovalPrompt } from './prompt.js';

const ENTER = '\r';
const DOWN = '\u001b[B';
const PAGE_DOWN = '\u001b[6~';
const PAGE_UP = '\u001b[5~';
const DRAFT = 'keep the old lockfile';
const STATE_FILE = '.splitbrief/state.json';

const frameOf = (ui: { lastFrame: () => string }) => stripAnsiStyles(ui.lastFrame());

function request(
  actionClass: TieredApprovalRequest['actionClass'],
  actionDescription = STATE_FILE,
): TieredApprovalRequest {
  return { tier: 'confirm', actionClass, actionDescription, phase: 'implementing' };
}

function oneRowFit(actionClass: TieredApprovalRequest['actionClass'], cols: number) {
  return fitConfirmPanel({
    actionClass,
    actionDescription: STATE_FILE,
    frame: ownConfirmFrame(getChromeContentWidth(cols)),
    boxRows: 1,
  });
}

/** Opens the reason step: the first r selects its row when it is out of view. */
async function openReasonStep(ui: {
  lastFrame: () => string;
  stdin: { write: (s: string) => void };
}) {
  await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
  for (const _ of [1, 2]) {
    if (frameOf(ui).includes(`${glyph('prompt')} `)) return;
    ui.stdin.write('r');
    await flushEffects();
  }
}

beforeEach(() => {
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
  completionStore.reset();
});

afterEach(() => {
  approvalPromptStore.__testReset();
  overlayStore.reset();
  composerLiveStore.reset();
  completionStore.reset();
  terminalSizeStore.reset();
});

describe('the page keys of a short confirm panel while the composer holds the keys', () => {
  const actions = [
    { actionClass: 'destructive', actionDescription: STATE_FILE },
    { actionClass: 'package_change', actionDescription: 'write package.json' },
  ] as const;
  // At 62 columns in one row a destructive action paints no option row, so no key pages its facts.
  const cases = actions.flatMap((action) =>
    [62, 80].flatMap((cols) =>
      [1, 2, 3, 5]
        .filter((height) => action.actionClass !== 'destructive' || cols !== 62 || height !== 1)
        .map((height) => ({ ...action, cols, height })),
    ),
  );

  it.each(cases)(
    '$actionClass at $cols columns in $height rows pages the cut facts on the page key its mark names under the warning and leaves the draft as typed',
    async ({ actionClass, actionDescription, cols, height }) => {
      terminalSizeStore.__testReset({ cols, rows: 14, isSmall: true });
      composerLiveStore.setDraft(createDraftDocument(DRAFT));
      void openApprovalPrompt(request(actionClass, actionDescription));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} focused={false} queues />, {
        cols,
        rows: 14,
      });
      try {
        await flushEffects();
        const first = frameOf(ui);
        // A panel that shows its last lines first names only pgup.
        ui.stdin.write(/\bpgdn\b/u.test(first) ? PAGE_DOWN : PAGE_UP);
        await flushEffects();
        const paged = frameOf(ui);
        expect(paged, `the page key left the panel as it was:\n${first}`).not.toBe(first);
        expect(paged).toContain(approvalTitle(actionClass).split(' ')[0]);
        expect(composerLiveStore.get().text).toBe(DRAFT);
      } finally {
        ui.unmount();
      }
    },
  );

  it('names no page key and leaves the facts as they are while the command list covers the panel', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 14, isSmall: true });
    composerLiveStore.setDraft(createDraftDocument('/'));
    void openApprovalPrompt(request('destructive'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={2} focused={false} queues />, {
      cols: 80,
      rows: 14,
    });
    try {
      await flushEffects();
      const first = frameOf(ui);
      completionStore.setOpen(true);
      await flushEffects();
      expect(frameOf(ui)).not.toMatch(/\bpg(?:up|dn)\b/u);
      ui.stdin.write(PAGE_DOWN);
      await flushEffects();
      completionStore.setOpen(false);
      await flushEffects();
      expect(frameOf(ui)).toBe(first);
    } finally {
      ui.unmount();
    }
  });

  // A card over the preparation page holds the keys over a draft the composer under it keeps.
  it('still pages and answers on a panel that holds the keys while the command list is open', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 14, isSmall: true });
    completionStore.setOpen(true);
    let answer: unknown;
    void openApprovalPrompt(request('destructive')).then((value) => {
      answer = value;
    });
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={2} />, { cols: 80, rows: 14 });
    try {
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      const first = frameOf(ui);
      ui.stdin.write(PAGE_DOWN);
      await flushEffects();
      expect(frameOf(ui), `pgdn left the panel as it was:\n${first}`).not.toBe(first);
      ui.stdin.write('\u001b');
      await flushEffects();
      expect(answer).toEqual({ decision: 'deny', reason: 'user_denied' });
    } finally {
      ui.unmount();
    }
  });
});

describe('the page keys of a short confirm panel in its reason step', () => {
  // At 60 columns in one row a destructive action paints no option row, so no key pages its facts.
  const sizes = [60, 80].flatMap((cols) =>
    [1, 2, 3].filter((height) => cols !== 60 || height !== 1).map((height) => ({ cols, height })),
  );

  it.each(sizes)(
    'at $cols columns in $height rows pages the cut facts on pgdn under the warning, and the letters still go to the reason',
    async ({ cols, height }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(request('destructive'));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={height} />, { cols, rows: 12 });
      try {
        await openReasonStep(ui);
        const first = frameOf(ui);
        expect(first).toContain(`${glyph('prompt')} `);
        ui.stdin.write(PAGE_DOWN);
        await flushEffects();
        const paged = frameOf(ui);
        expect(paged, `pgdn left the reason step as it was:\n${first}`).not.toBe(first);
        expect(paged).toContain('Destructive');
        ui.stdin.write('pin');
        await flushEffects();
        ui.stdin.write(ENTER);
        await expect(pending).resolves.toMatchObject({ decision: 'confirm', reason: 'pin' });
      } finally {
        ui.unmount();
      }
    },
  );

  it.each([
    { actionClass: 'destructive', cols: 80 },
    { actionClass: 'package_change', cols: 62 },
  ] as const)(
    '$actionClass at $cols columns in one row keeps the page whole beside a long typed reason',
    async ({ actionClass, cols }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(request(actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 12 });
      const fit = oneRowFit(actionClass, cols);
      const reason = 'the state file is stale and must be rewritten after the migration ran';
      try {
        await openReasonStep(ui);
        for (const word of reason.split(' ')) {
          ui.stdin.write(`${word} `);
          await flushEffects();
        }
        ui.stdin.write(PAGE_DOWN);
        await flushEffects();
        const row = frameOf(ui)
          .split('\n')
          .find((line) => line.includes(glyph('liveBar')));
        expect(row).toContain(`${SOFT_SEP}${fit.rowTitles[0]}${fit.scroll?.lines[1]}`);
        ui.stdin.write(ENTER);
        await expect(pending).resolves.toMatchObject({ decision: 'confirm', reason });
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a one-row confirm panel', () => {
  const classes = [
    'destructive',
    'sensitive_change',
    'package_change',
    'write_out_of_scope',
    'runner_trust',
  ] as const;
  // At 62 columns Confirm with a reason leaves no room for a readable page and its mark, so that
  // row carries no page, and a destructive action paints no option row.
  const cases = classes.flatMap((actionClass) =>
    [62, 80].flatMap((cols) =>
      getConfirmOptions(actionClass).flatMap((option, index) =>
        cols === 80 || (actionClass !== 'destructive' && option.key !== 'r')
          ? [{ actionClass, cols, index, name: option.name }]
          : [],
      ),
    ),
  );
  const reasonRows = classes.flatMap((actionClass) => {
    const index = getConfirmOptions(actionClass).findIndex((option) => option.key === 'r');
    return index < 0 || actionClass === 'destructive' ? [] : [{ actionClass, index }];
  });

  it.each(cases)(
    '$actionClass at $cols columns shows each page of the facts whole beside option $index',
    async ({ actionClass, cols, index, name }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      void openApprovalPrompt(request(actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 12 });
      const fit = oneRowFit(actionClass, cols);
      const row = () =>
        frameOf(ui)
          .split('\n')
          .find((line) => line.includes(`${name}${SOFT_SEP}`)) ?? '';
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        for (let step = 0; step < index; step += 1) {
          ui.stdin.write(DOWN);
          await flushEffects();
        }
        for (const page of fit.scroll?.lines.slice(1) ?? []) {
          ui.stdin.write(PAGE_DOWN);
          await flushEffects();
          // A whole page runs into the gap before the list's own mark, not into a cut.
          expect(row(), `page "${page}"`).toMatch(
            new RegExp(`${page.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} {2,}[↑↓]+ more`, 'u'),
          );
        }
      } finally {
        ui.unmount();
      }
    },
  );

  it.each(reasonRows)(
    '$actionClass at 62 columns shows no page and names no page key beside option $index',
    async ({ actionClass, index }) => {
      terminalSizeStore.__testReset({ cols: 62, rows: 12, isSmall: true });
      void openApprovalPrompt(request(actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols: 62, rows: 12 });
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        for (let step = 0; step < index; step += 1) {
          ui.stdin.write(DOWN);
          await flushEffects();
        }
        const first = frameOf(ui);
        expect(first).toContain(getConfirmOptions(actionClass)[index]?.name);
        // The title can still ride on the row, but no part of the path does.
        expect(first).not.toContain(STATE_FILE.slice(0, 4));
        expect(first).not.toMatch(/\bpg(?:up|dn)\b/u);
        ui.stdin.write(PAGE_DOWN);
        await flushEffects();
        expect(frameOf(ui)).toBe(first);
      } finally {
        ui.unmount();
      }
    },
  );

  it.each([
    { actionClass: 'package_change', cols: 62 },
    { actionClass: 'destructive', cols: 80 },
  ] as const)(
    '$actionClass at $cols columns keeps the title on the reason row that the second option opens',
    async ({ actionClass, cols }) => {
      terminalSizeStore.__testReset({ cols, rows: 12, isSmall: true });
      const pending = openApprovalPrompt(request(actionClass));
      const ui = renderFeature(<ApprovalPrompt clampedBoxRows={1} />, { cols, rows: 12 });
      const fit = oneRowFit(actionClass, cols);
      try {
        await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
        ui.stdin.write(DOWN);
        await flushEffects();
        ui.stdin.write(ENTER);
        await flushEffects();
        const row = frameOf(ui)
          .split('\n')
          .find((line) => line.includes(glyph('liveBar')));
        // With no page after it, the title ends the row.
        expect(row).toContain(`${SOFT_SEP}${fit.rowTitles[0]?.trimEnd()}`);
        ui.stdin.write(ENTER);
        await expect(pending).resolves.toMatchObject({ decision: 'confirm' });
      } finally {
        ui.unmount();
      }
    },
  );
});

describe('a confirm panel with a title row over one option row', () => {
  const PAGE_KEY = /\bpg(?:up|dn)\b/u;
  const rowsOf = (ui: { lastFrame: () => string }) => frameOf(ui).replace(/\n$/u, '').split('\n');

  it('names its page key only while the highlighted row keeps a readable page beside it', async () => {
    terminalSizeStore.__testReset({ cols: 50, rows: 12, isSmall: true });
    void openApprovalPrompt(request('destructive'));
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={2} />, { cols: 50, rows: 12 });
    try {
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      expect(rowsOf(ui)[0]).toMatch(PAGE_KEY);
      expect(rowsOf(ui)[1]).toContain(`Confirm${SOFT_SEP}.splitbrief/`);
      ui.stdin.write(DOWN);
      await flushEffects();
      const reasonRow = rowsOf(ui);
      expect(reasonRow[1]).toContain('Confirm with a reason');
      expect(reasonRow[1]).not.toContain(SOFT_SEP);
      expect(reasonRow[0]).not.toMatch(PAGE_KEY);
      ui.stdin.write(PAGE_DOWN);
      await flushEffects();
      expect(rowsOf(ui)).toEqual(reasonRow);
      ui.stdin.write(DOWN);
      await flushEffects();
      expect(rowsOf(ui)[1]).toContain(`Deny${SOFT_SEP}.splitbrief/`);
      expect(rowsOf(ui)[0]).toMatch(PAGE_KEY);
    } finally {
      ui.unmount();
    }
  });

  it('keeps the title on one row, with the first line and Confirm under it, while the command list covers its mark', async () => {
    terminalSizeStore.__testReset({ cols: 37, rows: 14, isSmall: true });
    composerLiveStore.setDraft(createDraftDocument('/'));
    void openApprovalPrompt(
      request('write_out_of_scope', 'write src/features/workflow/prompt-rows/confirm-panel.ts'),
    );
    const ui = renderFeature(<ApprovalPrompt clampedBoxRows={3} focused={false} queues />, {
      cols: 37,
      rows: 14,
    });
    try {
      await flushEffects();
      completionStore.setOpen(true);
      await flushEffects();
      const rows = rowsOf(ui).map((row) => row.trim());
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatch(/^Write outside the brief's .*…$/u);
      expect(rows[1]).toBe('write src/features/workflow/pr…');
      expect(rows[2]).toMatch(/\by {2}Confirm\b/u);
    } finally {
      ui.unmount();
    }
  });
});
