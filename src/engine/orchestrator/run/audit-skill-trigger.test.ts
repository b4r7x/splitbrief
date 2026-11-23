import { expectTypeOf, it } from 'vitest';
import type { createRunSkills } from './skills-context.js';

it('audit f3-G2: a skills update requires the caller to specify its trigger', () => {
  type Update = Awaited<ReturnType<typeof createRunSkills>>['update'];
  expectTypeOf<Parameters<Update>['length']>().toEqualTypeOf<3>();
});
