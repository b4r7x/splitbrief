# SPLITBRIEF Features

Use this guide to choose seats, control a run, and review or apply its changes.

## Core orchestration

### One planning session, one plan card

**What it does.** Every run follows one path: one planning session writes a typed, checked plan; the plan card waits for your approval; the implementer builds the briefs; the review seat reviews the result. With REVIEW None the run ends after the briefs. The header rail shows three stages — Plan, Build, Review. There are no workflow modes: `--mode`, `workflow.mode` and `/mode` were removed (the config key loads with one notice and is ignored).

**How to use.**

```bash
splitbrief start "add JWT middleware"
```

**Configuration.** `workflow.approve` (`plan` by default, or `none` to skip the plan card). See [CONFIGURATION.md §workflow](./CONFIGURATION.md#5-workflow) and [The planning session](#the-planning-session) below.

### Zero-ceremony entry (`splitbrief "feature"` shorthand)

**What it does.** `start` is the default command. A bare `splitbrief "feature"` invocation is equivalent to `splitbrief start "feature"`.

**How to use.**

```bash
splitbrief "fix the typo in README"
splitbrief "add JWT middleware" @design-notes.md
```

### `@file` context injection

Attach the text or an image the planner needs.

```bash
splitbrief "refactor authentication" @docs/design.md @screenshot.png
```

Use a readable file up to 10 MiB. Use a project-relative path, an absolute path, or one starting with `~/`. Text must use UTF-8. In the composer, quote spaces with `@"design notes.md"`. A bare `@word` with no matching file stays text.

In the CLI, put the feature description before the file arguments. If any attachment is refused, correct the path and send the request again. In the composer, a mid-run attachment goes to the seat receiving that message. A refused plain send keeps the draft. A refused `/steer` stays in the composer so you can correct it. See [Image attachments](#image-attachments) for image requirements.

A text-only BUILD seat receives the paths of readable images, and the Images row counts those paths. If an accepted image is missing when BUILD needs it, the run names the missing file and continues with the message and any readable attachments.

### Runner kinds

Set a seat to `kind: cli` to use an installed coding tool, or `kind: api` to use an OpenAI-compatible endpoint. See [Configuration](./CONFIGURATION.md#2-planner) for the keys.

Run `splitbrief doctor` to check the crew. Use `/refresh` if the app reports **Tool check failed** or **Tools not checked**. Select **None** in the REVIEW picker to run without review. Leave REVIEW linked to PLAN to use the planner for review.

### Run Readiness / Doctor

Run `splitbrief doctor` to check the config, chosen tools and repository. Correct blockers before you start. Read any warnings before you proceed.

```bash
splitbrief doctor
splitbrief doctor --json
```

Use `splitbrief doctor --probe-seat build` to make a small model call with the configured CLI seat. Ordinary `doctor` checks readiness without starting a session or sending a model prompt. See [the CLI reference](./CLI-REFERENCE.md#splitbrief-doctor) for output and exit codes.

### Validation pipeline + checkpoints

SPLITBRIEF runs the checks named in the plan. With `workflow.review: end`, each brief runs its own checks except renders. With `workflow.review: task`, each brief runs its own and due checks before its review. With end-of-run checks on, the project gate finishes on a copy of the run base before the first brief starts. SPLITBRIEF runs it again before final review.

Use `validation.end_checks: false` to skip the reviewer checks. Plan and brief checks still run. With REVIEW None, the run also skips plan checks and render checks.

```yaml
validation:
  end_checks: true
  test_command: npm test
```

Set `validation.test_command` to choose the command for planner `test` checks. See [check settings and command rules](./CONFIGURATION.md#4-validation). Read the changed files and check results before applying the run.

### Retry + consult

A failed or blocked brief goes straight to the planner. This also applies to a fix brief the reviewer wrote. The planner can guide a retry, replace or split the brief, re-run checks, or ask you for a decision.

If the planner cannot proceed, read its reason in **Needs you**. The panel offers actions such as **Try again**, **Skip brief** and **End run**. If the panel asks a question, type your answer before retrying.

### Final review by the review seat

After three fix rounds, you choose whether to spend another. The question shows the open findings, criteria and patch size. You can approve one round, keep fixing until review passes, or end the run. When the review offers **Accept as is**, the result records your acceptance and keeps the open findings.

REVIEW reads the completed change, the plan and the check results. The planner reviews unless you configure a separate reviewer. Set `workflow.review: task` for brief reviews during the build as well as a final review.

The plan names project checks for the final review. The review marks failures it can match at the run base as pre-existing. A reviewer can write fix briefs for open findings. Read the verdict, findings and check results before you apply the work.

Select **None** on the REVIEW seat to skip review and reviewer checks. See [Review configuration](./CONFIGURATION.md#2a-reviewer).

## Planning and specs

### Task Briefs (the planner-implementer contract)

**What it does.** The Task Brief is a self-contained executable contract for one slice — one verifiable change, whose files are listed under `files` and anchored by `file` — with nine semantic sections: Identity, Intent, Scope, Code Context, Implementation Plan, Validation, Constraints, Escalation, Evidence. A slice is often one file; the planner's budget is five files and roughly 150–200 changed lines. Persisted as `Task[]` in `state.json`; transported as `tasks.md`.

**How to use.** Briefs are compiled from the checked plan (`plan.json`) on every run. External tools consume the active brief by reading `.splitbrief/sessions/<id>/tasks.md` or the task list in `.splitbrief/sessions/<id>/state.json`. Brief hash metadata is recorded in evidence and drift artifacts when available; `state.json` task objects do not carry `briefHash`.

**Example (truncated `tasks.md`):**

```markdown
---
id: T001
title: Add JWT middleware
file: src/auth/middleware.ts
files:
  - src/auth/middleware.ts
  - tests/auth/middleware.test.ts
action: create
dependsOn: []
---
### Intent
...
### Validation
- tests/auth/middleware.test.ts passes
```

See [Task Brief](./MENTAL-MODEL.md#the-task-brief).

### The planning session

Run `splitbrief "your change"` to plan and build, or `splitbrief spec "your change"` to write the plan and briefs. The planner can ask up to two rounds of questions. Press Enter to take a default, or use **Write your own answer**. **Decide for me** takes the defaults and lets the run decide when it would otherwise ask you.

The run saves its planning files in `.splitbrief/sessions/<id>/`.

| File | What it contains |
|---|---|
| `plan.json` | The plan SPLITBRIEF uses. |
| `plan.md` | The plan you read on the plan card. |
| `tasks.md` | The Task Briefs compiled from the plan. |

### Plan checks

SPLITBRIEF checks the plan before it opens the plan card. The checks cover task dependencies, acceptance criteria and paths outside the project. If you set a prompt budget, SPLITBRIEF also checks whether the briefs fit it.

A failing plan goes back to the planner once. If the revised plan still fails, the run stops and lists the failures. Read the failures and give the planner a correction.

### The plan card

The plan card opens before the build and shows `plan.md`. Use the arrow keys to choose an action and press Enter.

| Action | What it does |
|---|---|
| Approve plan and start the build | Starts implementation and confirms the protected writes listed on the card. |
| Request changes | Sends your comment to the planner and opens the revised plan when it passes its checks. |
| Edit plan.json | Opens the plan editor. SPLITBRIEF checks the edited plan before using it. |
| End run | Closes the run and keeps the saved plan. |

Set `workflow.approve: none` to skip the card. Headless runs approve the card automatically. Pass `--allow-protected-writes` to confirm the exact protected writes listed there.

### Editing plan.json

On the plan card, choose **Edit plan.json** or press `Ctrl+E`. Use `Ctrl+S` to save. If the editor reports an error, correct the plan and save it again. A valid edit returns to the plan card.

Press `Ctrl+O` from the editor to open the file in an external editor. Set `VISUAL` to choose the editor. Save and close the file to return to SPLITBRIEF.

## Safety and control

### Stopping a run

Press Esc to open **Stop options**. Use the arrow keys to choose an action.

| Action | What it does |
|---|---|
| Stop now | Stops the active work and keeps ordinary and approved edits. An interrupted BUILD puts back its unconfirmed protected writes. In checkout mode, the warning names the backup under `.splitbrief/sessions/<id>/reverted/`. |
| Pause after this brief | Finishes the active brief and its checks, then pauses before the next one. |
| End run | Closes the run and preserves unapplied changes. If BUILD is still working on a brief, the changes of its current attempt go back. |

Press `Ctrl+C` to stop active work. Press `Ctrl+Q` or run `/quit` to stop, save and exit. Open the saved run with `splitbrief resume`. If Apply is writing, the app waits for it to finish.

### Seat fallback

**What it does.** Each seat can name a CLI fallback. Settings › Fallback is directly below Crew and has one row for PLAN, BUILD and REVIEW. With REVIEW None it has no REVIEW row. A row shows the fallback's seat identity, or `none · pause and ask`. An inherited REVIEW shows `= PLAN · …` and uses PLAN's fallback. A note shows a picker label such as `Unchecked`, `Unavailable`, or `Needs sign-in`, or says `same as the seat`. A `Needs sign-in` label on the fallback route blocks the automatic switch. Crew rows show no fallback line. Setup shows no fallback.

**How to use.** Press ⏎ on a Fallback row. The same tool/model picker opens with the title `<SEAT> fallback · tool, model, effort`. None is first and clears the fallback. The picker offers only CLI tools that the seat can host. It has the seat's model, effort and variant axes, with model-id axes in `fallback.model`. It refuses the seat's own identity with `<SEAT> runs <identity> now · choose another tool or model`. A typed custom model saves `fallback.model` only under `Custom fallback model · <SEAT>`.

When REVIEW follows PLAN, both picker screens show `REVIEW = PLAN · saving here gives REVIEW its own seat`. Saving, or clearing while PLAN has a fallback, copies PLAN's runner into a new `reviewer` block with the chosen fallback or none. PLAN stays unchanged. Presets keep each seat's fallback; a preset with no reviewer makes REVIEW follow PLAN, fallback and all. A preset replaces None.

**During a run.** An eligible sign-in refusal or usage limit can switch a seat to its configured fallback once per run. If the fallback needs sign-in, choose a ready tool in the recovery panel. When the old seat used a CLI, an automatic switch saves it as the new fallback. A manual switch keeps the saved fallback.

Seat selection flags on `continue` take precedence over a pending fallback for that invocation. Selecting the halted runner retries it without recording a switch. Without seat selection flags, a saved change to the halted runner takes precedence. A config edit that keeps the runner the same, such as a comment, leaves the fallback pending.

### Recovery stops

When the run stops at **Needs you** or **Seat down**, read the cause and choose one of the actions offered. If you leave, `splitbrief resume` opens the saved halt.

**Seat down** shows replacement tools found on PATH and their last known readiness. It indicates when a tool still needs a check.

**Actions.** Available actions are filtered per issue:

| Action | Current behavior |
|---|---|
| `retry-same-worker` | Retries the recorded PLAN or REVIEW step when the halt has no brief. For a parked BUILD attempt on a *Seat down* halt, keeps its files and attempt number. Other BUILD retries reset and rerun the matching brief. |
| `continue` | Offered only on a saved halt on a retired reason: resolves the halt, and the run goes on. |
| `skip-current-task` | Skips the brief and leaves dependent briefs for recovery. If every brief is skipped, the run ends without final review. The last Skip brief row warns you before it ends the run. |
| `end-run` | Closes through [the Apply and Discard rules](#apply-discard-and-undo), preserving unapplied workspace work first. Refuses an unfinished Apply: restore or retry Apply first. |
| `accept-as-is` | Records an Accept as is override at final review for every run, with the open findings and each red check. Not offered while an Apply input blocks. See [Accept as is](#accept-as-is). |
| `restore-backup` | Restores a partial Apply. See [Partial Apply recovery](#partial-apply-recovery). |
| `revise` | Queues the operator's correction for the next planner turn, then clears the halt. After a failed final review, it records the correction and sends the review's findings back through one more repair cycle. |
| `switch-seat` | A *Seat down* action, offered on `runner-usage-limit`, `runner-unauthenticated`, `implementer-recipe-invalid`, `implementer-left-isolation`, `runner-timeout-repeated`, `runner-check-failed`, `planner-call-failed` and `seat-protocol-error` when a fallback or another ready tool is offered. It moves the blocked seat and re-prepares the same session. A manual choice opens that seat's picker in the `seat` slot with the first candidate's model and effort drafted, and keeps the fallback. An automatic-switch intent applies the fallback with no picker and makes the old CLI seat its fallback, or leaves none for an old non-CLI seat. Closing the picker with no change leaves the halt open. |
| `retry-later` | A *Seat down* action, offered only when the halt names a reset. It sets the seat's wait to that reset and resolves the halt, so the run waits for the reset. |

Set the seat's fallback in Settings › Fallback, or write it in `.splitbrief/config.yaml` using [Configuration §fallback](./CONFIGURATION.md#fallback).

**Resume/headless.** `splitbrief resume` shows pending recovery before any planner or implementer call. A headless run with a pending recovery prints the recommended command on stderr and exits non-zero. The command names the run and project. A retry keeps `--plain` or `--json`. A terminal decision opens the panel, and the next line gives the instruction. In JSON, `recovery_required` includes the command, reason, task, files and available actions. `accept-as-is` answers a halt that offers Accept as is, and `--action apply-as-is` then applies the accepted run ([Accept as is](#accept-as-is)). `--action end-run` closes an open run, with or without a pending recovery, as End run does on the run screen. End run and Discard refuse an unfinished Apply: restore or retry Apply first. A run ready to apply closes `discarded` and keeps `run.patch`. `restore` takes `restore-backup` and answers only an `apply-partial` halt. `--on-seat-down halt|switch` on `start`, `resume` and `continue` decides whether a declared `fallback` moves a seat on a seat-down halt ([Seat down](./FEATURES.md#seat-fallback)).

### Accept as is

If final review fails, choose **Accept as is** only when you want to keep the result with its findings and failed checks. Your acceptance stays with the open findings. In an isolated run, Apply asks you to confirm again before it writes. Resolve any blocking Apply conflict first.

In a script, use the offered **Accept as is** command. To apply the accepted workspace changes, use the subsequent Apply command. See [continue](./CLI-REFERENCE.md#splitbrief-continue).

### Apply, discard and undo

While Apply writes, wait for it to finish before you leave the run.

An isolated run waits for **Apply** or **Discard** after a passing review, or after the build when REVIEW is None. Apply merges the result with your current checkout. If Apply reports a conflict, inspect and resolve the named files before you retry.

Discard preserves the changes in the run's `run.patch`. Use `/run reject confirm` after Apply to restore eligible files from the Apply backup. Files you edited after Apply stay as they are.

### Partial Apply recovery

If an Apply stops part way, select **Re-run Apply** to finish or **Restore backup** to undo the partial write. Resolve the partial Apply before you end or discard the run.

### Where the implementer works

**What it does.** `workflow.isolation` chooses the workspace a run opens before planning. `worktree` (the default) gives the run one linked git worktree. `staged-copy` gives it one project copy. Both deliver the result to your checkout at Apply. `none` ("your checkout") lets the implementer edit your checkout directly: validation and review run there, and a passing review, or the end of a REVIEW None run, closes the run with no Apply. In `none`, a Git write during a call halts `checkout-changed`. Multiple checkout runs can write at the same time. A revert preserves and names files whose changes it cannot attribute.

**How to use.** Set the key in `.splitbrief/config.yaml`; `splitbrief init` does not write it. In Settings, highlight `Isolation` and press Space to cycle the choices. Details and trade-offs: [CONFIGURATION.md §5](./CONFIGURATION.md#implementer-isolation).

### Protected-path confirmation

The plan card lists protected writes that approval confirms. A protected write that the approved plan did not confirm asks during the build. Read the operation and exact path before confirming. If you decline, SPLITBRIEF restores the file in the run workspace.

Headless runs can use `--allow-protected-writes` to confirm the exact listed writes when approving the plan. An unconfirmed protected write fails with `APPROVAL_REQUIRED`. See [CLI reference](./CLI-REFERENCE.md#headless-event-stream---json).

### Snapshots (advanced run safety)

**Run result.** A passing workspace review makes the run ready to apply. [The result menu](#run-result-menu) offers Apply, Show diff and Discard when files changed. With no changed files it offers Close run. [`/run`](./SLASH-COMMANDS-REFERENCE.md#run-acceptreject) provides the command path and defines compatibility with older snapshot-ledger runs.

**Excluded paths.** `.git/`, `.splitbrief/`, `node_modules/`, `.trees/` are non-negotiably excluded. Including them would cause exponential snapshot growth. The run's own isolation worktree lives outside the project tree entirely (`$XDG_STATE_HOME/splitbrief/trees/...`, default `~/.local/state/...`), so the snapshot walker never sees it.

### Drift detection (final review)

**What it does.** Before final review, the orchestrator computes a deterministic drift report. The orchestrator compares the Task Brief with the actual git diff and the captured brief diffs. Findings include out-of-scope file edits, missing target files, orphan diffs, and changes from failed tasks.

**How to use.** The orchestrator always runs drift detection. It saves the report as `.splitbrief/sessions/<id>/drift-report.json`. It includes the report in the final review prompt under `## Deterministic Drift Report`. The `drift_report` event carries `passed`, `errorCount`, `warningCount`, and `findings`.

The summary of a closed run shows a `Scope` row with the counts, such as `1 error · 1 warning`, when the report found an error or a warning. The whole record of the run always has a `Scope` row: `clean`, the counts, or `not checked`.

**When to use.** No setup needed; the report is the deterministic input to the planner reviewer's qualitative judgment. SPLITBRIEF has no cross-task drift chains and no drift score. The configuration loader ignores the retired `workflow.driftChainThreshold` key and emits one notice.

### Checks log

Open the **Checks log** from the review to see the commands and results for plan, brief and reviewer checks. Read the failure detail to see whether SPLITBRIEF matched it to a failure at the run base. See [Pre-existing failures](./CONFIGURATION.md#pre-existing-failures).

## TUI features

### Slash commands palette

Type `/` to complete a command. Press `Ctrl+P` to search available commands and actions. `/exit` runs `/quit`, `/model` runs `/crew`, and `/new` runs `/home`.

See the [slash command reference](./SLASH-COMMANDS-REFERENCE.md) for command examples and shortcuts.

#### Image support for PLAN and REVIEW

| Seat | Image input |
|---|---|
| Claude Code CLI | Image content on stdin |
| Codex, OpenCode, Kilo Code | File flag |
| Cursor, Command Code, Antigravity | File path |
| API | When detection reports that the model supports images |

A CLI model listed as text-only cannot receive images. If the listing gives no image capability, the tool determines whether the seat accepts images.

Use `/image` to attach a file to PLAN. If PLAN cannot receive images, use `/crew plan` to choose a seat that can.


Full reference: [SLASH-COMMANDS-REFERENCE.md](./SLASH-COMMANDS-REFERENCE.md).

### Command palette overlay (Ctrl+P)

**What it does.** Fuzzy search across slash commands, skills, live tasks, recent sessions, and user-defined custom actions. A row whose name you type in full comes first, and a command of that name comes before a skill, task, session or custom action of the same name. Then come the rows whose name starts with what you typed, then the other matches. A skill row is ranked on the skill's name, without the `Skill ·` word. Inside each of these groups, recently used items rank higher (in-memory MRU).

**How to use.** Press `Ctrl+P` or enter `/palette` in the composer. Use the arrow keys and Enter to select a command. Press Esc to dismiss.
To search a command description, type parts of words or their initials. For example, `bps` finds "Browse past sessions".

**Configuration.** Add custom entries. SPLITBRIEF ignores entries that name an unknown slash command.

```yaml
palette:
  customActions:
    - id: briefs
      label: "Show briefs"
      command: /tasks
```

### Help overlay (`Ctrl+/`)

Help lists the commands and key bindings you can use on the current screen.

### Sessions picker

Run `/sessions` or select a recent session from Home. The list shows whether the run is active, ready, waiting, stopped or closed. Select a run to read its transcript or continue it.

### Settings overlay

Use `/settings` to edit Crew, Fallback and workflow defaults. Changes save to `.splitbrief/config.yaml`. Read the help of the selected row at the bottom of the panel. Use **Context length** to set a prompt budget.

Use **Isolation** to set where the next run writes files. Use **Review cadence** to choose review after each brief or at the end. See [Configuration](./CONFIGURATION.md#5-workflow).

### Settings ∋ Crew

Use `/crew` to open the Crew section. Use `/crew plan`, `/crew build` or `/crew review` to open a seat directly. The Crew rows show which tools and models you saved.

### Seat pickers

Select a tool, then a model. The picker shows options such as effort when the tool and model offer them. Use **Add custom model** to enter an exact model ID.

If a tool needs sign-in, sign in using its CLI and press `Ctrl+R` to check again. Use `/refresh` to check all tools. Rows marked **Stale** came from an earlier model list.

### Build progress block

The build screen counts completed briefs and shows the active tool or check. While a base check runs, the counts line shows its check ID and elapsed time, for example `Base re-run V1 0:42`. If a tool is quiet, the status shows how long it has sent no output. Open [Troubleshooting](./TROUBLESHOOTING.md) if the build stops.

### Workflow sidebar

The workflow sidebar shows briefs and the active crew when the terminal has room. Run `/sidebar` to toggle it or `/tasks` to open the brief list.

### Input footer

Use the composer to queue a message for the active seat. If you stop and continue the same call with an empty composer, it keeps your last correction and its attachments. Use `/steer <text>` to send a correction now. See [the slash reference](./SLASH-COMMANDS-REFERENCE.md#steer-text) for how this works during a call or a pause.

### Run result menu

An isolated run that is ready to apply offers **Apply**, **Show diff** and **Discard**. Use the arrow keys to choose a row and Enter to confirm. If there are no changes, the menu offers **Close run**.

**Show diff** opens the patch using your configured editor or pager. **Apply as is** asks you to confirm the open findings and failed checks. See [Apply, discard and undo](#apply-discard-and-undo).

### Run screen at rest

Open a saved run with `/sessions` to read its transcript. Press Enter to continue a resumable run, or give it a correction.

In an interactive terminal, `splitbrief continue <id>` and `splitbrief resume <id>` open a ready run at its [result menu](#run-result-menu).

A second terminal can watch a run with `splitbrief resume <id>`. The original terminal keeps control while it drives the run. An applied, discarded or ended run opens for inspection.

### Terminal colours

The TUI follows the terminal. At fullscreen startup, it reads the background through OSC 11, then `COLORFGBG`. It uses dark when neither is known. There is no theme setting. The project config is shared, and the colours belong to each person's terminal.

Every colour resolves per colour level to a readable value against that background. No text is faint.

Plain commands (`status`, `spec`, `review`, snapshot diffs, the crash line) do not probe. They use `COLORFGBG` when it is set. Otherwise, they use the terminal's own 16 colours.

---

## Hooks (user-declared shell commands)

### Lifecycle hook events

**What it does.** Lifecycle hook events fire user-declared shell commands. `pre_*` hooks block the next action. `post_*` and `on_*` hooks run asynchronously. Automatic seat recovery can continue while hooks run. A headless command waits for `on_halt` and `on_error` hooks before exiting after a failure.

**How to use.** Declare in `.splitbrief/config.yaml` under `hooks:`. Full list:

| Event | When |
|---|---|
| `pre_planning` | Before any planner phase starts |
| `pre_task` | Before each implementer task |
| `post_task` | After each successful task |
| `pre_validation` | Before a brief runs its checks |
| `post_validation` | After a brief's checks ran |
| `pre_escalation` | Before the planner's consult; a denial raises `retry-exhausted` |
| `on_error` | Any unrecoverable engine error |
| `on_halt` | A recovery issue is raised — carries `sessionId`, `taskId`, `reason`, `recommendedAction` and the full `resumeCommand` for the project. Headless actions from the run screen use `--json`. Terminal decisions open the panel |
| `on_complete` | `workflow_complete` event |

```yaml
hooks:
  post_task:
    - command: ".splitbrief/hooks/record-completed.sh"
      args: ["${event.taskId}"]
      on_failure: warn
```

**Trust.** Hook configs are sha256-hashed and prompted on first use; in CI pass `--allow-hooks`. Each hook run inherits user shell privileges. Full reference: [HOOKS-CONFIG.md](./HOOKS-CONFIG.md).

---

## Headless mode

### `splitbrief start --json`

Use `splitbrief start --json "your change"` to run without the TUI. The command writes newline-delimited JSON to stdout. Use `--plain` for human-readable lines.

Headless runs approve the plan card and use available defaults for questions. When a run needs a decision, the CLI prints how to continue. See the [headless CLI reference](./CLI-REFERENCE.md#headless-event-stream---json).

## Operational extras

### `splitbrief status` and `splitbrief init`

**What it does.** `init` is the interactive setup that writes `.splitbrief/config.yaml` (or rewrites it with `--reconfigure`). `status` reads the default run without acquiring its lock.

```bash
splitbrief init [--reconfigure]
splitbrief status
splitbrief doctor [--json] [--probe-seat <plan|build|review>]
```

### `splitbrief resume` / `splitbrief continue`

Continue an open run from its saved step, inspect a closed run, or watch a run another terminal drives. A ready run opens at its result menu in an interactive terminal. After the other process exits, you can press Enter to continue the run. See [run status](./MENTAL-MODEL.md#sessions-and-persistence) and [CLI options](./CLI-REFERENCE.md#splitbrief-resume).

Inside the project, you can type the shorter commands.

```bash
splitbrief resume                                  # the default run
splitbrief continue 2026-05-01-add-auth             # a named run
splitbrief continue --action retry --json           # answer the default run’s halt
splitbrief continue --action end-run                # close the default run
```

For backends without native session resume, the planner context is rebuilt from `session.jsonl`.

### Text selection and copying

In fullscreen, drag with the mouse or touchpad to select visible text in the composer, transcript or workflow panels. Releasing the drag copies that text to the clipboard. Wheel scrolling and ordinary clicks remain available. Selection does not edit the draft.

`Ctrl+C` copies an active selection, clears its highlight, and reports the copy result. The next press stops active work, clears your focused draft on Home or in a run at rest, or arms the quit confirmation. On macOS, `Cmd+C` is usually handled by the terminal itself. The text is already copied on release, so the usual drag, `Cmd+C`, `Cmd+V` sequence works without a custom terminal keymap. Terminals that forward `Cmd+C` using the extended keyboard protocol can also request a copy directly.

Incoming output cannot replace the text being selected: the display holds still during the drag while the workflow continues, then catches up on release. The highlight survives updates to other text and clears if the selected content changes. Typing, paste, `Esc`, scrolling or resizing clears it. `--no-mouse` leaves selection to the terminal instead.

### Image attachments

Use `/image screenshot.png` or attach an image with `@screenshot.png`. Use `/image list` to see attachments and `/image remove 1` to remove the first. You can also drop an image into a supported terminal. Remove a dropped or pasted image by deleting its `[image #1]` marker.

Use PNG, JPEG, GIF, WebP or BMP files up to 10 MiB. If the app says PLAN cannot see images, choose a vision model with `/crew plan`. See [Image support](#image-support-for-plan-and-review).

### Skills

Use `/skills` to choose instructions for the run. To select skills by ID, use `/skills testing-standards` in the app or pass `--skills testing-standards` on the command line.

SPLITBRIEF saves the selection with the run. Pass `--skills` when you continue to override that selection for the invocation. See [the slash reference](./SLASH-COMMANDS-REFERENCE.md#skills) for delivery and [Skills](./SKILLS.md) for installing the standalone pipeline skills.

## See also

- [Mental model](./MENTAL-MODEL.md#the-task-brief) — Task Brief v1, checks log, drift report.
- [CONFIGURATION.md](./CONFIGURATION.md) — every config field, default, and validation rule.
- [SLASH-COMMANDS-REFERENCE.md](./SLASH-COMMANDS-REFERENCE.md) — slash command reference, dispatch, phase guards.
- [HOOKS-CONFIG.md](./HOOKS-CONFIG.md) — workflow hooks: events, schemas, trust, security.
- [ARCHITECTURE.md](https://github.com/b4r7x/splitbrief/blob/main/docs/ARCHITECTURE.md) — code-level inventory, event union, persistence layout.
- [API-KEYS.md](./API-KEYS.md), [TROUBLESHOOTING.md](./TROUBLESHOOTING.md#diagnostic-modes).
