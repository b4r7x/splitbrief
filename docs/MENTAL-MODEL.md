# SPLITBRIEF — Mental model

SPLITBRIEF coordinates planning, implementation and review. Each run saves the plan, changes and checks in your project.

## The core idea

SPLITBRIEF orchestrates two coding tools. One plans and reviews, the other executes, and SPLITBRIEF holds everything in between: the contract, the isolation, the validation, the retries, the consult, and the evidence.

**Planner** — the stronger of the two. It understands the feature request, explores the codebase, writes a detailed plan broken into slices — one verifiable change each — answers the build's consults, and reviews the finished work.

**Implementer** — a weaker model, reached over one of two transports that are supported equally:

- a **tool CLI** driving a smaller model, which writes files itself
- an **API model**, which returns file contents that SPLITBRIEF writes

You can choose a different model provider for implementation and review.

---

## The Task Brief

The Task Brief is the contract between planner and implementer. Each brief describes one slice — one verifiable change, listing every file it writes, with one of them as the anchor it creates or modifies — and contains everything the implementer needs to do the work without looking anything up:

- What to do and why
- The function signatures and types involved
- Step-by-step implementation instructions
- What tests to satisfy
- What's in scope and out of scope
- When to stop and ask instead of guessing

SPLITBRIEF gives the implementer the brief for the task it is building.

Task Briefs are the durable contract. The planner writes them as one typed plan: acceptance criteria, checks, and the tasks that serve them. SPLITBRIEF checks that plan before anyone approves it, and the briefs compiled from it are what actually drives implementation.

---

## The workflow

A typical run, step by step:

1. User types `splitbrief start "add email validation"`
2. The planner reads the codebase and may ask questions, each with a default, for at most 2 rounds
3. The planner answers one typed plan — criteria, checks, and Task Briefs, one per slice, ordered by dependency and grouped in batches
4. SPLITBRIEF checks the plan deterministically (every criterion has a check and a task, the dependencies make sense, every task fits the prompt budget if you set one); a failing plan goes back to the planner once
5. User reviews the plan on one plan card: approve, request changes, edit `plan.json`, or end the run. Approving also confirms the protected writes the plan lists
6. For each task, the implementer writes in the run workspace. SPLITBRIEF checks the changed files there and runs the task's own fast checks, such as its test file or the typecheck. Before the final review SPLITBRIEF runs the project gate that the plan names. With `workflow.review: task`, a task review runs no gate.
7. If validation fails, the planner is consulted for one typed answer, also for a fix task the reviewer wrote — guidance, a rewritten or split brief, a re-run of the checks, or one question for the user
8. If the ladder cannot go on (a question nobody answers, a seat that says the brief cannot be done, a failed consult call, a runner halt): enter recovery — the user can try again with an answer, switch the seat, skip the task or end the run. Each halt shows as *Needs you* (a decision only you can make) or *Seat down* (the seat cannot run)
9. The review seat reviews the final result against the briefs and the request — the planner, unless a `reviewer` is configured. With REVIEW None no seat reviews and this step does not run
10. The summary is written to disk. A passing workspace review, or the end of a REVIEW None run, makes the result [ready to apply](./FEATURES.md#apply-discard-and-undo).

The user can stop a run at any time. `esc` opens the stop options. `ctrl+c` stops now. The stop options keep file changes.

The user can queue messages for PLAN during planning, BUILD during a brief, and REVIEW during the final review. With a matching steerable call attached, the receiving seat reads the message after its current tool. Otherwise, it reads pending messages at its next safe break. See [Message queue](./SLASH-COMMANDS-REFERENCE.md#queue-clear) for delivery and recovery. The user can also request changes on the plan or skip individual tasks.

---

## One planning session

There are no modes. Every run plans in one typed session, and the same plan card guards every run unless `workflow.approve: none` skips it. A small change gets a small plan; a large one gets more criteria, checks and batches. Older configs that name a `workflow.mode` still load, with one notice.

---

## Sessions and persistence

Every run is a durable record, kept in a folder on disk under `.splitbrief/sessions/<id>/`. It contains:

- **state.json** — Current phase, task progress, and how the run stopped. Overwritten on every phase transition. This is the source of truth for continuing it.
- **session.jsonl** — Every event and message, append-only. The full audit log.
- **plan.json / plan.md / tasks.md** — The typed plan the planner answered and SPLITBRIEF checked, and its two renderings. A run planned by an older engine also holds `research.md` and `spec.md`.
- **summary.json** — Run timing and outcomes. Written once at the end.
- **snapshots/** — Content-addressed working-tree snapshots for undo.

A project can have several sessions running at once. Each isolated run has its own workspace. One process drives each session, and other terminals can open it in a read-only view.

**An open run is continuable.** A park, gate, halt, error or killed process keeps its place. A passing workspace review, or the end of a REVIEW None run, makes it ready to apply; a ready run awaits Apply or Discard. Apply, Discard or End run closes it.

`splitbrief resume` opens the default run. Both `resume` and `continue` accept a session ID or numeric alias. Open another process's run to watch it. After that process exits, you can continue saved work. If the backend supports session persistence, it reconnects to the saved thread. Otherwise it rebuilds context from the JSONL log. See the [CLI reference](./CLI-REFERENCE.md#splitbrief-resume).

There is no separate results screen. A run stays on the screen it was already on, live or not: opening one from `/sessions` replays its history onto that screen and paints where it stopped, typing a correction flips it back to live in place, and a closed run ends its own transcript with a summary of the run.

---

## Runner kinds

Set a seat to `cli` to run an installed coding tool, or use `api` to call an OpenAI-compatible endpoint. Set the tool and model for each seat in [Configuration](./CONFIGURATION.md).

## Where the implementer works

Both transports use the same run workspace.

SPLITBRIEF creates one worktree or staged copy per run before planning. The planner, tasks, retries, validation and review use that directory. If another run is working directly in your checkout, the isolated run starts from the Git commit at HEAD.

Your checkout receives the assessed result once, at [Apply](./FEATURES.md#apply-discard-and-undo). That section defines the merge, checks, hash guard, backup and Discard path.

A worktree isolates files, not runtime and not trust. It shares the ports, the database, the hooks, and the config of the checkout it came from. It is not a security boundary.

---

## Validation and consult

SPLITBRIEF runs the checks and presents the review for your decision. With REVIEW None, only each brief's own checks run, except renders. The planner reads the project and names the project gate in the plan; SPLITBRIEF runs it under the reviewer command policy (`validation.end_checks`, on by default), which runs any installed program and refuses only the dangerous ones. `workflow.review` sets when: `end` runs the gate at the final review, and each task's own checks, except renders, after the task; `task` runs each task's own checks and due checks after it, and the gate only at the final review. The gate also runs once with the same command text on a disposable copy of the run base and finishes before the first brief starts. SPLITBRIEF compares a red reviewer check with that result. Matching failures are pre-existing and start no fix. A failure it cannot compare, such as a timeout, is never pre-existing: the reviewer decides. The review reports them before Apply. The implementer's own checks can improve its work, but do not decide acceptance.

If validation fails, SPLITBRIEF asks the planner, read-only, for one typed answer. The planner sees the error message:

- **Guidance** — the implementer retries once more with the planner's instructions in its error block
- **Rewrite-task** — the brief is replaced at the same id, one revision further, and it continues on the files of the failed attempt
- **Split-task** — the brief becomes 2 or more subtasks at the next free ids, with every pending dependent re-pointed to them; the subtasks continue on the files of the failed attempt
- **Verify** — no implementer call: the validation pipeline and the named checks run again, and a clean run completes the task
- **Ask-user** — the one question the ladder asks you, with a default; the answer continues as guidance

The planner never writes the implementation itself. It answers again after every failed attempt, and it sees its earlier answers and the attempts that followed them, so no count stops it. If the ladder cannot go on (a question nobody answers, a seat that says the brief cannot be done, a failed consult call, a runner halt), the recovery system takes over: the user can try again with an answer, switch the seat, skip the task or end the run. Each halt shows as *Needs you* (a decision only you can make) or *Seat down* (the seat cannot run).

---

## Approval gates

The workflow pauses at two kinds of point for human review:

- **Plan card** — After the plan passes its checks, before any code is written. Approve, request changes (the planner revises the plan), edit `plan.json` (re-checked before it is applied), or end the run. Approving confirms the protected writes the plan lists. `workflow.approve: none` skips the card.
- **Protected-path confirmation** — During implementation, SPLITBRIEF asks for confirmation once per protected path per run. Protected paths include Git and SPLITBRIEF control files, CI configuration, files that may contain secrets, package manifests, and lockfiles.

---

## Glossary

| Term | Meaning |
|---|---|
| Crew | Your PLAN, BUILD and REVIEW seats, with their tools and models. |
| Task Brief | The instructions, files, acceptance criteria and checks for one task. |
| Consult | The planner's decision about how to recover after a failed or blocked brief. |
| Run workspace | The worktree or staged copy where an isolated run plans, builds, checks and reviews. |
| Session | The saved record of one run. Open it later with `splitbrief resume`. |
| Apply | The action that brings an isolated run's changes into your checkout. |

## Next steps

- [Features](./FEATURES.md) covers plan approval, check results, recovery and Apply.
- [Configuration](./CONFIGURATION.md) lists seat and workspace settings.
- [Usage examples](./USAGE-EXAMPLES.md) shows common tasks.
