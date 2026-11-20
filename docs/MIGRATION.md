# Migration guides

## Removal of usage analytics

For headless JSON from `start --json`, `resume --json`, and `continue --json`, remove handlers for `cost_update` and `runner_call_usage` and remove reads of token counts and costs. Use `task_settled` for the method, retry count, seat, and route of a brief execution.

For hooks, remove reads of token counts and costs from hook arguments. Use `post_task` to read the method and retries of a successful task with `${event.method}` and `${event.retries}`. See the [hook payloads](./HOOKS-CONFIG.md#hook-events).

Older runs still open from their saved files. Older configuration files can contain `workflow.show_spend`. SPLITBRIEF ignores it, and you can delete the entry.

Two releases changed enough to need one. The [run contract](#the-run-contract-2026-09) is the recent one; the EventBus release is below it. For the main changes of each release, see [`CHANGELOG.md`](../CHANGELOG.md) at the repository root.

---

## The run contract (2026-09)

A run is now a durable, continuable record until the user closes it. Nothing resets to `idle`, gates no longer reject, and budget gating is gone. Existing session directories and configs still load; the changes below are for integrators and for anyone with scripts or saved configs naming the old vocabulary.

### Action renames

| Was | Now |
|---|---|
| `CANCEL` | `CLOSE_RUN` — records `closed: { at, as: 'ended' }`, clears the park and the halt, leaves `phase` alone |
| `REJECT_SPEC` / `REJECT_PLAN` / `REJECT_BRIEFS` | deleted. A gate offers Approve · Request changes · Edit · End run; anything else re-opens it |
| `CONSTITUTION_CHECK_FAIL` | deleted — a hard violation raises a `constitution-check-failed` recovery instead |
| `ABORT_PENDING_RECOVERY` | deleted — `end-run` closes the run through `CLOSE_RUN` |
| `ACKNOWLEDGE_BUDGET_PAUSE` | deleted with budget gating |
| `ABORT_TURN` / `CONTINUE_TURN` | replaced by `INTERRUPT_STEP` / `RESUME_STEP`, which record *which* step was cut and where |
| `resetToIdle` | deleted. `idle` is the pre-`START` phase; nothing returns to it |
| recovery action `abort-workflow` | `end-run` |
| recovery reason `implementer-timeout-repeated` | `runner-timeout-repeated` |

New actions: `CLOSE_RUN`, `INTERRUPT_STEP`, `RESUME_STEP`, `BEGIN_PLANNING`. New recovery reasons: `planner-call-failed`, `planner-returned-no-briefs`, `constitution-check-failed`, `brief-review-no-progress`, `brief-quality-unrepaired`. New recovery actions: `revise`, `revise-spec`.

`spec_rejected` and `plan_rejected` keep their wire names so old logs replay; they now record that a gate ended the run rather than approving it. The `recovery_resolved` outcome literal for `end-run` is still `aborted`, for the same reason. A gate that passes publishes `spec_approved`, `plan_approved` or `briefs_approved`; `spec_approved` and `briefs_approved` are new event types. End run at the briefs gate publishes the new `briefs_rejected`.

### Removed events

`cost_prediction`, `budget_warning`, `budget_paused`, `budget_exceeded`. A consumer that switched on them should drop those arms; `cost_update` is unchanged and is the only spend event. New: `turn_interrupted` carries an optional `at` (`mid-step` | `boundary`; a stop at a gate is `boundary`, because it cuts nothing) and an optional `step`, the step the stop parked, and `replay_started` / `replay_complete` wrap a log read back into an event array.

### Removed config keys

`workflow.maxBudget`, `workflow.budgetPauseThreshold`, `workflow.costGate`, `implementerProfiles.profiles.*.costTier`, `implementerProfiles.profiles.*.pricePer1M`, and the `implementer.model: auto:cheapest` marker. Each is a load error, not a silent ignore — see [CONFIGURATION.md §Removed config keys](./CONFIGURATION.md#removed-config-keys). New: `workflow.showSpend` (default `true`).

### `Session.status` values

`open` | `complete` | `ended`, derived by `deriveRunStatus` rather than taken from the exit path. The legacy literals `interrupted`, `failed` and `cancelled` still parse and map to `open` (`failed` additionally sets `stop: 'stopped'`). A row also carries optional `phase`, `mode` and `stop` (`waiting-for-you` | `stopped`); an older row's `paused`, `waiting`, `halted`, `input-required`, `failed` or `interrupted` reads as the kind it put the run in.

`WorkflowState` gains three optional fields — `closed`, `interruptedStep`, `lastFailure` — with no `stateVersion` bump; a state written before them reads identically. `budgetPauseAcknowledgedAtCost` joins the legacy strip list.

### Planner interface

`Planner.plan()` and `Planner.quickPlan()` are gone, and with them `PlanOptions`. The `runPhase()` call that replaced them is gone too: a planner implements `typedCall()`, and the planning session calls it through `requestTyped` with `PlanAnswerSchema`, so each turn returns typed questions or a typed plan. See [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md).

### Removed UI surface

The summary screen is gone, and with it the `summary` route, `loadSummaryContext` and the resume verdict module. A run that stops stays on the run screen; a closed run ends its own transcript with a summary of the run. The cost drilldown overlay, its `Ctrl+G` binding and the `/cost` command are also gone.

### Removed commands and flags

Each removed name fails with a message that names its replacement or says why it is gone.

| Was | Now |
|---|---|
| `splitbrief approval list` / `clear` | Nothing. A write to a protected path asks once per run, so there are no grants to list or clear |
| `--mode` | Nothing. Every run plans in one session |
| `--approve` | `workflow.approve` (`plan` or `none`) in the config |
| `/attach`, `/detach` | `/image <path>`, `/image remove <index\|id>` |
| `/effort` | The seat picker: `/crew plan`, then ⏎ on the model |
| `/accept-run`, `/reject-run` | `/run accept`, `/run reject confirm` |
| `/config` | `/settings` |
| `/planner`, `/implementer`, `/reviewer` | `/crew plan`, `/crew build`, `/crew review` |
| `/compact-transcript` | Nothing. The transcript compacts itself as the context window fills; `workflow.compactionFormat` sets the format |
| `/export`, `/handoff` | Nothing. A run leaves its artifacts in `.splitbrief/sessions/<id>/` |
| `/yolo` | Nothing. Only a write to a protected path asks |
| `/mode` | Nothing. Every run plans in one session |
| `/revise-spec`, `/revise-plan` | Request changes on the plan card, or a typed `comment <text>` |
| `/approval` | Nothing. A write to a protected path asks once per run |

`--mode` and `--approve` fail with exit code 1 before any work starts. A flag value is skipped, so `--planner-args --mode` still reaches the planner tool's own `--mode`.

---

## EventBus architecture (2026-04-20 release)

## TL;DR

If you're a **user** of SPLITBRIEF (running `splitbrief start ...` from the CLI), no action needed. Existing config and session files work unchanged.

If you're an **integrator** (building on the engine API):
- `OrchestratorCallbacks.onEvent` is gone. Subscribe to the EventBus via `_eventSink` instead, or write a sink module.
- Legacy `appendEvent` removed; use `appendEngineEvent`.

## Config schema additions

All optional. Add only if you want the feature.

### Hooks
```yaml
hooks:
  pre_task:
    - command: "npx"
      args: ["prettier", "--check", "${event.file}"]
```

First run with hooks defined will prompt for trust. CI: pass `--allow-hooks`.

## CLI flag additions

- `--json` (start, resume, continue) — headless NDJSON mode
- `--allow-hooks` (start, resume, continue, spec) — trust hooks without prompting

## Breaking changes for integrators

If you wrap SPLITBRIEF programmatically (not as CLI):

- **Event subscription replaced `callbacks.onEvent(event)`.** There are two supported paths:
  1. Pass `_eventSink: (event: EngineEvent) => void` in the `runWorkflow` config — the sink is subscribed to the internal bus at workflow init and receives every event.
  2. Add a custom sink module next to the shipped JSONL, logger and stdout JSON sinks, then wire it where the run sets up its sinks. UI-facing sinks belong outside the engine; the shipped TUI sink is part of the workflow UI.
  The existing on-disk append remains available via the JSONL sink and `appendEngineEvent(ref, event)`. The JSONL sink is unchanged by the 2026-04-20 release.
- **`TuiEvent` and `OrchestratorEvent` are removed.** Use the `EngineEvent` alias; its discriminated-union schema (`EngineEventSchema`) is the single source of truth. Workflow sub-stores consume `EngineEvent` directly; the workflow-TUI sink (`tuiSink`) is a pass-through, not a mapper.
- `EngineEvent` variant names are snake_case (e.g. `task_started`, not `task-start`).

If you query session JSONL files programmatically:
- Event `type` strings are now snake_case throughout (was already snake_case in JSONL — no change).

## New CLI surface

- `splitbrief start --json "..."` runs the workflow without the Ink TUI and streams `EngineEvent` as NDJSON on stdout. `resume` and `continue` support the same headless mode for interrupted sessions.
- `--allow-hooks` bypasses the interactive hook-trust prompt — required in CI / non-TTY.

## Headless mode (--json flag)

New `--json` flag on workflow commands. Disables the Ink TUI, emits an NDJSON `EngineEvent` stream on stdout (one JSON document per line, parseable by `jq` or any NDJSON consumer), approves the plan card unattended, answers each planner question with its default (a question without a usable default writes an `input_required` record and exits non-zero), refuses a write to a protected path because no one is there to confirm it, and emits recovery before exiting non-zero.

Exit codes:
- `0` — workflow completed successfully (`workflow_complete` emitted).
- non-zero — workflow failed; the value reflects the `exitCode` carried by the terminal event. Cancellation, unrecoverable errors, and validation exhaustion each map to distinct non-zero codes.

Use case: CI integration, logging pipelines, headless servers, agent-to-agent handoff.

Example:

```bash
splitbrief start --json "feature-name" | jq .
splitbrief start --json --allow-hooks "feature-name" > run.ndjson
splitbrief resume --json
```
