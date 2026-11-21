import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');

function readDoc(path: string): string {
  return readFileSync(join(root, path), 'utf8');
}

it('shows the retry choices in the recovery diagram', () => {
  const guide = readDoc('docs/APPROVAL-AND-RECOVERY.md');
  const retry = guide.match(/^\s+\w+ -->\|retry-same-worker\| (\w+)\{/m)?.[1];
  const branches = guide.split('\n').filter((line) => line.trimStart().startsWith(`${retry} -->`));

  expect(branches).toEqual([
    expect.stringMatching(/Parked BUILD.*Keep (?:its )?files and attempt number/i),
    expect.stringMatching(/Reset and rerun the brief/i),
    expect.stringMatching(/PLAN or REVIEW without a brief.*Retry the recorded step/i),
  ]);
});

it.each([
  ['docs/USAGE-EXAMPLES.md', 'retry'],
  ['docs/FEATURES.md', 'retry-same-worker'],
  ['docs/WORKFLOW.md', 'retry-same-worker'],
])('documents the retry choices in %s', (path, action) => {
  const row = readDoc(path)
    .split('\n')
    .find((line) => line.startsWith(`| \`${action}\` |`));

  expect(row).toMatch(/parked BUILD.*keeps (?:its )?files and attempt number/i);
  expect(row).toMatch(/reset and rerun the matching brief/i);
  expect(row).toMatch(/retries the recorded PLAN or REVIEW step when the halt has no brief/i);
});

it('documents validation failure as the sole action from validation to escalation', () => {
  const workflow = readDoc('docs/WORKFLOW.md');
  const rows = workflow.match(/^\| `validating-task` \| `[^`]+` \| `escalating` \|.*$/gm);

  expect(rows).toEqual([
    '| `validating-task` | `VALIDATION_FAIL` | `escalating` | Keeps `attempt`. Every red goes to the consult |',
  ]);
  expect(workflow).toContain('the old `escalate`, `hint_failed` and `task_scope_widened` events');
});

it('shows planner availability and its optional reason in the interface example', () => {
  const guide = readDoc('docs/PLANNERS-AND-IMPLEMENTERS.md');
  const example = guide.match(/^interface Planner extends RunnerRuntime \{.*?^\}/ms)?.[0];

  expect(example).toContain('isAvailable()');
  expect(example).toContain('unavailabilityReason?(): string | undefined');
  expect(example).not.toContain('getVersion');
});

it('lists the availability callback in the planner factory instructions', () => {
  const guide = readDoc('docs/PLANNERS-AND-IMPLEMENTERS.md');
  const instructions = guide.match(/calls `createPlannerBase\(\)` with:.*?(?=^3\. )/ms)?.[0];

  expect(instructions).toContain('`isAvailable`');
  expect(instructions).not.toContain('getVersion');
});

it.each([
  ['ordinary-file guidance', '[`suggestedFiles()`](./scripts/skill-blocks.ts)'],
  ['protected-write confirmation', '[`PROTECTED_PATHS_TEXT`](./src/core/pipeline-spec/scope.ts)'],
])('links contributors to the current source of %s', (_rule, source) => {
  const row = readDoc('CONTRIBUTING.md')
    .split('\n')
    .find((line) => line.startsWith('| Ordinary files as guidance; protected confirmation |'));

  expect(row).toContain(source);
  expect(row).not.toContain('SCOPE_RULE');
});

it('distinguishes retry wording from the consult loop in Concepts', () => {
  const concepts = readDoc('docs/CONCEPTS.md');
  const paragraph = concepts.split('\n').find((line) => line.includes('**pipeline spec**'));

  expect(paragraph).toContain('retry wording');
  expect(paragraph).toContain('[consult and retry loop]');
  expect(paragraph).toContain('test check narrowing rule');
  expect(paragraph).toContain('baseline rule');
});

it('identifies the owners of retry wording and execution in Layers', () => {
  const layers = readDoc('docs/LAYERS.md');
  const rules = layers.split('\n').find((line) => line.startsWith('- `core/pipeline-spec/`'));

  expect(rules).toContain('retry wording');
  expect(rules).toContain('test check narrowing rule');
  expect(rules).toContain('baseline rule');
  expect(layers).toContain('[`runLadder()`](../src/engine/orchestrator/escalation/ladder.ts)');
});
