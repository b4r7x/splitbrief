import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { formatContextLength } from '../../../core/formatting.js';
import { CLI_TOOL_CATALOG, CLI_TOOL_IDS } from '../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import {
  parseAntigravityModelCatalog,
  parseCopilotHelpConfigCatalog,
  parseCursorNativeModelCatalog,
} from '../../../engine/runners/cli-tools/probe/native-catalog/listing.js';
import {
  parseKiloNativeModelCatalog,
  parseOpenCodeNativeModelCatalog,
} from '../../../engine/runners/cli-tools/probe/native-catalog/opencode.js';
import { parseCodexNativeModelCatalog } from '../../../engine/runners/cli-tools/probe/native-catalog/codex.js';
import { parseCommandCodeNativeModelCatalog } from '../../../engine/runners/cli-tools/probe/native-catalog/command-code.js';
import { nativeCliCatalogToDetectedModels } from '../../../engine/runners/cli-tools/probe/native-catalog/entries.js';
import type { NativeCliModelCatalog } from '../../../engine/runners/cli-tools/probe/native-catalog/entries.js';
import { glyph } from '../../../lib/glyphs.js';
import {
  ELLIPSIS,
  truncateTerminalDisplayTextStart,
} from '../../../utils/display-text/truncate.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { buildRightModels } from './catalog.js';
import { assemblePickerDescriptors, buildPickerOptions, type PickerOption } from './options.js';
import type { ModelOption } from './recency.js';
import { AUTO_ROW_METADATA, buildRightRows } from './rows.js';
import type { RightRow } from './types.js';
import { planModelRows, type ModelRowPlan, type PlannedModelRow } from './row-plan.js';
import { formatModelName } from '../../../core/providers/model-display.js';
import type { ModelCacheAccessor } from '../../../engine/providers/model/runtime-snapshot.js';
import { planListRows, type ListLine } from '../../../components/list-row/plan.js';
import { rowPlansFor } from '../picker/row-plans.js';
import { isExpandableRow } from '../right-column/policy.js';
import { modelRowMarks, modelRowModel } from '../tool-row.js';

const FIXTURES = join(import.meta.dirname, '../../../../testing/fixtures');

/** The Models column's row width at 120, 80 and 60 terminal columns: the widths the gallery draws. */
const ROW_WIDTHS = [47, 31, 21] as const;

/**
 * Every Models row width from 40 to 160 columns, in one pane or two: one pane gives 30 to 134
 * cells, and two panes open only where the tool column holds its widest row, 21 cells or more.
 */
const SWEPT_WIDTHS = Array.from({ length: 140 }, (_, index) => 21 + index);

/** The routes a row's chevron and Enter verb are read against: none signed in. */
const AUTH = { tool: undefined, providerAuth: undefined, catalog: undefined };

/** The marks the picker draws on each row with no current model. */
const PICKER_MARKS = (row: ModelRow) => modelRowMarks(row, AUTH, undefined);

/** Every row's marks taken as blank: the room each name had before its own marks were planned. */
const BLANK_MARKS = () => ({ trailing: ' ', checked: false });

type Listing = readonly [path: string, parse: (stdout: string) => NativeCliModelCatalog | null];

const CAPTURES = {
  opencode: ['opencode/api-model-full.json', parseOpenCodeNativeModelCatalog],
  'kilo-code': ['kilo/models-verbose.txt', parseKiloNativeModelCatalog],
  cursor: ['cursor/list-models-2026.09.18.txt', parseCursorNativeModelCatalog],
  codex: ['codex/debug-models-0.155.1.json', parseCodexNativeModelCatalog],
  copilot: ['copilot/help-config-1.0.83.txt', parseCopilotHelpConfigCatalog],
  antigravity: ['antigravity/models.txt', parseAntigravityModelCatalog],
} as const satisfies Record<string, Listing>;

/** Every listing a picker frame of the gallery reads: the captures above and the four only they read. */
const PICKER_LISTINGS: readonly (readonly [CliToolId, Listing])[] = [
  ['opencode', CAPTURES.opencode],
  ['kilo-code', CAPTURES['kilo-code']],
  ['cursor', CAPTURES.cursor],
  ['codex', CAPTURES.codex],
  ['copilot', CAPTURES.copilot],
  ['antigravity', CAPTURES.antigravity],
  ['cursor', ['cursor/list-models-2026.10.22.txt', parseCursorNativeModelCatalog]],
  ['command-code', ['command-code/list-models-1.62.1.txt', parseCommandCodeNativeModelCatalog]],
  [
    'command-code',
    [
      'command-code/list-models-1.88.5.txt',
      (stdout) =>
        parseCommandCodeNativeModelCatalog(stdout, [
          readFileSync(join(FIXTURES, 'command-code/model-catalog-cache-1.88.5.json'), 'utf8'),
        ]),
    ],
  ],
  ['antigravity', ['../visual/fixtures/antigravity-models.txt', parseAntigravityModelCatalog]],
];

/** The rows the picker builds from a tool's own captured listing, as the gallery feeds it. */
function capturedRows(toolId: keyof typeof CAPTURES): RightRow[] {
  return listingRows(toolId, CAPTURES[toolId]);
}

function listingRows(toolId: CliToolId, [path, parse]: Listing): RightRow[] {
  const catalog = parse(readFileSync(join(FIXTURES, path), 'utf8'));
  if (catalog === null) throw new Error(`${path} did not parse`);
  const cache = makeModelCacheAccessor({
    providerModels: { [toolId]: nativeCliCatalogToDetectedModels(catalog) },
  });
  return pickerRows(toolId, cache);
}

function plannerOption(toolId: CliToolId): PickerOption {
  const item = buildPickerOptions(
    'planner',
    [{ kind: 'cli', descriptor: CLI_TOOL_CATALOG[toolId] }],
    { cliTools: [cliDetectionFor('ready', toolId)], providers: [], providerOutcomes: [] },
    undefined,
  ).find((option) => option.id === toolId);
  if (item === undefined) throw new Error(`no planner option for ${toolId}`);
  return item;
}

/** The rows the picker builds for a tool from what the cache holds, or from its own table. */
function pickerRows(toolId: CliToolId, cache?: ModelCacheAccessor): RightRow[] {
  const models = buildRightModels({
    role: 'planner',
    customModels: [],
    currentItem: plannerOption(toolId),
    ...(cache === undefined ? {} : { cache }),
  });
  return buildRightRows({
    models,
    expandedModelId: null,
    providerAuth: undefined,
    catalog: undefined,
    tool: undefined,
    catalogLane: 'ready',
    persistedModel: undefined,
    customModels: [],
    browseCatalog: false,
  });
}

function modelIds(rows: readonly RightRow[]): string[] {
  return rows.flatMap((row) => (row.kind === 'model' ? [row.model.id] : []));
}

type ModelRow = Extract<RightRow, { kind: 'model' }>;

function modelRows(rows: readonly RightRow[]): ModelRow[] {
  return rows.flatMap((row) => (row.kind === 'model' ? [row] : []));
}

/** The route one provider serves `deepseek-v4.1-flash` on. */
function deepSeekRoute(prefix: string) {
  return { fullId: `${prefix}/deepseek-v4.1-flash`, providerPrefix: prefix, tag: prefix };
}

/**
 * The spellings a row's name is built from: its own, the vendor a gateway prepends shed, and a
 * twin's, which adds the id the provider gives it.
 */
function namesOf(model: ModelOption): string[] {
  return [model.displayName, formatModelName(model.id), model.id]
    .filter((name): name is string => name !== undefined)
    .flatMap((name) => [name, name.replace(/^[^:()]{1,24}: /, '')])
    .flatMap((name) => [name, `${name}${SOFT_SEP}${model.id.split('/').at(-1)}`]);
}

/**
 * A cut keeps whole words. Telling rows apart outranks them: a head is cut inside a word only
 * where its whole words read like another row's, or where not even its first word fits, and a
 * name is cut at both sides only where its end, cut to the same cells, reads like another row's.
 */
function cutsBetweenWords(label: string, model: ModelOption, rows: readonly ModelRow[]): boolean {
  if (!label.endsWith(ELLIPSIS)) return true;
  if (label.startsWith(ELLIPSIS)) {
    const cells = getTerminalCellWidth(label);
    const kept = label.slice(ELLIPSIS.length, -ELLIPSIS.length);
    const endOf = (name: string) => truncateTerminalDisplayTextStart(name, cells);
    return namesOf(model).some(
      (name) =>
        name.includes(kept) &&
        rows.some(
          (other) =>
            other.model.id !== model.id &&
            namesOf(other.model).some((otherName) => endOf(otherName) === endOf(name)),
        ),
    );
  }
  const head = label.slice(0, -ELLIPSIS.length);
  const wholeWords = namesOf(model).some(
    (name) => name.startsWith(head) && /^[\s:(/-]/.test(name.slice(head.length)),
  );
  const wordHead = head.replace(/[^\s:(/-]*$/, '').replace(/[\s:(/-]+$/, '');
  const sharedWordHead = rows.some(
    (other) =>
      other.model.id !== model.id && namesOf(other.model).some((name) => name.startsWith(wordHead)),
  );
  return wholeWords || sharedWordHead;
}

interface DrawnRow {
  readonly width: number;
  readonly current: string | undefined;
  readonly row: ModelRow;
  readonly planned: PlannedModelRow;
  readonly line: ListLine | undefined;
}

interface PlanAt {
  readonly width: number;
  readonly current: string | undefined;
  readonly plan: ModelRowPlan;
}

/**
 * Each model row as the Models column plans and draws it at every swept width, with no current
 * model and with each row as the current one. A row that draws its chevron draws a mark with or
 * without the check, so only a current row with no chevron asks for another plan.
 */
function drawAcrossWidths(
  toolId: CliToolId,
  rows: RightRow[],
): { drawn: DrawnRow[]; plans: PlanAt[] } {
  const item = plannerOption(toolId);
  const models = modelRows(rows);
  const drawn: DrawnRow[] = [];
  const plans: PlanAt[] = [];
  for (const width of SWEPT_WIDTHS) {
    const planAt = (currentModel: string | undefined) =>
      rowPlansFor(
        { items: [item], rightRows: rows, currentItem: item, currentModel },
        AUTH,
      ).rowPlanAt(width);
    const draw = (plan: ModelRowPlan, current: string | undefined, row: ModelRow) => {
      const planned = plan.rows.get(row.model.id);
      if (planned === undefined || planned.path) return;
      const model = modelRowModel({
        row,
        isCursor: false,
        currentModel: current,
        auth: AUTH,
        plan,
      });
      const [line] = planListRows([model], { width, end: false });
      drawn.push({ width, current, row, planned, line });
    };
    const unchecked = planAt(undefined);
    plans.push({ width, current: undefined, plan: unchecked });
    for (const row of models) draw(unchecked, undefined, row);
    for (const row of models) {
      if (isExpandableRow(row, AUTH)) {
        draw(unchecked, row.model.id, row);
        continue;
      }
      const checked = planAt(row.model.id);
      plans.push({ width, current: row.model.id, plan: checked });
      for (const other of models) {
        const id = other.model.id;
        if (other === row || !isDeepStrictEqual(checked.rows.get(id), unchecked.rows.get(id))) {
          draw(checked, row.model.id, other);
        }
      }
    }
  }
  return { drawn, plans };
}

/** Every model list a picker frame of the gallery draws: each listing, and each tool's own table. */
const SWEPT_LISTS = [
  ...PICKER_LISTINGS.map(([toolId, listing]) => ({
    name: `${toolId} ${basename(listing[0])}`,
    toolId,
    rows: () => listingRows(toolId, listing),
  })),
  ...CLI_TOOL_IDS.map((toolId) => ({
    name: `${toolId} own table`,
    toolId,
    rows: () => pickerRows(toolId),
  })),
];

const sweeps = new Map<string, { rows: ModelRow[]; drawn: DrawnRow[]; plans: PlanAt[] }>();

function sweepOf(list: (typeof SWEPT_LISTS)[number]) {
  const known = sweeps.get(list.name);
  if (known !== undefined) return known;
  const rows = list.rows();
  const sweep = { rows: modelRows(rows), ...drawAcrossWidths(list.toolId, rows) };
  sweeps.set(list.name, sweep);
  return sweep;
}

describe('planModelRows on the captured listings', () => {
  it('keeps the DeepSeek family visible beside the id that distinguishes its rows', () => {
    const rows: RightRow[] = [
      { id: 'deepseek/deepseek-flash', contextLength: 1_000_000 },
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        contextLength: 1_000_000,
        variants: [deepSeekRoute('opencode-go'), deepSeekRoute('ollama-cloud')],
      },
    ].map((model) => ({
      kind: 'model',
      model: { ...model, displayName: 'DeepSeek V4.1 Flash' },
      provenance: 'Detected',
      section: '',
      expanded: false,
    }));
    const labelsAt = (width: number) =>
      [
        ...planModelRows({
          rows,
          width,
          providerId: 'opencode',
          marks: PICKER_MARKS,
        }).rows.values(),
      ].map((row) => row.label);
    for (const width of [56, 47]) {
      const labels = labelsAt(width);
      expect(labels.every((label) => label.startsWith('DeepSeek V4.1 Flash'))).toBe(true);
      expect(new Set(labels).size).toBe(2);
    }
    // Too narrow for the family beside the id: the id stays, and no cut opens on the separator.
    expect(labelsAt(31)).toEqual([
      `${ELLIPSIS}Flash · deepseek-flash`,
      `${ELLIPSIS}deepseek-v4.1-flash`,
    ]);
  });

  it.each(['opencode', 'kilo-code', 'cursor', 'codex', 'copilot', 'antigravity'] as const)(
    'leaves no two %s rows reading alike at any width',
    (toolId) => {
      const rows = capturedRows(toolId);
      for (const width of ROW_WIDTHS) {
        const plan = planModelRows({ rows, width, providerId: undefined, marks: PICKER_MARKS });
        const labels = modelIds(rows).map((id) => plan.rows.get(id)?.label);
        const repeated = labels.filter((label, index) => labels.indexOf(label) !== index);
        expect({ width, repeated }).toEqual({ width, repeated: [] });
      }
    },
  );

  it('keeps the part that differs when three Kilo free routes share every word but one', () => {
    const rows = capturedRows('kilo-code');
    const ling = [
      'kilo/inclusionai/ling-3.0-flash-fin:free',
      'kilo/inclusionai/ling-3.0-flash-sante:free',
      'kilo/inclusionai/ling-3.0-flash-vl:free',
    ];
    const at = (width: number) => {
      const plan = planModelRows({ rows, width, providerId: undefined, marks: PICKER_MARKS });
      return ling.map((id) => plan.rows.get(id)?.label);
    };

    expect(at(47)).toEqual([
      'Ling 3.0 Flash Fin (free)',
      'Ling 3.0 Flash Sante (free)',
      'Ling 3.0 Flash VL (free)',
    ]);
    for (const width of [31, 21]) {
      const labels = at(width);
      expect(new Set(labels).size).toBe(3);
      expect(labels.map((label) => /Fin|Sant|VL/.exec(label ?? '')?.[0])).toEqual([
        'Fin',
        'Sant',
        'VL',
      ]);
    }
  });

  it.each(['opencode', 'kilo-code', 'cursor', 'codex', 'copilot', 'antigravity'] as const)(
    'cuts no %s model name inside a word',
    (toolId) => {
      const rows = modelRows(capturedRows(toolId));
      for (const width of ROW_WIDTHS) {
        const plan = planModelRows({ rows, width, providerId: undefined, marks: PICKER_MARKS });
        for (const { model } of rows) {
          const label = plan.rows.get(model.id)?.label ?? '';
          expect({ width, label, wholeWords: cutsBetweenWords(label, model, rows) }).toEqual({
            width,
            label,
            wholeWords: true,
          });
        }
      }
    },
  );

  it('cuts inside a word only where every whole-word form reads like another row', () => {
    const plan = planModelRows({
      rows: capturedRows('kilo-code'),
      width: 21,
      providerId: undefined,
      marks: PICKER_MARKS,
    });
    const labels = [...plan.rows.values()].map((row) => row.label);

    // A row with a chevron keeps 13 cells for its name. `…(free)` would be every free route,
    // `Nemotron 3.5…` is both Nemotron models, and `…Safety (free)` needs 14 cells.
    expect(labels).toContain(`${ELLIPSIS}afety (free)`);
    expect(labels).toContain(`${ELLIPSIS}tning (free)`);
    expect(labels).not.toContain(`Nemotron 3.5${ELLIPSIS}`);
    expect(labels).not.toContain(`${ELLIPSIS}(free)`);
  });

  it('names a model family by its whole words where a word would not fit', () => {
    const plan = planModelRows({
      rows: capturedRows('antigravity'),
      width: 21,
      providerId: undefined,
      marks: PICKER_MARKS,
    });
    const labels = [...plan.rows.values()].map((row) => row.label);

    expect(labels).toContain(`Gemini 3.8${ELLIPSIS}`);
    expect(labels.some((label) => label.includes(`Fla${ELLIPSIS}`))).toBe(false);
  });

  it('gives up the leading words of a cut another name also starts with', () => {
    const rows = capturedRows('copilot');
    const plan = planModelRows({ rows, width: 21, providerId: undefined, marks: PICKER_MARKS });

    expect(plan.rows.get('claude-fable-5.1')?.label).toBe('…Fable 5.1');
    // `Claude Fable 5` needs 14 of the 13 cells a row with a chevron keeps for its name.
    expect(plan.rows.get('claude-fable-5')?.label).toBe('…Fable 5');
    expect(plan.rows.get('claude-sonnet-4.6')?.label).toBe('…Sonnet 4.6');
  });

  it('tells apart names that differ farther from either end than the room holds, with a chevron or none', () => {
    const rows: RightRow[] = [
      { id: 'opencode-go/muse-spark-1.3-contributor', displayName: 'Muse Spark 1.3 Contributor' },
      { id: 'opencode-go/muse-spark-1.2-contributor', displayName: 'Muse Spark 1.2 Contributor' },
      { id: 'opencode/muse-spark-1.3-contributor-free', displayName: 'Muse Spark 1.3 Free' },
      { id: 'opencode/muse-spark-1.2-contributor-free', displayName: 'Muse Spark 1.2 Free' },
    ].map((model) => ({
      kind: 'model',
      model,
      provenance: 'Detected',
      section: '',
      expanded: false,
    }));
    const alike: string[] = [];
    for (const trailing of [' ', glyph('disclosureClosed')]) {
      for (let width = 19; width <= 40; width++) {
        const plan = planModelRows({
          rows,
          width,
          providerId: 'opencode',
          marks: () => ({ trailing, checked: false }),
        });
        const labels = [...plan.rows.values()].map((row) => row.label);
        if (new Set(labels).size < labels.length) alike.push(`${width} ${trailing}: ${labels}`);
      }
    }
    expect(alike).toEqual([]);
  });

  it('tells two models apart by id where the listing names them alike', () => {
    const rows = capturedRows('opencode');
    const plan = planModelRows({ rows, width: 47, providerId: undefined, marks: PICKER_MARKS });

    expect(plan.rows.get('ollama-cloud/kimi-k3')?.label).toBe('Kimi K3 · kimi-k3');
    expect(plan.rows.get('kimi-code-plan-global/k3')?.label).toBe('Kimi K3 · k3');
  });

  it.each(['opencode', 'kilo-code', 'cursor', 'codex'] as const)(
    'gives every %s row the size column or none of them, at each width',
    (toolId) => {
      const rows = capturedRows(toolId).flatMap((row) =>
        row.kind === 'model' && row.model.contextLength !== undefined ? [row] : [],
      );
      for (const width of ROW_WIDTHS) {
        const plan = planModelRows({ rows, width, providerId: undefined, marks: PICKER_MARKS });
        const shown = rows.map((row) =>
          (plan.rows.get(row.model.id)?.metadata ?? '').includes(
            formatContextLength(row.model.contextLength),
          ),
        );
        expect({ width, mixed: new Set(shown).size > 1 }).toEqual({ width, mixed: false });
      }
    },
  );

  it.each(SWEPT_LISTS)(
    'draws every $name model name as planned, whole or cut between words, checked or not, at every width',
    (list) => {
      const { rows, drawn } = sweepOf(list);
      const recut = drawn.flatMap(({ width, current, row, planned, line }) => {
        const value = line?.trailingParts?.[0]?.text ?? '';
        const asPlanned =
          line?.name === planned.label &&
          (planned.metadata === undefined || value === planned.metadata);
        return asPlanned && cutsBetweenWords(line.name, row.model, rows)
          ? []
          : [`${width} ${current ?? '-'} ${row.model.id}: ${line?.name}  ${value}`];
      });
      expect(recut).toEqual([]);
    },
  );

  it.each(SWEPT_LISTS)(
    'leaves no two $name rows reading alike, checked or not, at every width',
    (list) => {
      const alike = sweepOf(list).plans.flatMap(({ width, current, plan }) => {
        const labels = [...plan.rows.values()].map((row) => row.label);
        const repeated = labels.filter((label, index) => labels.indexOf(label) !== index);
        return repeated.length === 0 ? [] : [`${width} ${current ?? '-'}: ${repeated.join(', ')}`];
      });
      expect(alike).toEqual([]);
    },
  );

  it.each(SWEPT_LISTS)(
    'cuts no $name model name its row has the room to draw whole, checked or not, at every width',
    (list) => {
      const item = plannerOption(list.toolId);
      const rightRows = list.rows();
      const whole = rowPlansFor(
        { items: [item], rightRows, currentItem: item, currentModel: undefined },
        AUTH,
      ).rowPlanAt(1000);
      const cutToFit = sweepOf(list).drawn.flatMap(({ width, current, row, line }) => {
        if (line === undefined || !line.name.includes(ELLIPSIS)) return [];
        // A cut name is drawn from the whole name, or from it with the vendor a gateway prepends shed.
        const label = whole.rows.get(row.model.id)?.label ?? '';
        const shed = label.replace(/^[^:()]{1,24}: /, '');
        const name = line.name.startsWith(label.slice(0, label.length - shed.length))
          ? label
          : shed;
        const room = getTerminalCellWidth(line.name) + width - line.cells;
        return getTerminalCellWidth(name) > room
          ? []
          : [`${width} ${current ?? '-'} ${row.model.id}: ${line.name} in ${room} cells`];
      });
      expect(cutToFit).toEqual([]);
    },
  );

  it.each(SWEPT_LISTS)(
    'keeps beside every $name row the metadata it shows with the marks blank, checked or not, at every width',
    (list) => {
      const rows = list.rows();
      const blankAt = new Map<number, ModelRowPlan>();
      const changed = sweepOf(list).plans.flatMap(({ width, current, plan }) => {
        const blank =
          blankAt.get(width) ??
          planModelRows({ rows, width, providerId: list.toolId, marks: BLANK_MARKS });
        blankAt.set(width, blank);
        return [...plan.rows].flatMap(([id, { metadata }]) => {
          const before = blank.rows.get(id)?.metadata;
          return metadata === before
            ? []
            : [`${width} ${current ?? '-'} ${id}: ${metadata ?? '-'}, blank ${before ?? '-'}`];
        });
      });
      expect(changed).toEqual([]);
    },
  );

  // At 28 cells the checked `GPT-OSS 120B (Medium)` keeps 20 cells and `Claude Fable 5.1` beside
  // `no ZDR` keeps 14: no set of cells gives either its 15-cell floor, so neither costs the automatic
  // row its prose.
  const GPT_OSS = {
    currentModel: 'gpt-oss-120b-medium',
    id: 'gpt-oss-120b-medium',
    row: { label: `GPT-OSS 120B${ELLIPSIS}`, metadata: undefined, path: false },
  };
  const FABLE = {
    currentModel: undefined,
    id: 'claude-fable-5-1-low',
    row: { label: `${ELLIPSIS}Fable 5.1`, metadata: 'no ZDR', path: false },
  };
  it.each([
    { name: 'antigravity models.txt', ...GPT_OSS },
    { name: 'antigravity antigravity-models.txt', ...GPT_OSS },
    { name: 'cursor list-models-2026.09.18.txt', ...FABLE },
    { name: 'cursor list-models-2026.10.22.txt', ...FABLE },
  ])(
    'keeps the prose of the automatic $name row beside $id, whose name no rung gives its floor',
    ({ name, currentModel, id, row }) => {
      const list = SWEPT_LISTS.find((swept) => swept.name === name);
      if (list === undefined) throw new Error(`no swept list ${name}`);
      const item = plannerOption(list.toolId);
      const plan = rowPlansFor(
        { items: [item], rightRows: list.rows(), currentItem: item, currentModel },
        AUTH,
      ).rowPlanAt(28);

      expect(plan.rows.get(id)).toEqual(row);
      expect(plan.rows.get('auto')).toEqual({
        label: 'auto',
        metadata: AUTO_ROW_METADATA,
        path: false,
      });
    },
  );

  it('plans every twin as it plans it alone beside a row whose name no rung gives its floor, at every width', () => {
    const twins: RightRow[] = [
      { id: 'deepseek/deepseek-flash' },
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        variants: [deepSeekRoute('opencode-go'), deepSeekRoute('ollama-cloud')],
      },
    ].map((model) => ({
      kind: 'model',
      model: { ...model, displayName: 'DeepSeek V4.1 Flash', detail: 'Fast general model' },
      provenance: 'Detected',
      section: '',
      expanded: false,
    }));
    // Cut anywhere short of its end, the name keeps `Nova…`: the parenthesis it opened goes whole.
    const nova: RightRow = {
      kind: 'model',
      model: { id: 'opencode/nova', displayName: 'Nova (preview build for internal evaluation)' },
      provenance: 'Detected',
      section: '',
      expanded: false,
    };
    const changed = SWEPT_WIDTHS.flatMap((width) => {
      const planOf = (rows: RightRow[]) =>
        planModelRows({ rows, width, providerId: 'opencode', marks: PICKER_MARKS }).rows;
      const alone = planOf(twins);
      const beside = planOf([...twins, nova]);
      return [...alone].flatMap(([id, row]) =>
        isDeepStrictEqual(beside.get(id), row)
          ? []
          : [`${width} ${id}: ${beside.get(id)?.label}  ${beside.get(id)?.metadata ?? '-'}`],
      );
    });

    expect(changed).toEqual([]);
  });

  it('keeps only the tags where no set of cells leaves a twin its model and every richer one cuts a name under its floor', () => {
    const rows: RightRow[] = [
      {
        id: 'deepseek/deepseek-flash',
        detail: 'Fast general model',
        catalogModelId: 'deepseek-flash-0905',
      },
      {
        id: 'opencode-go/deepseek-v4.1-flash',
        variants: [deepSeekRoute('opencode-go'), deepSeekRoute('ollama-cloud')],
      },
    ].map((model) => ({
      kind: 'model',
      model: { ...model, displayName: 'DeepSeek V4.1 Flash' },
      provenance: 'Detected',
      section: '',
      expanded: false,
    }));
    const plan = planModelRows({ rows, width: 30, providerId: 'opencode', marks: PICKER_MARKS });

    expect([...plan.rows.values()]).toEqual([
      { label: `${ELLIPSIS}Flash · deepseek-flash`, metadata: undefined, path: false },
      { label: `${ELLIPSIS}deepseek-v4.1-flash`, metadata: undefined, path: false },
    ]);
  });

  it('spells a nameless custom id through its provider catalogue label', () => {
    const row: RightRow = {
      kind: 'model',
      model: { id: 'claude-opus-5-5' },
      provenance: 'Custom',
      section: '',
      expanded: false,
    };
    const plan = planModelRows({
      rows: [row],
      width: 60,
      providerId: 'claude-code',
      marks: PICKER_MARKS,
    });

    expect(plan.rows.get('claude-opus-5-5')?.label).toBe('Opus 5.5');
  });

  it('leaves the alias its name and gives a custom full id beside it its own id', () => {
    const item = buildPickerOptions(
      'planner',
      assemblePickerDescriptors(),
      { cliTools: [cliDetectionFor('ready', 'claude-code')], providers: [], providerOutcomes: [] },
      undefined,
    ).find((option) => option.id === 'claude-code');
    const customModels = ['claude-opus-5-5'];
    const models = buildRightModels({ role: 'planner', customModels, currentItem: item });
    const rows = buildRightRows({
      models,
      expandedModelId: null,
      providerAuth: undefined,
      catalog: undefined,
      tool: undefined,
      catalogLane: 'ready',
      persistedModel: 'claude-opus-5-5',
      customModels,
      browseCatalog: false,
    });

    for (const width of ROW_WIDTHS.slice(0, 2)) {
      const plan = planModelRows({ rows, width, providerId: 'claude-code', marks: PICKER_MARKS });
      expect({
        width,
        alias: plan.rows.get('opus')?.label,
        custom: plan.rows.get('claude-opus-5-5')?.label,
      }).toEqual({ width, alias: 'Opus 5.5', custom: 'claude-opus-5-5' });
    }
  });
});
