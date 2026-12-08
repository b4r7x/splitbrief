import type { ImplementerWriteMode } from '../../../core/schemas/runner/implementer.js';
import type { PlanProposal } from '../../../core/schemas/plan.js';
import { PROTECTED_PATHS_TEXT } from '../../../core/pipeline-spec/scope.js';
import { PACKAGE_TEST_COMMAND } from '../../../core/validation/stacks/typescript.js';
import { FILE_TESTS } from '../../orchestrator/validation/plan-policy/command.js';
import type { PlanCheckError } from '../plan/types.js';
import { buildPrompt, instructionsSection, skillsSection } from './builder.js';
import { buildLanguageContextSections, type LanguageContext } from './language-context.js';
import { GIT_READ_ONLY_RULE, PACKAGE_CHANGE_COMMANDS } from './system.js';

/** The question rounds a planning session may ask before it must return a plan. */
export const MAX_QUESTION_ROUNDS = 2;

/** The question rounds a session takes: after Decide for me, the round answered is the last. */
export function questionRoundLimit(decideForMe: boolean | undefined): number {
  return decideForMe === true ? 1 : MAX_QUESTION_ROUNDS;
}

/** The implementer the tasks are sized for: its model, its context, and how it writes files. */
export type BuildSeat = Readonly<{
  model: string | undefined;
  /** The window the seat sets, reports or lists; undefined when no source names one. */
  contextTokens: number | undefined;
  writesFiles: ImplementerWriteMode;
}>;

export type PlanSessionPromptInput = Readonly<{
  feature: string;
  projectContext: string;
  languageContext: LanguageContext;
  build: BuildSeat;
  /** `workflow.approve: plan`: the user approves the plan before any check runs. */
  approvesPlan: boolean;
  skillsContext?: string | undefined;
  /** The documents an earlier multi-step planning chain of this run wrote. */
  earlierPlanning?: string | undefined;
}>;

/**
 * How a task reaches an implementer that edits the files itself, and how to size it: a TaskSpec a
 * seat writes for such an implementer follows it.
 */
export const DIRECT_WRITER_TASK_RULE = `The implementer is a coding agent that reads and edits the files itself. SPLITBRIEF sends it the task fields, the plan context and the code of the context files only. Each place it must find costs it time. For each change, name the file, the symbol and the test title. Copy the anchors that the request gives. A line number is a hint only. List in \`suggestedFiles\` every file the task writes. Split a behaviour when one task needs a wide search or many writes. Each large shared file the task must edit counts as a wide search. As a reference, a task that writes up to about 6 files in about 12 steps finishes well. Each part still verifies on its own.`;

function buildSeatText(build: BuildSeat): string {
  const model = build.model === undefined ? 'the configured implementer' : `\`${build.model}\``;
  const seat =
    build.writesFiles === 'direct'
      ? `The tasks are built by ${model}, a weaker model. ${DIRECT_WRITER_TASK_RULE}`
      : `The tasks are built by ${model}, a weaker model${build.contextTokens === undefined ? '' : ` with a context of ${build.contextTokens.toLocaleString('en-US')} tokens`}. Each task reaches it with the current code of its suggested and context files, the instructions and the checks, and the whole prompt must fit well inside its context with room left to work.`;
  return `${seat} A task is one verifiable behaviour with its tests and callers. Group by coherent outcome, not by count: every task costs a fixed overhead, and every task boundary is a place where one task can break another.`;
}

// A package script runs only after the user approved the plan that names it.
function packageScriptRule(approvesPlan: boolean): string {
  return approvesPlan
    ? 'A `cmd` check runs `npm run <script>` only for a script `package.json` defines; the plan approval confirms it.'
    : 'This run approves no plan, so SPLITBRIEF refuses a `cmd` check that runs a package script (`npm run <script>`): a package manager runs only as its bare `test` command.';
}

function fileTestRule(): string {
  const forms = Object.keys(FILE_TESTS).map((test) => `\`test ${test} <file>\``);
  const meanings = Object.values(FILE_TESTS);
  return `As a \`cmd\` check, ${forms.slice(0, -1).join(', ')} and ${forms.at(-1)} check that a file ${meanings.slice(0, -1).join(', ')} or ${meanings.at(-1)}; use them to check a file mode or a symbolic link instead of a new test file.`;
}

const NODE_CMD_RULE = '`node` runs only as `node --test <test file>` or `node --check <file>`.';
const NPX_CMD_RULE = '`npx` runs only as `npx --no-install <stack tool>`.';

/**
 * The `cmd` and `test` check policy of a TaskSpec a seat writes after the plan: a review's fix
 * task and a consult's rewrite or split. `refusedCheckErrors` enforces it on each.
 */
export const TASK_CMD_CHECK_RULE = `A \`cmd\` check follows the plan check policy, with no shell operator. A package manager runs only its bare \`test\`, or \`npm run <script>\` for a script \`package.json\` defines when the user approved the plan. \`make\` or \`just\` runs only one bare \`typecheck\`, \`lint\` or \`test\` target. A test runner, linter or type checker of the project's stack, such as \`vitest\`, \`tsc\`, \`pytest\`, \`go\` or \`cargo\`, runs directly with its arguments. ${NODE_CMD_RULE} ${NPX_CMD_RULE} ${fileTestRule()} SPLITBRIEF refuses any other command, such as \`grep\` or \`node build.js\`, and sends the refusal back for one repair. Prefer a \`test\` check that names a test file. A \`test\` check's value is one test file path, never a command.`;

/** The package rule of every brief writer: the plan, a review's fix task and a consult's answer. */
export const TASK_PACKAGE_RULE = `BUILD cannot run ${PACKAGE_CHANGE_COMMANDS}, and SPLITBRIEF stops the brief at that command. Never order one in a task, not even with \`--package-lock-only\` to write a lockfile.`;

function planRules(approvesPlan: boolean, writesFiles: ImplementerWriteMode): string {
  const direct = writesFiles === 'direct';
  return `- Research the repository read-only. Do not edit, create or delete any file.
- ${GIT_READ_ONLY_RULE}.
- Do not invoke a native user-question tool (AskUserQuestion or the like). SPLITBRIEF asks the user.
- Ask questions only when a decision that only the user can make blocks the plan: at most ${MAX_QUESTION_ROUNDS} rounds. Give every question a non-empty \`default\`, the answer the plan uses when the user just presses Enter. An answer of the user that asks you to decide is the user's consent to decide that matter yourself: take the default or your best choice, and state it in the plan. Give \`choices\` when the answer is one of a fixed set, else null; the \`default\` of a question with \`choices\` is one of them.
- Criteria are the contract. Give each one an id (\`C1\`, \`C2\`, …) and the \`checkIds\` that verify it. Every check id must exist in the run checks or in a task's checks, and every check id is unique. The ids \`V1\`, \`V2\`, … are the project gate's: never give a check one of them.
- A check is \`test\` (a test file or pattern), \`cmd\` (a command) or \`render\` (a gallery scenario id). ${packageScriptRule(approvesPlan)} ${NODE_CMD_RULE} ${NPX_CMD_RULE}
- A \`test\` check narrows \`${PACKAGE_TEST_COMMAND}\` to its file (\`${PACKAGE_TEST_COMMAND} -- <file>\`) only when the \`package.json\` test script is one command. A chained script (\`a && b\`) runs whole. To run one test file there, use a \`cmd\` check that runs the project's test runner on the file directly: \`node --test <test file>\`, \`npx --no-install vitest run <test file>\` or \`npx --no-install jest <test file>\`. \`node --check <file>\` checks the syntax of one file. ${fileTestRule()}
- Task ids are \`T001\`, \`T002\`, … in order. Every task serves at least one criterion, every criterion is served by at least one task, and every task has at least one check. SPLITBRIEF runs a task's own checks after the task, and every check before every review. Every check of a task must pass. A task check is the fastest command that proves the task: its test file, the typecheck or a lint. Put the full gate, such as a release or CI script, in \`gate\`, never in a task. A \`render\` check is slow and runs before a review.
- Each task completes one verifiable behaviour, including its tests and the caller changes it needs. Its \`intent\` names the behaviour and its expected result, never only files. Never separate implement, test and caller tasks for one behaviour.
${direct ? '' : "- Split a behaviour only when its task would not fit the implementer's context, and split it into behaviours that each verify on their own.\n"}- \`suggestedFiles\`: the files the task writes, first the main one. At least one. They are guidance: the implementer may touch another ordinary file when the change needs it.
- \`contextFiles\`: the read-only files the implementer must see. SPLITBRIEF attaches their current code when it dispatches the task.
- Do not copy code into a task. ${direct ? 'Name the files.' : 'Name the files; SPLITBRIEF attaches their current code.'}
- A task must not depend on anything outside its own fields and the plan context (summary, decisions, its criteria); do not refer to 'the plan' or to another task's text.
- ${TASK_PACKAGE_RULE} When the change needs a package installed or a lockfile written, state that step in \`decisions\` for the user, and plan no task that runs it.
- \`exclusions\`: explicit "do not" notes. The reviewer checks them.
- \`steps\`: only where the approach is not obvious, else null.
- \`dependsOn\`: ids of earlier tasks in the same or an earlier batch. No cycles.
- \`batch\`: 1, 2, …. SPLITBRIEF builds the tasks in the order you list them, so list them in batch order and list each task after the tasks it depends on.
- A write to a protected path (${PROTECTED_PATHS_TEXT}) waits for the user to confirm it. List every such write the task needs in \`protectedOperations\` as \`{ "path": …, "operation": "write" }\`; the plan approval lists them. Use null when there is none.
- \`gate\`: the project's own gate, the commands its scripts or CI run to verify a whole change (\`npm run release-check\`, \`make check\`, \`cargo test\`), in the order they run. Before the final review SPLITBRIEF runs them in the run workspace as the checks \`V1\`, \`V2\`, …, and stops at the first command with new failures. The plan card shows them before the build. Use an empty list when the project has none. Write each command as one installed program and its arguments, run by its name: no shell syntax, no inline code, \`npx\` only as \`npx --no-install <tool>\`, no download-and-run launcher, no install or setup command, and no script this run changes. A plan whose gate names a refused command comes back with the reason.
- \`validation\`: the language and test command you found. A \`test\` check runs that command on its file. \`testPattern\` is a file name pattern with one \`*\`, such as \`*.test.js\` or \`test_*.py\`: no \`/\`, no \`\\\` and no \`..\`. SPLITBRIEF searches beside the changed file and in the stack's test folders. Use null for what you did not find.
- ${GATES_ARE_SPLITBRIEFS}`;
}

export function buildPlanSessionPrompt(input: PlanSessionPromptInput): string {
  return buildPrompt({
    title: 'Plan the change',
    intro:
      'You are the planner. In this one session you research the repository, decide what to build, and return one typed result: questions for the user, or the plan. A weaker implementer builds each task of the plan, and SPLITBRIEF runs the checks.',
    sections: [
      { heading: 'Request', body: input.feature },
      { heading: 'Project Context', body: input.projectContext },
      ...skillsSection(input.skillsContext),
      ...buildLanguageContextSections(input.languageContext),
      ...(input.earlierPlanning === undefined
        ? []
        : [
            {
              heading: 'Earlier Planning',
              body: `This run started under an older multi-step planner. Use what it wrote as context, and return one plan for the whole request.\n\n${input.earlierPlanning}`,
            },
          ]),
      { heading: 'Implementer', body: buildSeatText(input.build) },
      instructionsSection(
        `${planRules(input.approvesPlan, input.build.writesFiles)}${input.skillsContext === undefined ? '' : `\n- ${SKILLS_WITH_EVERY_BRIEF}`}`,
      ),
    ],
    output:
      'Return exactly one JSON object `{ "result": … }`. `result.kind` is `questions` or `plan`. Every key is present; use null for an optional value you do not set.',
  });
}

/** One answered round, as a planner without a session of its own reads it back. */
export type PlanRound = Readonly<{ reply: string; answer: string }>;

export function planHistory(rounds: readonly PlanRound[]): string {
  if (rounds.length === 0) return '';
  return `## Conversation so far\n\n${rounds
    .map((round) => `Planner:\n${round.reply}\n\nUser:\n${round.answer}`)
    .join('\n\n')}`;
}

/** What the planner returns next, once `answered` question rounds are behind the session. */
function continuePlanning(answered: number, limit: number): string {
  return answered < limit
    ? 'Continue the planning session and return the result: the plan, or questions only if a decision is still blocked.'
    : 'Continue the planning session. No question round remains: return the plan, and take the default of every question that is still open.';
}

/** The answers to round `round`, for a planner that holds its own session. */
export function planAnswersTurn(
  answers: string,
  round: number,
  limit = MAX_QUESTION_ROUNDS,
): string {
  return `The user answered:\n\n${answers}\n\n${continuePlanning(round, limit)}`;
}

export function planRepairTurn(errors: readonly PlanCheckError[], plan?: PlanProposal): string {
  const failed = plan === undefined ? '' : `Your plan:\n${JSON.stringify(plan, null, 2)}\n\n`;
  return `${failed}The plan failed SPLITBRIEF's checks:\n${errors
    .map(({ code, message, detail }) =>
      detail === undefined ? `- ${code}: ${message}` : `- ${code}: ${message}\n  ${detail}`,
    )
    .join('\n')}\n\nReturn the corrected complete plan.`;
}

/**
 * The whole session as a planner without a session of its own reads it: the prompt, what the user
 * asked of this session (a correction at the plan card, a steer), the rounds answered so far, and
 * the repair when the plan failed its checks.
 */
export function planFullTurn(
  prompt: string,
  rounds: readonly PlanRound[],
  repair?: Readonly<{ errors: readonly PlanCheckError[]; plan: PlanProposal }> | undefined,
  standing = '',
  limit = MAX_QUESTION_ROUNDS,
): string {
  const history = planHistory(rounds);
  const next =
    repair !== undefined
      ? planRepairTurn(repair.errors, repair.plan)
      : history === ''
        ? ''
        : continuePlanning(rounds.length, limit);
  return [prompt, standing, history, next].filter((part) => part !== '').join('\n\n');
}

/** An older run rewound before it had a plan.json carries its earlier documents instead. */
export function planRevisedTurn(planJson: string, correction: string): string {
  const reviewed = planJson.trim();
  const plan = reviewed === '' ? '' : `\n\nThe plan they reviewed:\n${reviewed}`;
  return `The user asked for changes to the plan:\n\n${correction}${plan}\n\nReturn the corrected complete plan.`;
}
/** The checks are SPLITBRIEF's, so a brief never orders the implementer to run them. */
export const GATES_ARE_SPLITBRIEFS =
  "Name the test files and cases only: the implementer writes or changes the test files among the brief's files, and SPLITBRIEF runs the checks itself, and the project gate before the final review. Never tell the implementer to run a test, typecheck, lint, format, screenshot or render command.";

/** The implementer gets the run's skills beside every brief, so a brief restates none of them. */
export const SKILLS_WITH_EVERY_BRIEF =
  'Every brief reaches the implementer together with the Active Project Skills section: do not copy that section into a brief, and do not point a brief at skill files.';
