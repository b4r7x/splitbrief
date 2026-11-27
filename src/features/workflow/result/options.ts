import { acceptedCounts, redCheckLine } from '../../../core/review/accepted.js';
import type { RedCheck } from '../../../core/schemas/workflow/review-record.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { fitKeyLegend } from '../../../components/key-legend.js';
import { PAGE_DOWN, PAGE_UP } from '../../../core/keybindings/scroll.js';
import { inlineMenuKeys, inlineMenuPageKeys } from '../inline-menu/keys.js';
import { stateTone } from '../../../core/theme/state-tone.js';
import type { ConversationRowSegment } from '../conversation-rows/types.js';
import { countNoun, pluralize } from '../../../utils/pluralize.js';
import { oneLineDisplayText } from '../../../utils/display-text/sanitize.js';
import { fitInlineMenuFrame, inlineMenuChrome, inlineMenuLayout } from '../inline-menu/layout.js';
import { wrapPathAware } from '../../../utils/display-text/wrap.js';

export type ResultRowId = 'apply' | 'show-diff' | 'discard' | 'confirm-apply' | 'back';

export interface ResultRow {
  readonly id: ResultRowId;
  readonly label: string;
  readonly consequence: string;
}

export interface ResultMenuInput {
  readonly override: boolean;
  readonly findings: readonly string[];
  /** The red checks the Accept as is recorded; absent when it recorded none. */
  readonly redChecks?: readonly RedCheck[] | undefined;
  readonly confirming: boolean;
  /** The files the run changed, or null when it recorded no changed set. */
  readonly files: number | null;
}

export const RESULT_MENU_COMPOSER_HINT = 'Choose an action above, or tab to type a command…';

type OpenList = Pick<ResultMenuInput, 'redChecks' | 'findings'>;

/** What an Apply as is leaves open, in the words of its two rows: the red checks first. */
function leftOpen(open: OpenList): Readonly<{ carried: string; stay: string }> {
  if ((open.redChecks?.length ?? 0) === 0)
    return { carried: 'the open findings', stay: 'these findings stay open' };
  if (open.findings.length === 0)
    return { carried: 'the red checks', stay: 'the red checks stay red' };
  return {
    carried: 'the red checks and the open findings',
    stay: 'the red checks and these findings stay open',
  };
}

export function resultMenuRows(input: ResultMenuInput): ResultRow[] {
  const open = leftOpen(input);
  if (input.confirming) {
    return [
      {
        id: 'confirm-apply',
        label: 'Apply as is',
        consequence: `${input.files === 0 ? 'close the run' : 'write the changes'}; ${open.stay}`,
      },
      { id: 'back', label: 'Back', consequence: 'return to the result menu' },
    ];
  }
  if (input.files === 0)
    return [
      {
        id: 'apply',
        label: 'Close run',
        consequence: input.override
          ? `close the run with ${open.carried}; asks once`
          : 'close the run; it changed no files',
      },
    ];
  return [
    {
      id: 'apply',
      label: input.override ? 'Apply as is' : 'Apply',
      consequence: input.override
        ? `write the changes with ${open.carried}; asks once`
        : 'write the run’s changes into your checkout; close the run',
    },
    {
      id: 'show-diff',
      label: 'Show diff',
      consequence: 'open the run’s changes as a patch',
    },
    {
      id: 'discard',
      label: 'Discard',
      consequence: 'close the run; save its changes in run.patch',
    },
  ];
}

function resultMenuOpenRows(open: OpenList, width: number) {
  const redChecks = (open.redChecks ?? []).map(redCheckLine);
  return [
    ...redChecks,
    ...open.findings.map((finding) => finding.replace(/\r?\n/u, ' — ')),
  ].flatMap((line, entry) =>
    wrapPathAware(oneLineDisplayText(line), width - 2)
      .split('\n')
      .map((text, row) => ({
        text: `${row === 0 ? '- ' : '  '}${text}`,
        entry,
        redCheck: entry < redChecks.length,
      })),
  );
}

export function resultMenuLayout(input: ResultMenuInput, cols: number) {
  const rows = resultMenuRows(input);
  const layout = inlineMenuLayout(rows, cols);
  const details = input.confirming ? resultMenuOpenRows(input, layout.innerWidth) : [];
  return {
    ...layout,
    rows,
    details,
    override: input.override,
    confirming: input.confirming,
    title: resultMenuTitle(input),
    height: layout.height + details.length,
  };
}

function fitPageMark(mark: string, keys: string, shortKeys: string, width: number): string {
  return fitKeyLegend([{ text: `${mark}${SOFT_SEP}${keys}`, short: `… ${shortKeys}` }], width).text;
}

export function resultMenuFrame(
  layout: ReturnType<typeof resultMenuLayout>,
  height: number,
  offset: number | null,
  { focused, keysAvailable }: { focused: boolean; keysAvailable: boolean },
) {
  const chrome = inlineMenuChrome(height, layout.bodyRows);
  const { details, innerWidth } = layout;
  const spare = height - layout.bodyRows;
  const base = {
    ...chrome,
    ...fitInlineMenuFrame(layout, height, chrome.listRows),
    mark: '',
    footer: '',
    detailsOpen: false,
  };
  const keysFor = (listRows: number, pager?: Parameters<typeof inlineMenuPageKeys>[0]) =>
    inlineMenuKeys({
      focused,
      rowCount: layout.rows.length,
      listRows,
      tabToComposer: 'tab type a command',
      composerAvailable: keysAvailable,
      page: inlineMenuPageKeys(keysAvailable ? pager : undefined, focused),
    });
  if (height > 0 && details.length > 0 && spare < 3) {
    const last = Math.max(0, details.length - height);
    const start = offset === null ? null : Math.min(offset, last);
    const pager = { kind: 'separate' as const, pageSize: height, start, last };
    if (start === null) {
      const keys = keysFor(base.listRows, pager);
      return {
        ...base,
        keys,
        body: [],
        footer: keys.page?.down
          ? fitPageMark(
              `+${countNoun(details.length, 'detail line')}`,
              `${PAGE_DOWN} details`,
              PAGE_DOWN,
              innerWidth,
            )
          : '',
      };
    }
    const end = Math.min(start + height, details.length);
    const keys = keysFor(0, pager);
    return {
      ...base,
      height,
      framed: false,
      titled: false,
      legend: false,
      listRows: 0,
      lists: [],
      detailsOpen: true,
      body: details.slice(start, end).map(({ text }) => text),
      keys,
      footer:
        keys.page === undefined
          ? ''
          : fitPageMark(
              pageRange(start, end, details.length),
              keys.page.down ? `${PAGE_UP} actions · ${PAGE_DOWN} details` : `${PAGE_UP} actions`,
              keys.page.label,
              innerWidth,
            ),
    };
  }

  const compact = details.length > chrome.extraRows && chrome.extraRows < 2 && spare >= 3;
  const extraRows = compact
    ? spare - Number(chrome.titled) - Number(chrome.legend)
    : chrome.extraRows;
  const { body, pager } = resultMenuOpenPage(details, extraRows, offset ?? 0);
  const keys = keysFor(
    chrome.listRows,
    pager === undefined ? undefined : { ...pager, kind: 'inline' },
  );
  return {
    ...base,
    body,
    framed: !compact && chrome.framed,
    keys,
    mark:
      pager === undefined || keys.page === undefined
        ? ''
        : fitPageMark(pager.mark, keys.page.label, keys.page.label, innerWidth),
  };
}

function pageRange(start: number, end: number, total: number): string {
  return `${end - start === 1 ? end : `${start + 1}–${end}`} of ${total}`;
}

export function resultMenuOpenPage(
  rows: ReturnType<typeof resultMenuOpenRows>,
  budget: number,
  offset: number,
) {
  if (budget <= 0) return { body: [], pager: undefined };
  if (rows.length <= budget) return { body: rows.map(({ text }) => text), pager: undefined };
  const pageSize = budget - 1;
  const last = rows.length - pageSize;
  const start = Math.min(offset, last);
  const end = start + pageSize;
  const remaining = rows.slice(end);
  const hidden = new Set(remaining.map(({ entry }) => entry)).size;
  const noun = !remaining.some(({ redCheck }) => redCheck)
    ? pluralize(hidden, 'open finding')
    : remaining.every(({ redCheck }) => redCheck)
      ? 'red checks'
      : 'red checks and open findings';
  return {
    body: rows.slice(start, end).map(({ text }) => text),
    pager: {
      pageSize,
      start,
      last,
      mark: start === 0 ? `+${hidden} more ${noun}` : pageRange(start, end, rows.length),
    },
  };
}

export function resultMenuTitle(input: ResultMenuInput): readonly ConversationRowSegment[] {
  if (input.confirming)
    return [
      {
        text: `Apply with ${acceptedCounts(input).phrase}?`,
        tone: stateTone('attention'),
      },
    ];
  const changed = input.files === null ? [] : [`${countNoun(input.files, 'file')} changed`];
  const facts = input.override
    ? [acceptedCounts(input).fact, ...changed]
    : input.files === 0
      ? changed
      : [...changed, 'run changes await Apply'];
  return [
    {
      text: input.override ? 'Ready to apply as is' : 'Ready to apply',
      tone: stateTone(input.override ? 'attention' : 'running'),
    },
    ...facts.flatMap((text): ConversationRowSegment[] => [
      { text: SOFT_SEP, tone: 'textDim' },
      { text, tone: 'textDim' },
    ]),
  ];
}

export function resultRowCommand(id: ResultRowId): string | null {
  if (id === 'apply') return '/run accept';
  if (id === 'confirm-apply') return '/run accept confirm';
  if (id === 'discard') return '/run reject confirm';
  return null;
}
