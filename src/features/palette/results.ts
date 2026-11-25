import { fuzzyMatch, fuzzyMatchExtended } from './fuzzy-match.js';
import { COMMAND_CATEGORIES } from '../../core/runtime/commands/types.js';
import type { CommandCategory } from '../../core/runtime/commands/types.js';
import type { ShortcutId } from '../../core/keybindings/registry.js';

export type CategorizedPaletteSource = 'command';
export type PaletteSource = CategorizedPaletteSource | 'task' | 'session' | 'custom' | 'skill';

export type PaletteAction =
  | { kind: 'run'; run: () => void | Promise<void> }
  | { kind: 'prefill'; text: string };

export interface PaletteCommandItem {
  label: string;
  description: string;
  /** The argument grammar, carried apart from the description so a row can drop it whole. */
  hint: string | null;
  shortcutId: ShortcutId | null;
  category: CommandCategory;
  action: PaletteAction;
}

/** A discovered skill with a section of its own: `⏎` attaches or detaches it. */
export type PaletteSkillItem = Omit<PaletteCommandItem, 'shortcutId' | 'category'> & {
  id: string;
  name: string;
  category: null;
};

interface PaletteCandidateBase {
  id: string;
  /** What a typed query ranks the row on: its label without a kind word such as `Skill · `. */
  name: string;
  label: string;
  description: string;
  hint: string | null;
  shortcutId: ShortcutId | null;
  action: PaletteAction;
}

// Only command rows carry a category; the discriminant lets a `category === null` check narrow a
// row to the sources that need a source-name header. A skill row is a source of its own, so it
// sections under its own header while its `Skill · <name>` label sets the shared label column.
type PaletteCandidate = PaletteCandidateBase &
  (
    | { source: CategorizedPaletteSource; category: CommandCategory }
    | { source: Exclude<PaletteSource, CategorizedPaletteSource>; category: null }
  );

export type PaletteResult = PaletteCandidate & { score: number; mruRank: number };

type PaletteItemAction = { action: () => void | Promise<void> };

export type PaletteInputs = {
  query: string;
  commandItems: PaletteCommandItem[];
  skillItems: PaletteSkillItem[];
  taskItems: Array<{ id: string; title: string } & PaletteItemAction>;
  sessionItems: Array<{ id: string; feature: string; status: string } & PaletteItemAction>;
  customItems: Array<{ id: string; label: string; description: string } & PaletteItemAction>;
  mruIds: string[];
};

type RankedPaletteResult = {
  result: PaletteResult;
  /** 0 when the typed text is a command's name, 1 another row's name, 2 a start of the name, else 3. */
  nameTier: number;
  candidateOrder: number;
};

function buildCandidates(inputs: PaletteInputs): PaletteCandidate[] {
  const candidates: PaletteCandidate[] = [];

  for (const item of inputs.commandItems) {
    candidates.push({
      id: 'command:' + item.label,
      name: item.label,
      label: item.label,
      description: item.description,
      hint: item.hint,
      source: 'command',
      category: item.category,
      shortcutId: item.shortcutId,
      action: item.action,
    });
  }

  for (const item of inputs.taskItems) {
    candidates.push({
      id: 'task:' + item.id,
      name: item.title,
      label: item.title,
      description: 'task ' + item.id,
      hint: null,
      source: 'task',
      category: null,
      shortcutId: null,
      action: { kind: 'run', run: item.action },
    });
  }

  for (const item of inputs.sessionItems) {
    candidates.push({
      id: 'session:' + item.id,
      name: item.feature,
      label: item.feature,
      description: item.status,
      hint: null,
      source: 'session',
      category: null,
      shortcutId: null,
      action: { kind: 'run', run: item.action },
    });
  }

  for (const item of inputs.customItems) {
    candidates.push({
      id: 'custom:' + item.id,
      name: item.label,
      label: item.label,
      description: item.description,
      hint: null,
      source: 'custom',
      category: null,
      shortcutId: null,
      action: { kind: 'run', run: item.action },
    });
  }

  for (const item of inputs.skillItems) {
    candidates.push({
      id: 'skill:' + item.id,
      name: item.name,
      label: item.label,
      description: item.description,
      hint: item.hint,
      source: 'skill',
      category: null,
      shortcutId: null,
      action: item.action,
    });
  }

  return candidates;
}

function getMruRank(mruIds: string[], id: string): number {
  const index = mruIds.indexOf(id);
  return index >= 0 ? index + 1 : 0;
}

function categoryOrder(result: PaletteResult): number {
  if (result.category === null) return COMMAND_CATEGORIES.length;
  return COMMAND_CATEGORIES.indexOf(result.category);
}

function compareByMru(a: RankedPaletteResult, b: RankedPaletteResult): number | null {
  const aMru = a.result.mruRank > 0;
  const bMru = b.result.mruRank > 0;

  if (aMru !== bMru) return aMru ? -1 : 1;
  if (!aMru) return null;

  if (a.result.mruRank !== b.result.mruRank) return a.result.mruRank - b.result.mruRank;
  const labelCompare = a.result.label.localeCompare(b.result.label);
  return labelCompare !== 0 ? labelCompare : a.candidateOrder - b.candidateOrder;
}

// An empty query is a browse view of the whole registry, so category order alone decides it:
// floating an MRU row out of its category would emit that category's header a second time.
function compareByCategory(a: RankedPaletteResult, b: RankedPaletteResult): number {
  const categoryCompare = categoryOrder(a.result) - categoryOrder(b.result);
  return categoryCompare !== 0 ? categoryCompare : a.candidateOrder - b.candidateOrder;
}

function typedName(text: string): string {
  return text.toLowerCase().replace(/^\//, '');
}

// `typed` holds the whole query and each of its terms, so `crew review` still names `/crew`.
function nameTier(candidate: PaletteCandidate, typed: readonly string[]): number {
  const name = typedName(candidate.name);
  let tier = 3;
  for (const text of typed) {
    if (text === name) return candidate.source === 'command' ? 0 : 1;
    if (text !== '' && name.startsWith(text)) tier = 2;
  }
  return tier;
}

function compareByScore(a: RankedPaletteResult, b: RankedPaletteResult): number {
  if (a.nameTier !== b.nameTier) return a.nameTier - b.nameTier;
  const mru = compareByMru(a, b);
  if (mru !== null) return mru;

  if (b.result.score !== a.result.score) return b.result.score - a.result.score;
  const labelCompare = a.result.label.localeCompare(b.result.label);
  return labelCompare !== 0 ? labelCompare : a.candidateOrder - b.candidateOrder;
}

function sortPaletteResults(
  results: RankedPaletteResult[],
  compare: (a: RankedPaletteResult, b: RankedPaletteResult) => number,
): PaletteResult[] {
  return [...results].sort(compare).map((ranked) => ranked.result);
}

function matchesDescriptionTerm(term: string, text: string): boolean {
  const query = term.toLowerCase();
  // A match that spans words starts at each word's first letter. Keep shorter matches too,
  // since the next word may start with a letter already matched in this word.
  const matchedLengths = new Set([0]);
  for (const word of text.toLowerCase().split(/\s+/)) {
    if (fuzzyMatch(query, word) !== null) return true;
    for (let start = query.length - 1; start >= 0; start--) {
      if (!matchedLengths.has(start) || word[0] !== query[start]) continue;
      let end = start;
      for (let index = 0; index < word.length; index++) {
        if (word[index] !== query[end]) continue;
        end++;
        if (end === query.length) return true;
        matchedLengths.add(end);
      }
    }
  }
  return false;
}

export function buildPaletteResults(inputs: PaletteInputs): PaletteResult[] {
  const candidates = buildCandidates(inputs);
  const terms = inputs.query.trim();

  if (terms === '') {
    return sortPaletteResults(
      candidates.map((candidate, candidateOrder) => ({
        result: { ...candidate, score: 0, mruRank: getMruRank(inputs.mruIds, candidate.id) },
        nameTier: 3,
        candidateOrder,
      })),
      compareByCategory,
    );
  }

  const scored: RankedPaletteResult[] = [];
  const termList = terms.split(/\s+/);
  const typed = [termList.join(' '), ...termList].map(typedName);

  for (const [candidateOrder, candidate] of candidates.entries()) {
    // The grammar is part of the target even though it is a cell of its own: typing `review`
    // still has to find `/crew`.
    const target = [candidate.label, candidate.description, candidate.hint ?? '', candidate.source]
      .filter((part) => part !== '')
      .join(' ');
    if (
      candidate.source === 'command' &&
      !termList.every(
        (term) =>
          target.toLowerCase().includes(term.toLowerCase()) ||
          fuzzyMatch(term, candidate.label) !== null ||
          matchesDescriptionTerm(term, candidate.description) ||
          (candidate.hint !== null && matchesDescriptionTerm(term, candidate.hint)),
      )
    )
      continue;
    const match = fuzzyMatchExtended(terms, target);
    if (match === null) continue;
    scored.push({
      result: {
        ...candidate,
        score: match.score,
        mruRank: getMruRank(inputs.mruIds, candidate.id),
      },
      nameTier: nameTier(candidate, typed),
      candidateOrder,
    });
  }

  // A section header marks a transition, not a group, so equal sections have to stay contiguous or
  // the same header is drawn several times. Sections lead with their best match; rows follow score.
  const sections = new Map<string, PaletteResult[]>();
  for (const result of sortPaletteResults(scored, compareByScore)) {
    const key = result.category ?? result.source;
    const section = sections.get(key);
    if (section === undefined) sections.set(key, [result]);
    else section.push(result);
  }
  return [...sections.values()].flat();
}
