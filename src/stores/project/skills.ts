import { createStore, storeBase } from '../create.js';
import type { SkillMeta } from '../../core/skills/types.js';

interface SkillsState {
  available: SkillMeta[];
  selected: Set<string>;
  selectionSource: 'default' | 'explicit';
  selectionRevision: number;
}

const initial = (): SkillsState => ({
  available: [],
  selected: new Set(),
  selectionSource: 'default',
  selectionRevision: 0,
});

const store = createStore<SkillsState>(initial);

function cloneSkill(skill: SkillMeta): SkillMeta {
  return { ...skill };
}

function setAvailable(available: SkillMeta[]) {
  store.set((s) => ({ ...s, available: available.map(cloneSkill) }));
}

function restoreSelected(ids: readonly string[]) {
  store.set((s) => ({ ...s, selected: new Set(ids), selectionSource: 'default' }));
}

function setSelected(ids: Set<string>) {
  store.set((s) => ({
    ...s,
    selected: new Set(ids),
    selectionSource: 'explicit',
    selectionRevision: s.selectionRevision + 1,
  }));
}

function toggleSelected(id: string) {
  const selected = new Set(store.get().selected);
  if (!selected.delete(id)) selected.add(id);
  setSelected(selected);
}

function selectedForRun(
  { available, selected, selectionSource }: SkillsState,
  entry: 'start' | 'continue',
): { ids: string[] } | undefined {
  if (selectionSource === 'explicit') return { ids: [...selected] };
  if (entry === 'continue') return undefined;
  const ids = available.filter((skill) => selected.has(skill.id)).map((skill) => skill.id);
  return ids.length === 0 ? undefined : { ids };
}

export const skillsStore = {
  ...storeBase(store),
  setAvailable,
  restoreSelected,
  setSelected,
  toggleSelected,
  selectedForRun,
};
