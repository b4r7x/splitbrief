import type { SkillMeta } from './types.js';

export function matchSkillsById(
  available: readonly SkillMeta[],
  ids: Iterable<string>,
): { skills: SkillMeta[]; unresolved: string[] } {
  const byId = new Map(available.map((skill) => [skill.id, skill]));
  const skills: SkillMeta[] = [];
  const unresolved: string[] = [];
  for (const id of new Set(ids)) {
    const skill = byId.get(id);
    if (skill === undefined) unresolved.push(id);
    else skills.push(skill);
  }
  return { skills, unresolved };
}
