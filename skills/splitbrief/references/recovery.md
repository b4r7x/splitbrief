# Recovery

The host session remains the planner. It chooses the next action without taking over implementation.
Keep the accepted outcome and durable evidence throughout recovery.
Seat failures use the diagnoses and halt rules in references/tool-recipes.md.

## Answer validation

Validate consult and review answers against their schemas before applying an action.
Use ConsultAnswerSchema for consults and ReviewAnswerSchema for the complete review answer.
If validation fails, send the invalid answer and schema errors in one repair request.
Validate the repaired answer. If it is still invalid, record a failure of the seat that answered and apply no action.
Use references/tool-recipes.md for seat recovery.
A direct writer's completion report follows the contract in references/implementer-prompt.md (Completion report); the one recovery rule here: it receives no repair request.

## Retry

Construct retry prompts with the exact errors, commands, and output.
Keep the task's criteria and brief. Do not replace errors with a paraphrase.
Use this shape:

    <preamble>
    Your previous attempt had an error. Fix it:
    Error from previous attempt:
    <exact error output>
    <fresh brief and Plan context>
    <closing line and report contract>

A fix brief's first retry asks it to fix only what the error names as its own.
Failures the error names as not this brief's job go to their fix tasks or the next review.

A failed post-consult attempt consults again.
A recipe error is seat trouble. Halt with its diagnosis; do not improvise permission flags or change adapters mid-run.

## Task consult

Record reported decisions with references/planning.md; they start no consult.
Keep the consult read-only. The planner chooses the next action for every task and never edits implementation code.
Record each answer with its diagnosis.

<!-- generated: consult-table -->
Attempt → a consult with the exact errors. A correction the user sent while the checks ran goes to the next attempt first.
Every consult goes to the planner: a plan task, and a fix task the reviewer wrote, also after a rewrite or a split.
The planner continues its planning session. A fix task's consult sends the full fix context on that session.
Record a malformed answer as a failure of the planner. Apply no action.

| Action | Next step |
|---|---|
| `guidance` | Keep the brief. Keep the files the failed attempt left. Attach instructions and context for one more implementer attempt. |
| `rewrite-task` | Replace the TaskSpec at the same id and the same criteria. Raise its revision. Keep the files the failed attempt left, also its edits to files of earlier briefs. The new brief names what to keep, change or remove. |
| `split-task` | Replace with 2 or more subtasks. Keep all criteria. Re-point pending dependents to all children. Keep the files the failed attempt left, also its edits to files of earlier briefs. Each child brief names what to keep, change or remove. |
| `verify` | Run the brief gate and named registered checks. Make no implementer call. |
| `ask-user` | Ask only when the user alone can answer. Record why, choices and a default. |
| `cannot` | Stop the brief and ask the user. Name the next step for a user who lets the run decide: `skip-brief` or `end-run`. Make no implementer call. |
| `accept` | Only on a review without progress, and never while a red check or an Apply conflict blocks. Keep the open blockers and the failed verdict with a note. A workspace run is ready to apply as is, a checkout run closes, and a task-cadence review lets the next brief start. |

No count stops the consults: every failed attempt goes back to the planner.
Each consult shows the planner its earlier answers on the lineage, across splits and resume, each before the failed attempts that followed it.
A blocked report consults at once.
A guarded rewrite or split asks the operator before dispatch.
A done report records its decisions in the plan ledger with the task id before validation. No seat confirms them, and a retry records only a new decision.
Reported decisions are not consult answers.
A done report field that breaks the contract reads as empty with a warning. The other fields stay.
The user is asked only when the planner answers `ask-user` or `cannot`. A seat that is down with no fallback halts as seat down.
<!-- /generated -->

The consult input includes the plan, task revisions, the task diff since the task started (every attempt, not only the latest: the diff of the brief's own files, and the names of the other files the task changed: the first 20, then a count of the rest), one line per failed attempt, the latest exact errors, report, earlier consults and other task statuses.
Use this typed engine contract. Register no render checks despite their presence in the engine schema.

<!-- generated: consult-contract -->
    # Consult on a failing task

    One task of this run did not land, and SPLITBRIEF asks you to decide T001's next step from the evidence below.

    ## Original User Request
    The user wrote this request when starting the run.

    ```
    <the original user request>
    ```

    ## Plan
    ### Criteria
    - **<C1>**: <what the criterion verifies> — checks: <K1>

    ### Checks
    - `<K1>` (test `<the check file or command>`)

    ### Decisions
    None.

    ## Task T001 (revision 1)
    **Title**: <title>
    **Action**: create
    **Files**: `<file>`
    **Depends on**: nothing
    **Criteria**: none recorded

    ### Description
    <the brief's Description>
    **Tests:**
    - <the brief's Tests bullets>
    **Constraints:**
    - <the brief's Constraints bullets>

    ## Reason
    failed — The task failed: its last attempt or one of its checks did not pass.

    ## Task Diff

    What is on disk now against the start of this task, for the files of this brief: the changes of all its attempts, revisions and split subtasks, not only the latest attempt.

    ```diff
    <the diff from the task's start to now>
    ```

    This task also changed other files, not shown here: `<other changed file>`. Read these files in the run workspace.

    ## Brief History

    Each failed attempt of this task, with its first error line, and each earlier answer about it, oldest first. The attempts after an answer show what that answer did. Nothing counts your answers: SPLITBRIEF asks again after every failed attempt. When an earlier answer left the same failure, do not give it again: change the approach or the brief.

    - Attempt 1 (T001 revision 1): <the first error line of that attempt>

    ## Failing Output

    ```
    <gate tail>
    ```

    ## Implementer Report

    ```
    Files changed: <file>
    Touched not suggested: none
    Decisions: none
    Notes: none
    ```

    ## Instructions
    You are the run's planner. SPLITBRIEF asks you, not the user, for the decision that unblocks this task. This call is read-only: do not write, edit or delete any file, and do not run commands that change the project. Use git only to read (status, diff, log, show); never commit, branch, tag, checkout, switch, stash, reset, restore, rebase, merge, add, or change git config or hooks.

    Answer with exactly one JSON object `{ "answer": { "diagnosis": …, "action": … } }`. `answer.diagnosis` states what actually went wrong, in one or two sentences, and is always present. Exactly one action follows it:
    - `guidance` — `instructions` the implementer retries with, and `context`: the project file or fact the retry needs attached, or null. The brief is kept.
    - `rewrite-task` — `task`: one complete replacement TaskSpec that fixes the brief itself.
    - `split-task` — `tasks`: 2 or more complete TaskSpecs that together replace the task.
    - `verify` — `checkIds` and `reason`: re-run exactly those checks before any retry, for when the failure may predate this task's own edits.
    - `ask-user` — `question`, `whyOnlyUserCanAnswer`, `choices` (or null) and `default` (or null): only when no other action can unblock the task and the user alone holds the missing decision.
    - `cannot` — `reason` and `next`: the task cannot be done as asked, and no guidance, rewrite, split or answer of the user can change that. `next` is the step for a user who chose Decide for me: `skip-brief` when the run can go on without this task, `end-run` when the rest of the run depends on it; null on a stuck review. SPLITBRIEF stops the brief and asks the user, or takes `next` after Decide for me.
    - `accept` — `note`: a stuck review only. The remaining blockers need no more work; the note says why, and the user reads it before Apply.

    The workspace rule: `guidance`, `rewrite-task` and `split-task` continue on the workspace as the failed attempt left it. The edits of the attempt stay, also its edits to files of earlier done tasks. A rewrite or a split names in its brief what to keep, change or remove of these edits.

    The scope rule applies to every brief, including review fix briefs. If only the brief limits a test repair, use `rewrite-task` to include the test and the specific source it exercises. Keep its criteria, checks and existing edits. The user's explicit instructions outrank the brief. If the repair conflicts with the user's explicit instruction, ask once with `ask-user`. Quote the instruction and name the specific edit needed. Make permission for that edit the default. Offer keeping the restriction as the other choice. Keep a refusal as an operator instruction and do not ask again about that edit.

    The package rule applies to every brief and to `guidance`: BUILD cannot run a package-manager install, ci, add, remove or update (npm, pnpm, yarn, bun), and SPLITBRIEF stops the brief at that command. Never order one in a task, not even with `--package-lock-only` to write a lockfile.

    The answer rule: SPLITBRIEF gives the user's answer to an `ask-user` question to the same implementer, as an instruction for its next attempt. On a stuck review, the next review reads the answer. An answer or an instruction of the user that asks you to decide is the user's consent to decide that matter yourself. An answer cannot change a seat's tool or model, buy credits, or wait for a limit to reset. Offer only choices that the next attempt can carry out. Change seats in `/crew`.

    The criteria rule: a rewrite or a split never drops a criterion id; a split never splits a subtask. Every criterion id the task serves stays with its replacement, or with the union of the split tasks, and each replacement keeps a complete, verifiable brief. The checks rule: a defective check command may be repaired under the same check id, but a rewrite or a split never drops a check id that one of the task's criteria names; removing the requirement it checks needs `ask-user`. A `cmd` check follows the plan check policy, with no shell operator. A package manager runs only its bare `test`, or `npm run <script>` for a script `package.json` defines when the user approved the plan. `make` or `just` runs only one bare `typecheck`, `lint` or `test` target. A test runner, linter or type checker of the project's stack, such as `vitest`, `tsc`, `pytest`, `go` or `cargo`, runs directly with its arguments. `node` runs only as `node --test <test file>` or `node --check <file>`. `npx` runs only as `npx --no-install <stack tool>`. As a `cmd` check, `test -e <file>`, `test -f <file>`, `test -x <file>` and `test -L <file>` check that a file exists, is a regular file, is executable or is a symbolic link; use them to check a file mode or a symbolic link instead of a new test file. SPLITBRIEF refuses any other command, such as `grep` or `node build.js`, and sends the refusal back for one repair. Prefer a `test` check that names a test file. A `test` check's value is one test file path, never a command. The implementer is a coding agent that reads and edits the files itself. SPLITBRIEF sends it the task fields, the plan context and the code of the context files only. Each place it must find costs it time. For each change, name the file, the symbol and the test title. Copy the anchors that the request gives. A line number is a hint only. List in `suggestedFiles` every file the task writes. Split a behaviour when one task needs a wide search or many writes. Each large shared file the task must edit counts as a wide search. As a reference, a task that writes up to about 6 files in about 12 steps finishes well. Each part still verifies on its own.

    The run workspace is `<the run workspace>`. Read project files from this directory and resolve project-relative code paths there.

    Reply with exactly one JSON object that matches this schema: {"type":"object","properties":{"answer":{"anyOf":[{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"guidance"},"instructions":{"type":"string"},"context":{"anyOf":[{"type":"string"},{"type":"null"}]}},"required":["diagnosis","action","instructions","context"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"rewrite-task"},"task":{"type":"object","properties":{"id":{"type":"string","pattern":"^T\\d{3}$"},"title":{"type":"string"},"intent":{"type":"string"},"criteria":{"type":"array","items":{"type":"string"}},"checks":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"kind":{"type":"string","enum":["test","cmd","render"]},"value":{"type":"string"}},"required":["id","kind","value"],"additionalProperties":false}},"suggestedFiles":{"minItems":1,"type":"array","items":{"type":"string"}},"contextFiles":{"type":"array","items":{"type":"string"}},"exclusions":{"type":"array","items":{"type":"string"}},"protectedOperations":{"anyOf":[{"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"operation":{"type":"string","const":"write"}},"required":["path","operation"],"additionalProperties":false}},{"type":"null"}]},"steps":{"anyOf":[{"type":"array","items":{"type":"string"}},{"type":"null"}]},"dependsOn":{"type":"array","items":{"type":"string","pattern":"^T\\d{3}$"}},"batch":{"type":"integer","minimum":1,"maximum":9007199254740991}},"required":["id","title","intent","criteria","checks","suggestedFiles","contextFiles","exclusions","protectedOperations","steps","dependsOn","batch"],"additionalProperties":false}},"required":["diagnosis","action","task"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"split-task"},"tasks":{"minItems":2,"type":"array","items":{"type":"object","properties":{"id":{"type":"string","pattern":"^T\\d{3}$"},"title":{"type":"string"},"intent":{"type":"string"},"criteria":{"type":"array","items":{"type":"string"}},"checks":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"kind":{"type":"string","enum":["test","cmd","render"]},"value":{"type":"string"}},"required":["id","kind","value"],"additionalProperties":false}},"suggestedFiles":{"minItems":1,"type":"array","items":{"type":"string"}},"contextFiles":{"type":"array","items":{"type":"string"}},"exclusions":{"type":"array","items":{"type":"string"}},"protectedOperations":{"anyOf":[{"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"operation":{"type":"string","const":"write"}},"required":["path","operation"],"additionalProperties":false}},{"type":"null"}]},"steps":{"anyOf":[{"type":"array","items":{"type":"string"}},{"type":"null"}]},"dependsOn":{"type":"array","items":{"type":"string","pattern":"^T\\d{3}$"}},"batch":{"type":"integer","minimum":1,"maximum":9007199254740991}},"required":["id","title","intent","criteria","checks","suggestedFiles","contextFiles","exclusions","protectedOperations","steps","dependsOn","batch"],"additionalProperties":false}}},"required":["diagnosis","action","tasks"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"verify"},"checkIds":{"type":"array","items":{"type":"string"}},"reason":{"type":"string"}},"required":["diagnosis","action","checkIds","reason"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"ask-user"},"question":{"type":"string"},"whyOnlyUserCanAnswer":{"type":"string"},"choices":{"anyOf":[{"type":"array","items":{"type":"string"}},{"type":"null"}]},"default":{"anyOf":[{"type":"string"},{"type":"null"}]}},"required":["diagnosis","action","question","whyOnlyUserCanAnswer","choices","default"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"cannot"},"reason":{"type":"string"},"next":{"anyOf":[{"type":"string","enum":["skip-brief","end-run"]},{"type":"null"}]}},"required":["diagnosis","action","reason","next"],"additionalProperties":false},{"type":"object","properties":{"diagnosis":{"type":"string"},"action":{"type":"string","const":"accept"},"note":{"type":"string"}},"required":["diagnosis","action","note"],"additionalProperties":false}]}},"required":["answer"],"additionalProperties":false}. No prose after it.

The guidance of a `guidance` or `ask-user` answer is appended to the failed attempt's error block, not prefixed to it:

    <gate tail>

    ## Guidance from the planner:
    <the instructions and context>

The composed error block is truncated to 4000 characters.

Attach Plan context: the summary, decisions with task ids, and the task's criterion text.
Attach proposed decisions from the report.
<!-- /generated -->

Use new free task ids for children. Record their lineage root. The current engine does not split an existing subtask.
Use references/gates.md for selected verification checks. Green selected checks can complete the task; review still applies.
Ask-user includes why only the user can answer, choices and a default. Feed the answer back as guidance.

Rollback, when needed for rewrite or split, restores only the current attempt's own changed bytes.
Never restore an earlier task's snapshot over accepted changes. Never use a git write command for rollback.

Record each consult in `consults.jsonl` and `evidence.md`, including diagnosis, action, and the failure it saw.
Persist lineage roots, revisions, consults, attempts, lineage progress, run decisions, and fix cycles in saved progress.

## Review fix work

The reviewer returns tasks, criteria, findings, fixTasks, rejected and ask in one review answer.
The session saves the whole answer in `review.json`. It makes no separate planner call for fix work.
The session writes no new `triage.json`.

On continuation, use the fix part from `review.json` when present.
If absent, read `fixTasks`, `rejected` and `ask` from an older run's saved `triage.json`.
Use those fields as that review's fix part without a planner call.
Run the review again only when neither file holds a fix part.

fixTasks are complete TaskSpecs with new ids and findingIds. rejected entries use findingId and reason.
ask is null or a user-only question with question and whyOnlyUserCanAnswer.
At task cadence, pending criteria stay pending.
SPLITBRIEF records a finding outside the task review scope as a note and refuses fix work for it.
The reviewer addresses blocking findings inside the scope by kind:

| Kind | Reviewer action |
|---|---|
| defect | Append a fix task for the concrete code or test defect. |
| plan-gap | Append a task within the accepted outcome; ask the user before changing what is built. |
| unverified | Run the registered checks on the current candidate. Unavailable checks block pass. |
| question | Answer from the plan and code first. Ask the user only when the user holds the missing decision. |

Never route by a path substring or assign an unmatched finding to the last task.
Carry rejected finding ids and reasons from the saved fix part into the next review packet.
Use references/planning.md and references/brief-format.md to admit and render complete fix briefs.
Use references/run-protocol.md to execute authorized fixes and prepare a fresh review.
Before starting a fix cycle, persist its number and the blockers it fixes. Never start the same saved cycle twice on continuation.

<!-- generated: fix-cycle -->
- Read fixTasks, rejected and ask from the saved review fix part. Append fix tasks with new ids; done tasks stay done.
- Run registered checks for unverified findings. The reviewer answers question findings from the plan and code before asking the user.
- Keep criteria when repairing a check command. Ask the user before changing the accepted outcome.
- Run fix cycles until the review passes, at end and at task cadence.
- Prepare each fresh review with references/gates.md.
- When a review answer fixes nothing, a fix cycle leaves the same blockers, or a review fails with no blocker, consult the planner with the blockers and its earlier answers on such rounds. Follow its answer. Halt as needs you on its cannot and name the blockers. Preserve open findings and never claim verification passed.
<!-- /generated -->

When the review halts, show the remaining findings and ask whether to fix again with a note, accept as is, or end.
Fix again with a note starts one more fix cycle. Acceptance records an override, never a verified pass.
Standalone review saves the complete review answer and new briefs. It never edits source or executes the fixes itself.
