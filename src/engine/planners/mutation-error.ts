import { error, matches } from '../../utils/error.js';

export const PLANNING_MUTATION_ERROR = 'planning-unexpected-mutations';

export const planningMutationError = {
  unexpectedMutations: (files: string[]) =>
    error(
      PLANNING_MUTATION_ERROR,
      `CLI planner produced unexpected filesystem mutations: ${files.join(', ')}`,
      { files },
    ),
  isUnexpectedMutations: matches(PLANNING_MUTATION_ERROR),
} as const;
