# Migration guides

## Removal of usage analytics

For headless JSON from `start --json`, `resume --json`, and `continue --json`, remove handlers for `cost_update` and `runner_call_usage` and remove reads of token counts and costs. Use `task_settled` for the method, retry count, seat, and route of a brief execution.

For hooks, remove reads of token counts and costs from hook arguments. Use `post_task` to read the method and retries of a successful task with `${event.method}` and `${event.retries}`. See the [hook payloads](./HOOKS-CONFIG.md#hook-events).

Older runs still open from their saved files. Older configuration files can contain `workflow.show_spend`. SPLITBRIEF ignores it, and you can delete the entry.

## The run contract (2026-09)

A run is now a durable, continuable record until the user closes it. Update scripts that use the commands or flags below.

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

## Headless output and hooks

Use `splitbrief start --json "your change"` to stream newline-delimited JSON. Read [CLI reference](./CLI-REFERENCE.md#headless-event-stream---json) for record types and exit codes.

Use `--allow-hooks` in a script to grant project hooks for the run. See [Workflow hooks](./HOOKS-CONFIG.md) for hook arguments and responses.

## Config changes in version 3

Remove a retired key when the loader reports it. Replace a rejected key or value before you run again.

### Retired keys that still load

| You had | Notice | What to do |
|---|---|---|
| `workflow.mode` (any value, including the older `instant` and `full`) | `workflow.mode was retired and is ignored: every run plans in one session. Delete workflow.mode.` | Delete the key. |
| `workflow.approve: all`, `spec` or `default` | `workflow.approve "<value>" was retired; using "plan": the plan waits for your approval before the build. Set approve to plan or none.` | Set `approve: plan`, or delete the key: `plan` is the default. |
| `workflow.task_review` (`taskReview`) | `workflow.task_review was retired and is ignored: the build no longer stops for your review after each brief. Delete workflow.task_review.` | Delete the key. |
| `workflow.brief_review` (`briefReview`, any value, including `rich`) | `workflow.brief_review was retired and is ignored: you review the briefs on the plan card. Delete workflow.brief_review.` | Delete the key. |
| `workflow.speckit` (the whole block) | `workflow.speckit was retired and is ignored: every run plans in one session. Delete workflow.speckit.` | Delete the block. |
| `approval.tiers` (the whole block, any key) | `approval.tiers was retired and is ignored: a write to a protected path always asks, and no other write does. Delete approval.tiers.` | Delete the block. |
| `approval.allowed_paths` (`allowedPaths`) | `approval.allowed_paths was retired and is ignored. Remove approval.allowed_paths or approval.allowedPaths from your config.` | Delete the key. |
| `approval.enabled` (any value) | `approval.enabled was retired and is ignored: a write to a protected path always asks, and no other write does. Delete approval.enabled.` | Delete the key. |
| `workflow.drift_chain_threshold` (`driftChainThreshold`) | `workflow.drift_chain_threshold was retired and is ignored: SPLITBRIEF no longer scores drift chains; the reviewer reads the files a brief touched but did not suggest. Delete workflow.drift_chain_threshold.` | Delete the key. |
| `workflow.max_retries` (`maxRetries`) | `workflow.max_retries was retired and is ignored: the planner decides every retry. Delete workflow.max_retries.` | Delete the key. The planner's consult follows every failed attempt. |
| `codebase` (the whole block) | `codebase was retired and is ignored. Delete codebase.` | Delete the block. |
| `escalation` (the whole block, any key) | `escalation was retired and is ignored: the planner's consult replaces the intermediate tier. Delete escalation.` | Delete the block. |
| `validation.typecheck`, `validation.lint`, `validation.test` (any value) | `validation.<key> was retired and is ignored: the plan names the project gate, and validation.end_checks turns it on or off. Delete validation.<key>.` | Delete the keys. Set `validation.end_checks: false` to run no reviewer check. Plan and task checks still run. |
| `validation.typecheck_command`, `validation.lint_command` (`typecheckCommand`, `lintCommand`) | `validation.<key> was retired and is ignored: the plan names the project gate, and validation.end_checks turns it on or off. Delete validation.<key>.` | Delete the keys. The planner names the type check and the linter in the project gate, from the project's own scripts and CI. |
| `validation.approve_checks` (`approveChecks`, any value) | `validation.approve_checks was retired and is ignored: the plan names the project gate, and the plan card shows it. Delete validation.approve_checks.` | Delete the key. The plan card shows the gate commands before the build. |

### Removed identities

| You had | Load error | Migration |
|---|---|---|
| `kind: agent-sdk` | `Runner kind "agent-sdk" was removed. Use kind: cli or kind: api.` | `kind: api` against your own endpoint — set `provider`/`service` to your own name, plus `offering`, `apiBase`, and an inline `apiKey`. |
| `provider:` `anthropic`, `deepseek`, `groq`, `openai`, `openrouter`, `together` | `API provider "<id>" was removed. Configure it as a custom endpoint: set provider/service to your own name plus apiBase and an inline apiKey (docs/CONFIGURATION.md).` | Same custom-endpoint shape as above — see [API configuration](./CONFIGURATION.md#kind-api). The removed id is refused even though custom names are otherwise free, so pick a new one. |
| `tool: aider` | `CLI tool "aider" was removed; supported tools are <the tools that seat accepts>.` | Choose another CLI tool. |

### Removed config keys

A version 3 config fails to load if it contains any key or value below. SPLITBRIEF lists each problem in the same error message.

| You had | On load | Replacement |
|---|---|---|
| `workflow.persistTranscript` | rejected — `workflow.persistTranscript: Unknown config key …` | None. The transcript and `session.jsonl` are always written; persistence is no longer a policy. |
| `hooks.builtin` | rejected — `hooks.builtin: Unknown config key …` | None. The built-in hook bundle is gone; write the check as a hook (see [Hooks](./HOOKS-CONFIG.md)). |
| `hooks.pre_compact` | rejected — `hooks.pre_compact: Unknown config key …` | None. Transcript compaction is automatic and does not fire a hook. See [Hook events](./HOOKS-CONFIG.md#hook-events). |
| hook entry `kind: module` | rejected — `Invalid input: expected "command"` | Use a hook with an executable and arguments (see [Hooks](./HOOKS-CONFIG.md)). |
| `approval.headless` | rejected — `approval.headless: Unknown config key …` | Remove the key. For a headless run, use `--allow-protected-writes` to confirm the exact writes listed in the plan. See [Approval](./CONFIGURATION.md#9-approval). |
| `sessions.scope: global` | rejected — `Invalid input: expected "project"` | Remove the `sessions` block. SPLITBRIEF stores sessions in the project's `.splitbrief/` directory. |
| `trust` (the whole block, `trust.customRenderers`) | rejected — `trust: Unknown config key …` | None. Custom renderers are gone; nothing reads the flag. |
| `otel` (the whole block) | rejected — `otel: Unknown config key …` | None. The OpenTelemetry sink, its packages and `--otel-exporter` are gone; use the JSON event stream (`--json`) or a `post_task` hook. |
| `snapshots` (the whole block, including `snapshots.auto.*`) | rejected — `snapshots: Unknown config key …` | None. Snapshots are still taken as the baseline for change detection and for `/run reject`; the trigger points are fixed, not configurable, and there is no `splitbrief snapshot` command. Checkout rejection compares the baseline, the recorded run snapshot and the current files. It restores only recorded run changes that still match the run snapshot and leaves later user edits intact (see [`SLASH-COMMANDS-REFERENCE.md`](./SLASH-COMMANDS-REFERENCE.md)). |
| `plannerEstimateReview` | rejected — `plannerEstimateReview: Unknown config key …` | None. The estimate-review gate is gone; the plan card (see [workflow settings](./CONFIGURATION.md#5-workflow)) is the remaining stop before implementation. |
| `autoSplitOverflow` | rejected — `autoSplitOverflow: Unknown config key …` | None. An overflowing task is reported rather than split automatically; re-plan or narrow the feature description. |
| `compiler` (the whole block) | rejected — `compiler: Unknown key "compiler" — briefs compile from the plan directly; remove the "compiler" block.` | None. Briefs compile from the plan directly. |
| `workflow.maxBudget` (`max_budget`) | rejected — `workflow.maxBudget: Unknown config key …` | None. |
| `workflow.budgetPauseThreshold` (`budget_pause_threshold`) | rejected — `workflow.budgetPauseThreshold: Unknown config key …` | None. There is no budget pause to threshold. |
| `workflow.costGate` (`cost_gate`) | rejected — `workflow.costGate: Unknown config key …` | None. The cost-approval gate is gone; the plan card (see [workflow settings](./CONFIGURATION.md#5-workflow)) is the remaining stop before implementation. |
| `implementerProfiles.profiles.*.costTier` (`cost_tier`) | rejected — `cost_tier: Unknown config key …` | None. Routing is by capability — context window, then name — never by price. |
| `implementerProfiles.profiles.*.pricePer1M` (`price_per1_m`) | rejected — `price_per1_m: Unknown config key …` | None. Profiles carry no price. |
| `authChannel` (`auth_channel`) in a `cli` runner block: `planner`, `reviewer`, `implementer` or `implementerProfiles.profiles.*` | rejected — `planner.authChannel: Unknown config key …` | None. Remove the line. SPLITBRIEF runs each tool with the sign-in that the tool already has. |

`implementer.model: auto:cheapest` does not fail the load. Nothing parses the marker any more, so the loader keeps `auto:cheapest` as a literal model id. The run then asks the tool or the endpoint for a model with that id. Name a concrete model, or write `auto` to use the tool's own selection.
