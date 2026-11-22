import { beforeEach, describe, expect, it } from 'vitest';
import { skillsStore } from './skills.js';
import type { SkillMeta } from '../../core/skills/types.js';

const skills: SkillMeta[] = [
  {
    id: 'review',
    name: 'Review',
    description: 'Review code',
    path: '/tmp/review/SKILL.md',
    scope: 'project',
  },
  {
    id: 'test',
    name: 'Test',
    description: 'Test code',
    path: '/tmp/test/SKILL.md',
    scope: 'global',
  },
];

describe('skillsStore', () => {
  beforeEach(() => {
    skillsStore.reset();
  });

  it('clones selected skill ids on ingress', () => {
    const selected = new Set(['review']);
    skillsStore.setSelected(selected);

    selected.add('test');

    expect([...skillsStore.get().selected]).toEqual(['review']);
  });

  it('toggles one id in and out of the selection', () => {
    skillsStore.setSelected(new Set(['review']));

    skillsStore.toggleSelected('test');
    expect([...skillsStore.get().selected].sort()).toEqual(['review', 'test']);

    skillsStore.toggleSelected('review');
    expect([...skillsStore.get().selected]).toEqual(['test']);
  });

  it('clones available skills on ingress and keeps confirmed IDs when discovery omits them', () => {
    skillsStore.setSelected(new Set(['review', 'missing']));
    skillsStore.setAvailable(skills);

    skills[0]!.name = 'Mutated';

    expect(skillsStore.get().available[0]?.name).toBe('Review');
    expect([...skillsStore.get().selected]).toEqual(['review', 'missing']);
  });

  it('uses saved skills for an untouched selection and keeps explicit IDs through discovery', () => {
    const selectedForRun = () => skillsStore.selectedForRun(skillsStore.get(), 'continue');
    skillsStore.restoreSelected(['review']);
    expect(selectedForRun()).toBeUndefined();
    skillsStore.setSelected(new Set(['review']));
    expect(selectedForRun()).toEqual({ ids: ['review'] });

    skillsStore.setAvailable(skills);
    skillsStore.restoreSelected(['review']);
    expect(selectedForRun()).toBeUndefined();

    skillsStore.toggleSelected('test');
    expect(selectedForRun()).toEqual({ ids: ['review', 'test'] });
    skillsStore.setAvailable([]);
    expect(selectedForRun()).toEqual({ ids: ['review', 'test'] });

    skillsStore.setAvailable(skills);
    skillsStore.restoreSelected(['review']);
    skillsStore.setSelected(new Set());
    skillsStore.setAvailable([]);
    skillsStore.setAvailable(skills);
    expect(selectedForRun()).toEqual({ ids: [] });

    skillsStore.restoreSelected(['review']);
    expect(selectedForRun()).toBeUndefined();
    skillsStore.toggleSelected('review');
    expect(selectedForRun()).toEqual({ ids: [] });
  });

  it('uses the skills shown on Home when starting a new run', () => {
    skillsStore.setAvailable(skills);
    skillsStore.restoreSelected(['review']);

    const selection = skillsStore.selectedForRun(skillsStore.get(), 'start');
    expect(selection).toEqual({ ids: ['review'] });
  });
});
