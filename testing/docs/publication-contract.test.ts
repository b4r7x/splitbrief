import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_SCREENS } from '../../src/core/navigation/types.js';
import { getShortcutsForScreen } from '../../src/core/keybindings/registry.js';

const projectRoot = join(import.meta.dirname, '../..');

const docs = {
  workflow: readFileSync(join(projectRoot, 'docs/WORKFLOW.md'), 'utf8'),
  approval: readFileSync(join(projectRoot, 'docs/APPROVAL-AND-RECOVERY.md'), 'utf8'),
  taskContract: readFileSync(join(projectRoot, 'docs/TASK-CONTRACT.md'), 'utf8'),

  cli: readFileSync(join(projectRoot, 'docs/CLI-REFERENCE.md'), 'utf8'),
  stores: readFileSync(join(projectRoot, 'docs/STORES-AND-UI.md'), 'utf8'),
  planners: readFileSync(join(projectRoot, 'docs/PLANNERS-AND-IMPLEMENTERS.md'), 'utf8'),
  testing: readFileSync(join(projectRoot, 'docs/TESTING.md'), 'utf8'),
  configuration: readFileSync(join(projectRoot, 'docs/CONFIGURATION.md'), 'utf8'),
  howItWorks: readFileSync(join(projectRoot, 'docs/HOW-IT-WORKS.md'), 'utf8'),
  troubleshooting: readFileSync(join(projectRoot, 'docs/TROUBLESHOOTING.md'), 'utf8'),
} as const;

const claims = [
  ['workflow-v5-state', 'workflow', 'stateVersion: 5'],
  [
    'task-contract-plan-check-admission',
    'taskContract',
    'A Task Brief may enter implementation only when the plan it was compiled from passed `checkPlan`, and the context fit when a Prompt budget is set.',
  ],
  [
    'task-contract-failed-plan-not-applied',
    'taskContract',
    'A plan that fails `checkPlan` never reaches the plan card, and an edited `plan.json` that fails its checks is not applied.',
  ],
  [
    'task-contract-no-check-override',
    'taskContract',
    'Approving the plan card never overrides a failed check.',
  ],
  [
    'task-contract-plan-artifact',
    'taskContract',
    'the checked plan is written to the session folder as `plan.json`',
  ],
  [
    'cli-headless-recovery-exit',
    'cli',
    'The command fails with exit code 1 for **every** pending recovery status',
  ],
  [
    'stores-review-store',
    'stores',
    '`reviewStore` is the UI projection store for the review surface.',
  ],
  [
    'stores-sidebar-breakpoint',
    'stores',
    'The sidebar rule is exact: it renders iff `sidebarVisible` and `cols > 120`',
  ],
  ['stores-full-width-composer', 'stores', 'always terminal-originated: `x = 0`, `width = cols`'],
  [
    'publication-planner-never-canonical',
    'planners',
    'A planner never gains canonical write authority.',
  ],
  [
    'publication-plan-renderings',
    'planners',
    '`plan.json` is the plan, and the fixed `plan.md` and `tasks.md` files are renderings of `plan.json`.',
  ],
  [
    'transport-stdout-final-current-call',
    'planners',
    "`stdout-final` derives the candidate from the current call's authoritative final response only.",
  ],
  [
    'transport-declared-file-lease',
    'planners',
    '`declared-file` hands the child one host-prepared, invocation-unique lease',
  ],
  [
    'transport-no-auto-source',
    'planners',
    'There is no `auto` source, source priority, prose sniffing, or filesystem search.',
  ],
  [
    'roles-pinned-and-effect-verified',
    'planners',
    'The role vector is pinned and effect-verified per backend',
  ],
  [
    'roles-missing-role-unsupported',
    'planners',
    'A role that is missing, overridden, falls back, prompts interactively, or cannot be verified makes the backend unsupported for that role.',
  ],
  ['roles-opencode-plan-build', 'planners', '| `opencode` | `--agent plan` | `--agent build` |'],
  [
    'roles-kilo-plan-code',
    'planners',
    '| `kilo-code` | `--format json --agent plan` | `--format json --agent code --auto` |',
  ],
  [
    'roles-claude-plan-acceptEdits',
    'planners',
    '| `claude-code` | `--permission-mode plan` (Read, Glob, Grep, Plan only) | `--permission-mode acceptEdits` |',
  ],
  // Fresh review calls retain the rollout required for sub-agents.
  [
    'roles-codex-readonly-workspace-write',
    'planners',
    "| `codex` | `--sandbox read-only --ask-for-approval never` exec, ambient config and rules ignored; a planning call's thread is kept on disk for the `exec resume` of the next one, and every other call is a fresh exec | `--sandbox workspace-write --ask-for-approval never` in the staged checkout |",
  ],
  [
    'prohibited-planner-mode-no-authority',
    'planners',
    'Planner mode does not grant artifact authority.',
  ],
  [
    'prohibited-flag-bounds-not-proof',
    'planners',
    'A `--agent plan`, `--permission-mode plan`, or `--sandbox read-only` flag bounds what the tool may do; it does not prove what the process could reach, what its output means, or that an artifact is fresh.',
  ],
  [
    'prohibited-no-cli-flag-proves',
    'configuration',
    'Planner mode does not grant artifact authority, and no CLI flag proves read-only behavior.',
  ],
  [
    'prohibited-flag-not-effect-proof',
    'testing',
    'Planner mode does not grant artifact authority.',
  ],
] as const;

const REQ_050_DIMENSIONS = ['publication', 'transport', 'roles', 'prohibited'] as const;

const ALL_DOCS = Object.values(docs).join('\n');

describe('Task Brief publication contract documentation', () => {
  it.each(REQ_050_DIMENSIONS)('names at least one REQ-050 claim in dimension %s', (dimension) => {
    const named = claims.filter(([id]) => id.startsWith(`${dimension}-`));
    expect(named.length, `no ${dimension} claims in the matrix`).toBeGreaterThan(0);
  });

  it.each(claims)('%s is stated exactly in its canonical document', (_id, document, claim) => {
    expect(docs[document], `${document} is missing: ${claim}`).toContain(claim);
  });

  it('never claims a CLI flag alone proves read-only behavior', () => {
    for (const claim of ['a flag proves', 'flag by itself proves', 'flag itself proves']) {
      expect(ALL_DOCS, `docs must not claim "${claim}"`).not.toContain(claim);
    }
  });
});

it('describes the byline clocks between briefs, during a brief, and outside BUILD', () => {
  expect(docs.stores).toContain('Between briefs, ordinary BUILD activity has no clock.');
  expect(docs.stores).toContain('The next brief starts its own clock');
  expect(docs.stores).toContain('Outside BUILD, the default clock is the stage clock.');
});

it('publishes the Ctrl+C shortcut for each screen', () => {
  const shortcuts = readFileSync(join(projectRoot, 'docs/SLASH-COMMANDS-REFERENCE.md'), 'utf8');
  const rows = shortcuts.split('\n').filter((line) => line.startsWith('| `exit` | `ctrl+c` |'));
  const registryRows = ALL_SCREENS.flatMap((screen) =>
    getShortcutsForScreen(screen)
      .filter(({ id }) => id === 'exit')
      .map(({ key, description }) => `| \`exit\` | \`${key}\` | ${description} | ${screen} |`),
  );
  expect(rows.sort()).toEqual(registryRows.sort());
});

const workspaceRootTools = 'Claude Code, Codex, OpenCode, Cursor, Command Code, and Antigravity';

it.each([
  ['start', /A new run saves its skill selection when it starts/],
  ['continue', /When you continue, the run uses the saved selection/],
  [
    'the CLI tools that use a matching workspace file',
    `For ${workspaceRootTools}, SPLITBRIEF points the seat to \`AGENTS.md\` when a readable workspace copy matches the selected root instructions.`,
  ],
  [
    'seats outside the workspace file list, including Kilo Code',
    /Other seats receive the selected instructions if they fit in the remaining skill budget/,
  ],
] as const)('documents skill delivery for %s', (_state, claim) => {
  const reference = readFileSync(join(projectRoot, 'docs/SLASH-COMMANDS-REFERENCE.md'), 'utf8');
  const section = reference.split('### `/skills`\n')[1]?.split('\n### ')[0];
  expect(section).toMatch(claim);
});

it.each([
  [
    'the CLI tools that use a matching workspace file',
    `For ${workspaceRootTools}, SPLITBRIEF avoids sending a second copy of \`AGENTS.md\` when the workspace file matches the selected root instructions.`,
  ],
  [
    'a missing or changed workspace file when earlier selections reduce the budget',
    /When the file changes or goes missing, full planning prompts include the selected instructions if they fit in the remaining skill budget/,
  ],
] as const)('describes the skill delivery fix for %s in the changelog', (_state, claim) => {
  const changelog = readFileSync(join(projectRoot, 'CHANGELOG.md'), 'utf8');
  expect(changelog).toMatch(claim);
});
