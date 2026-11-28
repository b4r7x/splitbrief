import { expectTypeOf, it } from 'vitest';
import type { createRunSkills } from './skills-context.js';

it('a skills update requires the caller to specify its trigger', () => {
  type Update = Awaited<ReturnType<typeof createRunSkills>>['update'];
  expectTypeOf<Parameters<Update>['length']>().toEqualTypeOf<3>();
});
