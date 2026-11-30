import { ListEntry } from '../../components/list-row/rows.js';
import { describe, expect, it } from 'vitest';
import chalk from 'chalk';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { listRowLead } from '../../components/list-row/lead.js';
import { defaultTheme, ThemeProvider } from '../../components/theme.js';
import { paint } from '../../core/theme/paint.js';
import type { CrewPreset } from '../../core/crew/presets.js';
import { NON_READY_CLI_READINESS_STATES } from '../../core/discovery/detection/tool.js';
import { overlayRect } from '../../core/navigation/overlay-rect.js';
import { formatPickerStatusLabel } from '../../core/readiness/cli-remediation.js';
import { CLI_TOOL_CATALOG } from '../../core/runners/cli-tool/catalog.js';
import { SOFT_SEP } from '../../core/separators.js';
import { getScrollViewportContentWidth } from '../../components/scrollbar.js';
import { ELLIPSIS } from '../../utils/display-text/truncate.js';
import { getTerminalCellWidth } from '../../utils/display-text/width.js';
import { planPresetRows } from './preset-row.js';
import { CREW_PANEL_DENSITY } from './setup/crew-step.js';

const DESCRIPTION = 'Claude Code plans and builds; Codex reviews the diff from another lab.';

const PRESET: CrewPreset = {
  id: 'claude-crew-codex-review',
  label: 'Claude crew, Codex review',
  description: DESCRIPTION,
  seats: {
    planner: { kind: 'cli', tool: 'claude-code' },
    implementer: { kind: 'cli', tool: 'opencode' },
    reviewer: { kind: 'cli', tool: 'codex' },
  },
  notReady: [],
};

async function frameFor(
  width: number,
  cols: number,
  isCursor = true,
  preset: CrewPreset = PRESET,
): Promise<string> {
  const ui = renderFeature(
    <ListEntry
      lines={planPresetRows([preset], width, { focusedId: isCursor ? preset.id : undefined }).lines}
      selected={isCursor}
      width={width}
    />,
    { cols, rows: 24 },
  );
  await flushEffects();
  const frame = ui.lastFrame() ?? '';
  ui.unmount();
  return frame;
}

async function lineFor(width: number, cols: number, isCursor = true): Promise<string> {
  return stripAnsiStyles(await frameFor(width, cols, isCursor)).split('\n')[0] ?? '';
}

const NOT_READY_STATES = [...NON_READY_CLI_READINESS_STATES, 'model-required'] as const;
type NotReady = CrewPreset['notReady'][number];

/** The three ready-made crews, each with the tools of its seats in seat order. */
const CREWS = [
  {
    id: 'claude-crew-codex-review',
    label: 'Claude crew, Codex review',
    tools: ['claude-code', 'codex'],
  },
  {
    id: 'codex-crew-claude-review',
    label: 'Codex crew, Claude review',
    tools: ['codex', 'claude-code'],
  },
  {
    id: 'claude-plan-opencode-build',
    label: 'Claude plan, OpenCode build',
    tools: ['claude-code', 'opencode'],
  },
] as const;

/**
 * Each crew's two tools in every pair of readiness states (OpenCode takes Codex's state, so the
 * OpenCode crew meets every pair too), ready crews beside unready ones, and one tool that two
 * seats find in two states.
 */
function crewStates(): (readonly CrewPreset[])[] {
  const states = ['ready', ...NOT_READY_STATES] as const;
  const crews = (stateOf: (tool: NotReady['tool']) => (typeof states)[number]) =>
    CREWS.map(
      ({ tools, ...crew }): CrewPreset => ({
        ...PRESET,
        ...crew,
        notReady: tools.flatMap((tool) => {
          const state = stateOf(tool);
          return state === 'ready' ? [] : [{ tool, state }];
        }),
      }),
    );
  const all = states.flatMap((claude) =>
    states.map((other) => crews((tool) => (tool === 'claude-code' ? claude : other))),
  );
  const mixed = NOT_READY_STATES.flatMap((state) => [
    crews((tool) => (tool === 'opencode' ? state : 'ready')),
    crews((tool) => (tool === 'codex' ? state : 'ready')),
  ]);
  const [first, ...rest] = crews(() => 'unauthenticated');
  if (first === undefined) throw new Error('Expected a ready-made crew');
  return [
    ...all,
    ...mixed,
    [
      {
        ...first,
        notReady: [
          { tool: 'claude-code', state: 'model-required' },
          { tool: 'claude-code', state: 'unauthenticated' },
          { tool: 'codex', state: 'untrusted' },
        ],
      },
      ...rest,
    ],
  ];
}

/** The widths Setup plans its crews at in the terminals from `first` to `last` columns. */
function setupListWidths(first: number, last: number): number[] {
  const widths = new Set<number>();
  for (let cols = first; cols <= last; cols++) {
    const { innerWidth } = overlayRect({ cols, rows: 40, density: CREW_PANEL_DENSITY });
    widths.add(innerWidth);
    widths.add(getScrollViewportContentWidth(innerWidth, 'padding'));
  }
  return [...widths];
}

const UNAVAILABLE = 'Unavailable';

const reasonGroups = (notReady: readonly NotReady[]) =>
  [...Map.groupBy(notReady, ({ state }) => state)].map(([state, blocked]) => ({
    state,
    label: formatPickerStatusLabel({ state }),
    names: blocked.map(({ tool }) => CLI_TOOL_CATALOG[tool].displayName),
  }));

/**
 * The reason with only the first `shown` tool names in reading order: each state lists its names,
 * then counts the ones it leaves out as `+N more`, then the state; an unavailable state as `needs`.
 */
function reasonWith(notReady: readonly NotReady[], shown: number): string {
  let left = shown;
  return reasonGroups(notReady)
    .map(({ state, label, names }) => {
      const listed = names.slice(0, Math.max(0, left));
      left -= names.length;
      const hidden = names.length - listed.length;
      const list = [...listed, ...(hidden > 0 ? [`+${hidden} more`] : [])].join(', ');
      return state === 'unavailable' ? `needs ${list}` : list + SOFT_SEP + label;
    })
    .join(SOFT_SEP);
}

/** The first `shown` state words in reading order, then a count of the states left out. */
function statesWith(notReady: readonly NotReady[], shown: number): string {
  const labels = reasonGroups(notReady).map(({ label }) => label);
  const hidden = labels.length - shown;
  return [...labels.slice(0, shown), ...(hidden > 0 ? [`+${hidden} more`] : [])].join(SOFT_SEP);
}

/**
 * The reason in `room` cells: whole when it fits; else the most tool names in reading order that
 * fit, at least one; else the most state words that fit with a count of the rest; else the count.
 */
function expectedReason(notReady: readonly NotReady[], room: number): string {
  for (let shown = notReady.length; shown > 0; shown--) {
    const row = reasonWith(notReady, shown);
    if (getTerminalCellWidth(row) <= room) return row;
  }
  for (let shown = reasonGroups(notReady).length; shown > 0; shown--) {
    const row = statesWith(notReady, shown);
    if (getTerminalCellWidth(row) <= room) return row;
  }
  return statesWith(notReady, 0);
}

/**
 * What breaks the state-word rule in `row`: a state word cut short, or a state that is neither
 * named nor counted. A row cut at its end counts nothing, so only its cut is checked.
 */
function stateWordProblem(row: string, notReady: readonly NotReady[]) {
  const parts = row.split(SOFT_SEP);
  const groups = reasonGroups(notReady);
  for (const part of parts) {
    const kept = part.endsWith(ELLIPSIS) ? part.slice(0, -ELLIPSIS.length) : '';
    if (kept !== '' && groups.some(({ label }) => label.startsWith(kept))) return `cut "${part}"`;
  }
  if (row.includes(ELLIPSIS)) return undefined;
  const named = groups.filter(({ state, label }) =>
    parts.some((part) => part === label || (state === 'unavailable' && part.startsWith('needs '))),
  );
  if (named.some((group, index) => group !== groups[index])) return 'states out of order';
  const hidden = groups.length - named.length;
  return hidden === 0 || parts.at(-1) === `+${hidden} more` ? undefined : `${hidden} not counted`;
}

/** What is wrong with `row` as the one-row reason of `notReady` in `room` cells. */
function reasonProblem(row: string, notReady: readonly NotReady[], room: number) {
  if (getTerminalCellWidth(row) > room) return 'too wide';
  if (row.includes(ELLIPSIS)) return 'cut';
  const problem = stateWordProblem(row, notReady);
  if (problem !== undefined) return problem;
  const expected = expectedReason(notReady, room);
  return row === expected ? undefined : `not "${expected}"`;
}

const SIGNED_OUT: CrewPreset = {
  ...PRESET,
  notReady: [
    { tool: 'claude-code', state: 'unauthenticated' },
    { tool: 'codex', state: 'unauthenticated' },
  ],
};

async function themedFrameFor(
  isCursor: boolean,
  { preset, width }: { preset: CrewPreset; width: number } = { preset: PRESET, width: 102 },
): Promise<string> {
  const ui = renderFeature(
    <ThemeProvider theme={{ ...defaultTheme, accent: 'red' }}>
      <ListEntry
        lines={
          planPresetRows([preset], width, { focusedId: isCursor ? preset.id : undefined }).lines
        }
        selected={isCursor}
        width={width}
      />
    </ThemeProvider>,
    { cols: 120, rows: 24 },
  );
  await flushEffects();
  const frame = ui.lastFrame() ?? '';
  ui.unmount();
  return frame;
}

describe('crew preset row', () => {
  it('renders the whole description when the panel has room for it', async () => {
    // Setup at 120x40: inner 102 − label column 2 − label 25 − gap 2 = 73 cells for 70 characters.
    expect(getTerminalCellWidth(DESCRIPTION)).toBe(70);

    const line = await lineFor(102, 120);

    expect(line).toContain(PRESET.label);
    expect(line).toContain(DESCRIPTION);
  });

  it('keeps the row inside the width it is given', async () => {
    const line = await lineFor(50, 60);

    expect(getTerminalCellWidth(line.trimEnd())).toBeLessThanOrEqual(50);
    expect(line).toContain('Claude Code plans');
  });

  it('marks the row under the cursor and leaves the others blank in that gutter', async () => {
    const cursored = await lineFor(102, 120);
    const plain = await lineFor(102, 120, false);

    expect(plain.startsWith('  ')).toBe(true);
    expect(cursored.startsWith('  ')).toBe(false);
    expect(getTerminalCellWidth(cursored)).toBe(getTerminalCellWidth(plain));
    // The marker gutter is the first 2 cells; everything after it is identical on both rows.
    expect(cursored.slice(2)).toBe(plain.slice(2));
  });

  it('leads the gutter with the shared list marker and never a dot', async () => {
    const cursored = await lineFor(102, 120);
    const plain = await lineFor(102, 120, false);

    expect(cursored.startsWith(listRowLead('active'))).toBe(true);
    expect(plain.startsWith(listRowLead('default'))).toBe(true);
    expect(cursored).not.toContain('·');
    expect(plain).not.toContain('·');
  });

  it('shows the tools a focused unavailable preset needs on a second narrow row', async () => {
    const preset = {
      ...PRESET,
      notReady: [
        { tool: 'claude-code', state: 'unavailable' },
        { tool: 'codex', state: 'unavailable' },
      ],
    } satisfies CrewPreset;
    const [label, reason] = stripAnsiStyles(await frameFor(50, 60, true, preset)).split('\n');

    expect(label).toContain(PRESET.label);
    expect(label).toContain('Unavailable');
    expect(reason?.trim()).toMatch(/^needs Claude Code CLI, OpenAI Codex CLI$/iu);
    expect(label).not.toMatch(/need|…/u);
  });

  it('keeps the reason of a focused signed-out crew on one row on Setup 60x18', async () => {
    // Setup at 60x18 plans its crews 50 cells wide, and 49 beside the list scrollbar.
    for (const width of [50, 49]) {
      const [label, ...reason] = stripAnsiStyles(await frameFor(width, 60, true, SIGNED_OUT))
        .split('\n')
        .map((row) => row.trimEnd());

      expect(label).toBe(`${listRowLead('active')}${PRESET.label}  Unavailable`);
      expect(reason).toEqual(['  Claude Code CLI, +1 more · Needs sign-in']);
    }
  });

  it.each([
    [28, 'Needs sign-in · +1 more', 'Needs sign-in · +1 more'],
    [29, 'Needs sign-in · +1 more', 'Needs sign-in · +1 more'],
    [30, 'Needs sign-in · Incompatible', 'Needs sign-in · +1 more'],
    [31, 'Needs sign-in · Incompatible', 'Needs sign-in · +1 more'],
  ])(
    'keeps each state word of a focused two-state crew reason whole at %i cells',
    (width, incompatible, modelRequired) => {
      const reasonOf = (preset: CrewPreset) =>
        planPresetRows([preset], width, { focusedId: preset.id }).lines.at(-1)?.name.trim();

      expect(
        reasonOf({
          ...PRESET,
          notReady: [
            { tool: 'claude-code', state: 'unauthenticated' },
            { tool: 'codex', state: 'incompatible' },
          ],
        }),
      ).toBe(incompatible);
      expect(
        reasonOf({
          ...PRESET,
          id: 'claude-plan-opencode-build',
          label: 'Claude plan, OpenCode build',
          notReady: [
            { tool: 'claude-code', state: 'unauthenticated' },
            { tool: 'opencode', state: 'model-required' },
          ],
        }),
      ).toBe(modelRequired);
    },
  );

  it('paints the reason row dim under the highlight', async () => {
    const originalLevel = chalk.level;
    chalk.level = 1;
    try {
      const [, ...reason] = (await themedFrameFor(true, { preset: SIGNED_OUT, width: 50 })).split(
        '\n',
      );

      // The accent is red here, so a red run with text in it is a row painted as the label.
      const accentText = (row: string) =>
        row.split('\u001B[').some((run) => run.startsWith('31m') && run.slice(3).trim() !== '');
      expect(reason).toHaveLength(1);
      expect(reason.filter(accentText)).toEqual([]);
    } finally {
      chalk.level = originalLevel;
    }
  });

  it.each(setupListWidths(60, 120))(
    'keeps the focused crew reason on one row of whole words at %i cells for every readiness and focus',
    (width) => {
      const room = width - getTerminalCellWidth(listRowLead('default'));
      const problems: string[] = [];
      for (const presets of crewStates()) {
        for (const compact of [false, true]) {
          const plan = (focusedId: string | undefined) =>
            planPresetRows(presets, width, { focusedId, compact });
          const crews = plan(undefined).lines;
          const state = `${compact ? 'compact, ' : ''}${presets
            .map(
              ({ label, notReady }) =>
                `${label}: ${notReady.map(({ tool, state }) => `${tool} ${state}`).join(', ') || 'ready'}`,
            )
            .join('; ')}`;
          // A crew row that shows only its state puts a focused crew's reason on one row under it.
          const stacked = crews.some(
            (line) =>
              presets[line.row]?.notReady.length !== 0 && line.description.trim() === UNAVAILABLE,
          );
          // Every crew keeps its reason beside its label while each whole reason fits there.
          const column = Math.max(...presets.map(({ label }) => getTerminalCellWidth(label))) + 2;
          const inline = presets.every(
            ({ notReady }) =>
              notReady.length === 0 ||
              getTerminalCellWidth(
                UNAVAILABLE + SOFT_SEP + reasonWith(notReady, notReady.length),
              ) <=
                room - column,
          );
          if (stacked === inline) problems.push(`${stacked ? 'stacked' : 'inline'} at ${state}`);
          const height = crews.length + (stacked ? 1 : 0);
          for (const focus of [undefined, ...presets]) {
            const { lines, spareRows } = plan(focus?.id);
            if (lines.length + spareRows !== height) {
              problems.push(
                `${lines.length + spareRows} rows, not ${height}, with ${focus?.label ?? 'no crew'} focused at ${state}`,
              );
            }
            if (focus === undefined || focus.notReady.length === 0) continue;
            const index = presets.indexOf(focus);
            const own = lines.filter((line) => line.row === index);
            const crew = crews.filter((line) => line.row === index);
            const reasons = stacked
              ? own.slice(crew.length).map((line) => line.name.trim())
              : crew.map((line) => line.description.trim().replace(UNAVAILABLE + SOFT_SEP, ''));
            const at = `${focus.label} focused at ${state}\n${own.map((line) => line.name + line.description).join('\n')}`;
            if (reasons.length !== 1) problems.push(`${reasons.length} reason rows: ${at}`);
            if (own.some((line) => line.cells > width)) problems.push(`too wide: ${at}`);
            const problem = reasonProblem(
              reasons[0] ?? '',
              focus.notReady,
              stacked ? room : Number.POSITIVE_INFINITY,
            );
            if (problem !== undefined) problems.push(`${problem}: ${at}`);
          }
        }
      }

      expect({ count: problems.length, first: problems.slice(0, 4) }).toEqual({
        count: 0,
        first: [],
      });
    },
  );

  it.each(setupListWidths(1, 160))(
    'never cuts a state word of a focused crew reason at %i cells for every readiness',
    (width) => {
      const problems: string[] = [];
      for (const presets of crewStates()) {
        for (const compact of [false, true]) {
          const crews = planPresetRows(presets, width, { focusedId: undefined, compact }).lines;
          for (const [index, focus] of presets.entries()) {
            if (focus.notReady.length === 0) continue;
            const own = planPresetRows(presets, width, {
              focusedId: focus.id,
              compact,
            }).lines.filter((line) => line.row === index);
            const crewRows = crews.filter((line) => line.row === index).length;
            const reason =
              own.length > crewRows
                ? own
                    .slice(crewRows)
                    .map((line) => line.name.trim())
                    .join(' ')
                : (own[0]?.description.trim().replace(UNAVAILABLE + SOFT_SEP, '') ?? '');
            const problem = stateWordProblem(reason, focus.notReady);
            if (problem !== undefined) {
              problems.push(
                `${problem}: ${focus.label} ${focus.notReady.map(({ tool, state }) => `${tool} ${state}`).join(', ')}${compact ? ' compact' : ''} → "${reason}"`,
              );
            }
          }
        }
      }

      expect({ count: problems.length, first: problems.slice(0, 4) }).toEqual({
        count: 0,
        first: [],
      });
    },
  );

  it('names the tools an unavailable crew needs in place of its description', async () => {
    const frame = await frameFor(102, 120, true, {
      ...PRESET,
      notReady: [
        { tool: 'claude-code', state: 'unavailable' },
        { tool: 'codex', state: 'unavailable' },
      ],
    });
    const [label, reason] = stripAnsiStyles(frame).split('\n');

    expect(label).toContain(
      `${PRESET.label}  Unavailable · needs Claude Code CLI, OpenAI Codex CLI`,
    );
    expect(reason).toBeUndefined();
    expect(frame).not.toContain(DESCRIPTION);
  });

  it('keeps the gutter and full name when the description moves below it', async () => {
    const width = getTerminalCellWidth(PRESET.label) + 3;
    for (const notReady of [[], [{ tool: 'opencode', state: 'unavailable' }]] as const) {
      const line =
        stripAnsiStyles(await frameFor(width, 40, true, { ...PRESET, notReady })).split('\n')[0] ??
        '';

      expect(line.trimEnd()).toBe(`${listRowLead('active')}${PRESET.label}`);
    }
  });

  it('paints the label accent only under the highlight', async () => {
    const originalLevel = chalk.level;
    chalk.level = 1;
    try {
      const cursored = await themedFrameFor(true);
      const plain = await themedFrameFor(false);

      expect(cursored).toContain(`\u001B[31m${listRowLead('active')}${PRESET.label}`);
      expect(plain).toContain(paint(defaultTheme.text, PRESET.label).replace('\u001B[39m', ''));
    } finally {
      chalk.level = originalLevel;
    }
  });
});
