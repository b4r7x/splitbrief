# SPLITBRIEF Configuration Reference

Complete reference for `.splitbrief/config.yaml` — the single declarative file that wires SPLITBRIEF to your planner, reviewer, implementer, validation tools, workflow gates, and hooks.

This document is a field-by-field reference. See [Features](./FEATURES.md#the-plan-card) for plan approval. See [HOOKS-CONFIG.md](./HOOKS-CONFIG.md) for hooks.

---

## 1. File location, format, and lifecycle

Edit `.splitbrief/config.yaml` in your project root. SPLITBRIEF creates it when you save Setup or run `splitbrief init`.

Set `version: 3`. Use camelCase or snake_case for keys. If both spellings occur in the same map, the later value wins. For that run, CLI flags override the corresponding config values. Run `splitbrief doctor` to check the result.

The first save adds `.splitbrief/` to `.gitignore` if Git does not already ignore it. Keep credentials out of version control. If the file is writable by other users, run `chmod 600 .splitbrief/config.yaml`.

| Setting | Use it to |
|---|---|
| [`planner`](#2-planner), [`reviewer`](#2a-reviewer), [`implementer`](#3-implementer) | Pick tools and models for PLAN, REVIEW and BUILD. |
| [`implementerProfiles`](#optional-implementerprofiles), [`fallback`](#fallback) | Choose alternate tools or models. |
| [`validation`](#4-validation) | Control checks and their time limits. |
| [`workflow`](#5-workflow) | Set approval, review cadence and isolation. |
| [`hooks`](#8-hooks), [`approval`](#9-approval), [`palette`](#10-palette) | Run commands around a workflow, handle rejected writes and customize the palette. |

Top-level shape:

<!-- config-shape-sketch -->
```yaml
version: 3
planner:        { kind: cli|api, ... }
implementer:    { kind: cli|api, ... }
reviewer:       { kind: cli|api, ... }   # optional; planner reviews when absent; none turns the review off
implementerProfiles:
  default: codex-small
  profiles: { codex-small: { kind: cli, ... }, small-cloud: { kind: api, ... } }
validation:     { end_checks, test_command, render, ... }
workflow:       { approve, git, isolation, ... }
hooks:          { pre_task, post_task, ... }
palette:        { customActions: [...] }
approval:       { feedRejectionsToPlanner }
```

---

## 2. `planner`

The planner reads the project and writes the plan. Set `kind: cli` for a coding CLI or `kind: api` for an OpenAI-compatible endpoint.

### Common generation fields

| Field | Type | Default | Description |
|---|---|---|---|
| `model` | string | — | Model identifier, or `auto`. Planner: optional. Implementer: required for `api`; optional for `cli`, where you can omit the field or set `model: auto` to let the tool choose (see [CLI configuration](#kind-cli)). |
| `customModels` | string[] | — | Extra model IDs merged into the provider catalog so they appear in pickers. |
| `contextLength` | int > 0 | kind-dependent | Prompt budget. Unset (`auto`): SPLITBRIEF never stops a plan, a brief or a review on its size estimate; the tool or the provider handles its own context, and the model window only orders the choice of an implementer profile. Set: a task, brief or API packet whose estimate does not fit this number stops before the call. Every kind keeps the value. A planner or reviewer uses it only on the `api` kind, as the budget that its PLAN or REVIEW packet is measured against. Readiness reports the planner value on every kind. This field never changes the server. |
| `timeout` | ms | unset | Total time allowed for one seat call. Set a limit for an unattended run, for example `timeout: 600000`. |
| `idleWarnMs` | ms | `300000` | Output silence before a CLI call shows a warning. Set `idleWarnMs: 120000` to warn after two minutes. |
| `idleKillMs` | ms | unset | Output silence before SPLITBRIEF stops a CLI call. Set it at or above `idleWarnMs`, for example `idleKillMs: 600000`. |
| `maxToolCalls` | positive integer | unset | Stop a CLI call when its reported tool calls exceed this value. For example, set `maxToolCalls: 100`. |
| `effort` | string | unset | Set a reasoning level for Claude Code, Codex or Command Code, for example `effort: high`. Available levels depend on the model. Cursor and Antigravity include effort in the model ID. |
| `variant` | string | unset | Set a named model preset for OpenCode or Kilo Code, for example `variant: high`. On OpenCode 2 and later, pick an explicit model to use a variant. |

`idleWarnMs`, `idleKillMs` and `maxToolCalls` are CLI settings. For an API seat, use `timeout`. Leave it unset for calls with no deadline. Use `validation.timeoutMs` to limit checks.

For example, limit a BUILD call to ten minutes and warn after two minutes of silence.

```yaml
implementer:
  kind: cli
  tool: codex
  timeout: 600000
  idleWarnMs: 120000
```

### `fallback`

A seat names the CLI runner it uses after an automatic switch.
Set it in Settings › Fallback, or write `fallback` under `planner`, `implementer`, or `reviewer` in `.splitbrief/config.yaml`.

The Fallback section is directly below Crew. It has one row per seat: PLAN, BUILD, REVIEW.
Each row shows the fallback as a seat identity, or `none · pause and ask`.
A REVIEW that follows PLAN shows `= PLAN · …` and uses PLAN's fallback.
With `reviewer: none` the section has no REVIEW row.
A note shows why the run cannot switch to the fallback automatically. It can show `Unchecked`, `Unavailable`, `Needs sign-in`, `Unverified`, `Choose a model`, `Incompatible`, `Untrusted`, `Disabled`, or `same as the seat`.
A tool signed in to other providers shows `Needs sign-in` when it has no credential for the route's provider and its model list serves no model of that provider. The tool's own gateway (`opencode/…`, `kilo/…`) always requires its credential.
The BUILD row edits the default implementer profile's fallback.
Setup shows no fallback. Crew rows show no fallback line.

Press ⏎ on a Fallback row to open the tool/model picker in its fallback slot.
Its title is `<SEAT> fallback · tool, model, effort`.
The first row, None, clears the fallback. The other rows offer only CLI tools that the seat can host.
Model, effort and variant choices work as they do for the seat. Model-id axes stay in `fallback.model`.
Choosing an automatic model saves no `fallback.model` field.
The picker refuses the seat's own identity and stays open with `<SEAT> runs <identity> now · choose another tool or model`.
On the same tool, no model or the seat's resolved model counts as the same identity. Changing only `effort` or `variant` keeps the same identity. Changing an effort token inside the model ID changes the identity.
A typed custom model saves `fallback.model` only. It does not add to the seat's `customModels`.
The entry screen is titled `Custom fallback model · <SEAT>`.

When REVIEW follows PLAN, the picker and custom-model entry screen show `REVIEW = PLAN · saving here gives REVIEW its own seat`.
With `reviewer: none` no fallback picker opens for REVIEW.
Saving copies PLAN's runner into a new `reviewer` block with the new fallback.
Clearing it from REVIEW when PLAN has a fallback does the same, with no fallback in the new block. PLAN stays unchanged.
Choosing None when PLAN has no fallback keeps REVIEW inherited.
An explicit `reviewer` block uses only its own fallback, even when that block has none.
Presets keep each seat's fallback. A preset with no reviewer makes REVIEW follow PLAN, fallback and all. A preset replaces None.

Merge this fragment into your existing `version: 3` config:

```yaml
version: 3
implementer:
  kind: cli
  tool: codex
  model: gpt-5.6-sol
  fallback:
    tool: opencode
    model: openai/gpt-5.6-luna
    variant: high
```

| Field | Type | Description |
|---|---|---|
| `tool` | CLI tool id | Required. The tool the seat moves to. |
| `model` | non-empty string | Optional. The model the tool runs. |
| `effort` | string | Optional. A reasoning level for a tool that supports the [`effort` setting](#common-generation-fields). |
| `variant` | non-empty string | Optional. A named model preset for `opencode` or `kilo-code`. |

For a tool such as `codex`, set the fallback's reasoning level with `effort: high`.

A fallback always uses a `cli` runner and accepts only the fields above.
Every runner `kind` accepts `fallback` on its seat block.
The fallback must meet the CLI settings requirements for that seat.
The loader rejects `fallback.effort` for a `variant` tool.
No seat has a default fallback.
The review seat uses `reviewer.fallback` when a `reviewer` block exists; otherwise, it uses `planner.fallback`.

Declaring a fallback authorizes one automatic switch per run and seat.
SPLITBRIEF switches only for an account refusal or a usage limit, whatever its reset.
The fallback must pass admission checks, and the halt must carry the config revision.
SPLITBRIEF records each switch in `seatSwitches`.
An automatic switch makes the old CLI seat the fallback, preserving its tool and model.
It keeps the tool's supported `effort` or `variant` setting.
Model-ID axes remain in `model`; unused level fields are omitted.
An old `api` runner cannot be a fallback, so the new seat has none.
A manual switch keeps the seat's fallback.
Switching an inherited REVIEW writes a `reviewer` block and leaves `planner` unchanged.

At each halt, SPLITBRIEF reads the fallback from the config of record with its `configRevision`.
A fallback saved during a run applies at the next halt in that run, in any phase.
With no `config.yaml`, the prepared config is the record.
If an existing `config.yaml` does not load, the halt offers no configured fallback and shows `fallback: not read · config.yaml does not load`.
See [Seat fallback](./FEATURES.md#seat-fallback) for the switch conditions and recovery actions.

Use `--on-seat-down halt` to disable automatic switching for headless `start`, `resume`, or `continue`.
`--on-seat-down switch` and an unset policy apply the declared fallback when the switch conditions hold.
`--on-seat-down switch` exits `2` if the config declares no fallback.

### `kind: cli`

Subprocess of a known coding-agent CLI. The wrapper handles auth, model selection, and output parsing.

Use `/refresh` to check for new models when a picker shows stale results.

| Field | Type | Required | Description |
|---|---|:---:|---|
| `tool` | enum | yes | `claude-code` \| `codex` \| `opencode` \| `kilo-code` \| `cursor` \| `command-code` \| `antigravity` |
| `model` | string | no | A model ID or `auto`. Set `model: auto` or omit the field to let the tool choose. |
| `args` | string[] | no | Extra argv appended to the tool invocation. Every token is validated against the adapter-owned authority set: a flag that would override role, permissions, sandbox, cwd or added roots, config sources, tools, hooks/plugins/MCP, session selection, prompt transport, output format, terminal protocol, final-output path, updates, or approval behavior is refused before spawn. Command Code has a turn cap of its own; SPLITBRIEF sends `--max-turns 2147483647`, so a call does not stop at it. To set a cap, add `--max-turns <n>` to `args`, with digits only, for example `args: ['--max-turns', '300']`; your value wins. |

Native CLI seats use the tool's own output format. Remove `output_format` or `outputFormat` from any `kind: cli` seat or profile.

**Automatic model selection.** SPLITBRIEF omits `--model` and saves the seat's automatic selection with the run. The tool chooses its model in the run environment. When a call reports a model, SPLITBRIEF shows it in the seat details. Readiness can show the following host selections with their source.

| tool | host source | value shown |
|---|---|---|
| `opencode` | `$XDG_CONFIG_HOME/opencode/opencode.json` or `.jsonc` (`~/.config/opencode/…`), else `$XDG_STATE_HOME/opencode/model.json` (`~/.local/state/opencode/model.json`) | the config file's `model`, else `recent[0]` as `<providerID>/<modelID>` |
| `kilo-code` | the same layout under the name `kilo` | the same |
| `codex` | `~/.codex/config.toml`, or `config.toml` in `CODEX_HOME` when you set it | the top-level `model = "…"`, before any `[section]` |
| `claude-code` | `~/.claude/settings.json` | the `model` string |
| `antigravity` | `~/.gemini/antigravity-cli/settings.json` | the `model` display name, matched to its catalog id |

A Codex seat does not load `config.toml`. With `model: auto`, Codex runs on its own default model, not on the `model` that readiness shows from that file. To run a Codex seat on that model, set it as the seat's `model`.

Planner mode does not grant artifact authority, and no CLI flag proves read-only behavior. SPLITBRIEF rejects extra arguments that override the tool’s permissions, workspace or output format.

YAML — minimal:

```yaml
planner:
  kind: cli
  tool: codex
  model: auto
```

YAML — full:

```yaml
planner:
  kind: cli
  tool: claude-code
  model: opus
  contextLength: 1000000
  timeout: 600000
  effort: high
```

YAML — the `variant` channel (opencode takes a named preset, not `effort`):

```yaml
planner:
  kind: cli
  tool: opencode
  model: openai/gpt-5.6-luna
  variant: high
```

**When to use:** you want SPLITBRIEF to use an installed Claude Code, Codex, or OpenCode tool as planner. Cursor, Command Code and Antigravity plan with their own plan recipes like every other CLI planner. The Antigravity planner and reviewer run agy's shell in its terminal sandbox, which blocks shell writes; agy's file tools need no prompt, and SPLITBRIEF fails the call when such a seat changes a file that git sees in the project.

### `kind: api`

OpenAI-compatible HTTP endpoint.

| Field | Type | Required | Description |
|---|---|:---:|---|
| `provider` | non-empty string | yes | Any custom name |
| `service` | non-empty string | yes | Service behind the provider. Write it out in every API block. |
| `offering` | enum | yes | `payg` \| `free-quota` \| `coding-subscription` \| `local`. Write it out in every API block. |
| `apiBase` | non-empty string | yes | Base URL of your endpoint. |
| `apiKey` | string | no | A custom provider must carry an **inline** key: an `apiKey: env:VAR` reference is refused for a provider the catalog does not know (see [API-KEYS.md](./API-KEYS.md)). |

PLAN, BUILD and REVIEW can each use an API block, with its own endpoint and exact model ID. Each API block declares `provider`, `service`, `offering`, `apiBase` and its exact `model`.

YAML — minimal (custom endpoint):

```yaml
planner:
  kind: api
  provider: custom-endpoint
  service: custom-endpoint
  offering: payg
  apiBase: https://api.example.test/v1
  apiKey: <paste-your-endpoint-key>
  model: your-planner-model
```

YAML — full (custom endpoint with extra catalog entries):

```yaml
planner:
  kind: api
  provider: custom-endpoint
  service: custom-endpoint
  offering: payg
  apiBase: https://api.example.test/v1
  apiKey: <paste-your-endpoint-key>
  model: your-planner-model
  customModels:
    - your-secondary-model
  contextLength: 200000
  timeout: 300000
```

**When to use:** you run an OpenAI-compatible endpoint of your own — a hosted account, a gateway, or a self-hosted server — and want raw HTTP access without a CLI wrapper.

### Custom API providers

Custom OpenAI-compatible API providers are allowed when `service`, `offering`, and `apiBase` are all set. The loader fills no field of a custom provider block (§1). Because SPLITBRIEF cannot infer a safe environment variable name for unknown providers, custom providers must set `apiKey` explicitly and inline: an `apiKey: env:VAR` reference is refused for a provider the catalog does not know, so a config cannot point an unrecognized endpoint at one of your environment credentials.

**See also:** §3 `implementer`, §13 environment variables, [API-KEYS.md](./API-KEYS.md).

---

## 2a. `reviewer`

Optional. `reviewer` names the runner that performs the final review of the run diff. Leave it out to use the planner for review. Set it when you want the diff read by a model other than the one that planned it. Write `reviewer: none` and no seat reviews the run; see [REVIEW None](#review-none).

The reviewer only reviews. Planning, Task Brief compilation, the consult and summarization stay on the planner whatever this block says.

### Schema

Use the [common generation fields](#common-generation-fields) and the fields for the selected kind.

| `kind` | Write the same fields as | Notes |
|---|---|---|
| `cli` | [`kind: cli`](#kind-cli) | `tool` must be a planner-side CLI: `claude-code`, `codex`, `opencode`, `kilo-code`, `cursor`, `command-code`, `antigravity`. |
| `api` | [`kind: api`](#kind-api) | Declare `service`, `offering`, `apiBase` and the exact model independently for this seat. Custom remote providers require their own inline credential. |

The reviewer uses the same effort settings as the planner. When REVIEW follows PLAN, change PLAN’s effort or give REVIEW its own seat.

### Falling back to the planner

- **No `reviewer` block:** the planner runner performs the review.
- **A `reviewer` block:** the configured reviewer performs the review.
- **`reviewer: none`:** no seat performs the review. See [REVIEW None](#review-none).
- **The review seat's fallback:** `reviewer.fallback` when a `reviewer` block exists, else `planner.fallback`. See [`fallback`](#fallback).
- **A configured reviewer that fails admission** blocks the run before it starts, with a readiness blocker naming the reviewer seat. A mid-call account refusal, or a usage limit that the run does not wait for, raises a Seat down halt and can apply the review seat's configured fallback under the [switch conditions](./FEATURES.md#seat-fallback). A review that ends as failed records `finalReviewStatus: "failed"` in the run summary and `finalReview.status` in the review packet, with the reviewer's identity in the error and the final-review evidence. SPLITBRIEF never silently hands the review back to the planner.

### REVIEW None

With `reviewer: none` no seat reviews the run. Plan checks, end-of-run checks and render checks do not run. A brief whose only check is a render check has no verification. A check that cannot run in its brief shows on its row and does not stop the run. When Apply finds that your checkout changed the same files, the merged result runs the brief checks again; a red check shows on its row and Apply stays your choice.

Choose **None** in the REVIEW picker (Settings › Crew, or `/crew review`), or write the value at the top level of `.splitbrief/config.yaml`:

```yaml
reviewer: none
```

`none` is a string, not a block, so it has no `kind`. A config with no `reviewer` key still means that the planner reviews. A preset replaces None.

Each brief still runs its own checks, except a render check, and a red brief goes through the same retries and consult. The consult and the summaries stay on the planner.

The plan card names the checks that do not run: `Checks K1, K2 do not run: REVIEW is None, so only the checks of a brief run, and no render check runs. Request changes to move or drop them.`

The run ends on one row, `Review · none · no seat reviewed this run`, and `--plain` prints `review: none (REVIEW is None)`. A worktree or staged-copy run is then ready to apply, with no override. A checkout run closes as `complete`. The closed run's `Review` row reads `no review`. A run that ends this way exits `0`.

An [Apply conflict](./FEATURES.md#apply-discard-and-undo) stops the run with `apply-conflict`. Apply reads REVIEW from `.splitbrief/config.yaml`, or from `--reviewer` when the command passes it, each time it runs. These rules follow the REVIEW that Apply reads, not the REVIEW that the run ended with.

`--reviewer` gives a None REVIEW a runner for that run. `splitbrief review` refuses while REVIEW is None. Pass `--reviewer`.

### Render checks and the review seat

The review seat uses the same [image support rules as PLAN](./FEATURES.md#image-support-for-plan-and-review). This applies to both a configured REVIEW seat and a REVIEW seat that follows PLAN. A reviewer that receives file paths must open each selected image before the criterion can pass.

A seat that sees no images cannot verify a render criterion. The criterion stays unverified, and the review fails. SPLITBRIEF tells you before the review:

- The plan card shows a note when the plan has render checks. The note names the review seat.
- `splitbrief doctor` adds the same sentence to the REVIEW line when `validation.render` is set.
- A change of the review seat during a run writes the note in the run.

The note does not stop the run. To verify the render checks, change the review seat to a tool that reads images. Use Settings › Crew › REVIEW before the run, or `/crew review` during the run. A review that fails only for this reason halts with `Final review needs a REVIEW seat that reads images`; see [Troubleshooting](./TROUBLESHOOTING.md#symptom-final-review-needs-a-review-seat-that-reads-images).

### YAML — cross-lab review

Planning on Claude Code, building on a model behind your own endpoint, reviewing on Codex, so the diff is read by a model from a different lab than the one that planned it:

```yaml
planner:
  kind: cli
  tool: claude-code
  model: opus

implementer:
  kind: api
  provider: custom-endpoint
  service: custom-endpoint
  offering: payg
  apiBase: https://api.example.test/v1
  apiKey: <paste-your-endpoint-key>
  model: your-implementer-model

reviewer:
  kind: cli
  tool: codex
  model: auto
```

**See also:** `/crew review` in [SLASH-COMMANDS-REFERENCE.md](./SLASH-COMMANDS-REFERENCE.md), and the `--reviewer-*` flags in [CLI-REFERENCE.md](./CLI-REFERENCE.md).

---

## 3. `implementer`

The implementer works through the Task Briefs. A CLI tool writes files in the run workspace. An API model returns file contents for SPLITBRIEF to write. Supply an explicit model for an API implementer.

The implementer block takes `fallback` the same way as the other seats. See [`fallback`](#fallback).

YAML — minimal (also the implementer of a config file with no `implementer` block, §1):

```yaml
implementer:
  kind: cli
  tool: claude-code
```

YAML — a coding-agent CLI running a smaller model than the planner:

```yaml
implementer:
  kind: cli
  tool: codex
  model: gpt-5-codex
```

That is the `direct` path. The tool edits files inside the run workspace. The same Task Brief, validation, retry ladder, consult and drift accounting apply to an `api` implementer. [Apply](./FEATURES.md#apply-discard-and-undo) writes the assessed result into the checkout.

YAML — full (a hosted model behind your own OpenAI-compatible endpoint):

```yaml
implementer:
  kind: api
  provider: custom-endpoint
  service: custom-endpoint
  offering: payg
  apiBase: https://api.example.test/v1
  apiKey: <paste-your-endpoint-key>
  model: your-implementer-model
  contextLength: 200000
  timeout: 240000
```

`contextLength` is a Prompt budget, not a server setting. It does not reconfigure the server or prove its active context capacity. With no `contextLength`, an API seat sends the whole packet, and a provider that answers that the prompt is too long stops the call with its own message. With `contextLength`, the packet is measured against that number, capped by the observed active and maximum context when known. The model's maximum context is a separate architectural ceiling and never substitutes for unknown active capacity. When no window is known, routing orders an `api` profile as if its window were 8192 tokens and any other profile as if it were 32768; neither number stops a call.

For PLAN and REVIEW, SPLITBRIEF adds a 15% margin to the input estimate, rounded up, and reserves 2,048 output tokens. The input estimate includes message and request overhead. If you set `contextLength`, SPLITBRIEF stops before sending a request when that total exceeds the prompt budget. BUILD reserves output for the complete declared text bundle, including modify baselines and new targets. The model's reported output ceiling caps `max_tokens`; with no reported ceiling, the call sends no `max_tokens`. Each dispatch rechecks the seat's own endpoint and exact model.

An `api` call has no first-response or stream-idle deadline. Only the seat `timeout` bounds the call, from dispatch to the last stream chunk, when you set it. Without it, the call runs until the stream ends or you press Esc. Cancellation closes the application request, but does not prove remote generation has stopped. SPLITBRIEF never reconfigures or unloads the server in response.

OpenAI-compatible requests send the budgeted `max_tokens` when an output limit is available. Remove `temperature` from older configs. SPLITBRIEF ignores that setting.

**When to use:**
- *Coding-agent CLI on a smaller model* — you already pay for a Claude Code / Codex subscription and want the implementer step to run there on a smaller model than the planner uses.
- *Mid-tier API* — a below-frontier model behind your own custom endpoint.
- *Frontier* — the same model class as the planner when you want its quality for the implementer step too.

See [Planner settings](#2-planner) and [retired config keys](./MIGRATION.md#retired-keys-that-still-load).

### Optional `implementerProfiles`

`implementer` remains required for backwards compatibility and existing configs do not need to change. New configs may also define named implementer profiles so task routing can choose a cheap capable worker per Task Brief.

An implementer pool is still one product role: SPLITBRIEF selects one capable profile per Task Brief. Parallel implementer writes are out of scope. A worktree or staged copy (`workflow.isolation`) separates one implementer's work from your checkout, not two implementers from each other.

Profile names must be stable event-safe identifiers: lowercase letters, numbers, and hyphens, starting with a letter, up to 64 characters.

```yaml
implementer:
  kind: cli
  tool: codex
  model: gpt-5-codex

implementerProfiles:
  default: codex-small
  profiles:
    codex-small:
      kind: cli
      tool: codex
      model: gpt-5-codex
      label: Codex small
      capabilities:
        writesFiles: direct
    small-cloud:
      kind: api
      provider: custom-endpoint
      service: custom-endpoint
      offering: payg
      apiBase: https://api.example.test/v1
      apiKey: <paste-your-endpoint-key>
      model: your-cheap-cloud-model
      contextLength: 131072
      label: Small cloud
      capabilities:
        writesFiles: extracted-code
```

`implementerProfiles.profiles.*` uses the same runner schema as `implementer`, plus:

| Field | Type | Description |
|---|---|---|
| `label` | string | Optional display label for TUI/events. |
| `capabilities.writesFiles` | `extracted-code\|direct` | Optional routing metadata. Defaults from runner kind: SPLITBRIEF writes the files an API model returns. A CLI tool writes its own files. Explicit values must match the runner kind. |

If `implementerProfiles.default` is omitted, SPLITBRIEF resolves the default profile deterministically from the first profile name in sorted order. If `default` is set, it must name an existing profile.

Task-start rows name the tool and model of the selected profile. The run records the routing decision.

---

## 4. `validation`

What SPLITBRIEF runs to verify the change. One switch, `end_checks` (Settings label **End-of-run checks**), turns the reviewer checks on or off. It defaults to `true`. `end_checks` has no effect while REVIEW is None. The planner names the project gate in the plan: the commands that the project's own scripts or CI run to verify a change. With `end_checks` on, SPLITBRIEF runs the end-of-run checks in the run workspace before the final review, under the reviewer command policy (see [Reviewer checks](#reviewer-checks)). With `end_checks` off, a fix brief does not run the reviewer check of the finding it answers. Every check runs the project's own code with your permissions; [What a check can reach](#what-a-check-can-reach) says what SPLITBRIEF isolates and what it does not. The other fields are optional and feed the planner's `test` and `render` checks; `timeout_ms`, when set, bounds every command; without it, a command has no time limit. After each hand-back, SPLITBRIEF formats the brief's own changed files with the project's own formatter. It uses `npx biome format --write` when a Biome config file is present, `npx prettier --write` when a Prettier config is present, and nothing when neither is present. A formatter that exits non-zero gives one warning (`validation_format_failed`), and the checks run regardless. The brief's changed files are every file it changed since its task-start snapshot, across its attempts; a pass that rewrote files shows no row and writes the names of the files to the [debug log](./TROUBLESHOOTING.md#debug-environment-variables).

### Fields

| Field | Type | Default | Description |
|---|---|---|---|
| `endChecks` (`end_checks`) | boolean | `true` | **End-of-run checks.** `true` runs the end-of-run checks the plan names before the final review. A brief review skips these checks. If the plan names none, the row reads `End-of-run checks · none in the plan`. `false`: no reviewer check runs, and one row reads `End-of-run checks · off · no reviewer check ran`. A fix brief does not run the reviewer check of the finding it answers, and one row reads `Fix check V1 · off`. Plan and task checks still run in both cases. `end_checks` has no effect while REVIEW is None. |
| `testCommand` (`test_command`) | string | — | The command a planner `test` check runs: an argv-style command that runs **as-is** — shell operators and environment expansion are not interpreted, and no test-file argument is appended. When omitted, the check resolves its command through the ladder below and narrows it to the tests its file affects. |
| `testPattern` (`test_pattern`) | string | — | Optional file name pattern with one `*`, such as `*_test.go` or `test_*.py`. No directory part (`/` or `\`) and no `..`. SPLITBRIEF searches beside the changed file and in the stack's test folders. Overrides the stack's patterns when a `test` check narrows to its affected tests. SPLITBRIEF emits `discovered_validation_refused` when it refuses a discovered pattern. It uses the configured pattern, if present. Otherwise, it uses the stack's patterns. |
| `timeoutMs` (`timeout_ms`) | number | none | Milliseconds allowed per command (minimum `1000`): every plan check, every reviewer check and every base re-run. Without it, a command has no time limit. A timeout is never pre-existing: when the same command is red at the run base too, the timeout is *not verified at the run base*, and the reviewer decides. |
| `stack` | enum | detected | Pin the stack a `test` check resolves and narrows through instead of detecting it: `typescript`, `javascript`, `python`, `go`, or `rust`. Use it when a repo carries more than one marker file and the detection order picks the wrong one, or when the markers are missing entirely. |
| `render` | string | — | The command a `render` check runs. `{id}` (the check value, one argv element) is substituted into the parsed argv, and `{out}` becomes a fresh directory under `<workspace>/.test-artifacts/ui/`; the command runs with cwd = the workspace and is not filtered by the planner command policy. Every `.png` under `{out}` is copied to `.splitbrief/sessions/<id>/renders/<check-id>/` and logged with its sha256. A `render` check whose value is not a `[a-z0-9-]` slug is refused; with no `render` command the check is `not-runnable`. Only a review seat that sees images verifies the criteria of a render check; see [Render checks and the review seat](#render-checks-and-the-review-seat). |

YAML — the defaults (reviewer checks on):

```yaml
validation:
  end_checks: true
```

YAML — Rust project with a pinned test command for the planner's `test` checks:

```yaml
validation:
  test_command: cargo test
  test_pattern: "*_test.rs"
```

YAML — a `render` check with `{id}` and `{out}` placeholders:

```yaml
validation:
  render: npm run tui-shots -- --scenario {id} --output {out}
```

YAML — no reviewer check before a review:

```yaml
validation:
  end_checks: false
```

Limit each check to two minutes.

```yaml
validation:
  timeout_ms: 120000
```

### Reviewer checks

The planner names the project gate in the plan's `gate` field: the commands that the project's own scripts or CI run to verify a whole change, in the order they run, for example `npm run release-check`, `make check` or `cargo test`. The ids are `V1`, `V2`, … in that order. The plan card and `plan.md` show them under **End-of-run checks** before the build. An empty list means the project has no gate. With `end_checks: true`, SPLITBRIEF runs each command as a `cmd` check in the run workspace before the final review. A task review runs no gate. A fix task runs again the command of the finding it answers. With `end_checks: false`, a fix task does not run that command, and one row reads `Fix check V1 · off`.

- **Policy.** A reviewer check runs under the reviewer command policy. This policy has no program allowlist: any installed program of any language can run, for example `mvn test`, `gradle test`, `composer test`, `bundle exec rspec`, `make check`, `dotnet test` or `mix test`. The policy refuses only a command that breaks one of its danger rules. The plan prompt names the main rules to the planner in one line, and the plan checks send back a plan whose gate names a command that the policy refuses from its text, with the reason:
  1. A command is one program and its arguments: no shell operator, substitution or redirect (`| & ; < > $ ( ) { }` or backticks), no control character (a line break or a tab), no environment variable before the program, no `cd`, no URL and no path outside the run workspace, also not after `KEY=` or attached to an option (`DESTDIR=/`, `-o/tmp/x`).
  2. Run an installed program by its name, never by path: `bin/test` and `sub/gradlew` are refused. The project's own `./gradlew` and `./mvnw` are the exception: they run as `gradle` and `mvn` under the same rules, and only when this run changed none of their wrapper files (`gradlew` and `gradle/wrapper/`, `mvnw` and `.mvn/wrapper/`). A nested wrapper stays refused. Select the subproject through the root wrapper instead: `./gradlew -p sub test`, `./gradlew :sub:test`, `./mvnw -f sub/pom.xml verify` or `./mvnw -pl sub verify`. An older run without a workspace record has no run base, so SPLITBRIEF refuses a wrapper there (`runs ./gradlew, and this run has no run base to compare its wrapper files with`). `./gradlew wrapper` is refused as `gradle wrapper`, a setup command.
  3. Shells and command wrappers are refused. These include `bash`, `env`, `sudo`, `busybox`, `toybox`, `nix-shell`, `nix` and `npm explore`. The same rule applies through `npx --no-install` and `pnpm exec`. `pnpm exec`, `yarn exec`, `bundle exec`, `uv run`, `poetry run`, `pipenv run`, `pdm run`, `hatch run`, `conda run`, `pixi run`, `rye run`, `mise exec`, `composer exec` and `python -m` are checked by the program they run.

     Forwarders may take options. The program is the first word after the subcommand that does not follow an option. A word after an option can be that option's value, so the policy checks it as a possible program start too. Thus `uv run pytest tests/test_a.py`, `bundle exec rspec spec/a_spec.rb` and `uv run --python 3.12 pytest tests/` can run, and `uv run --python 3.12 sh -c x` is refused. Write a path value as `--option=value`: `conda run -p ./env pytest` is refused as `runs a program by path`, and `conda run --prefix=./env pytest` can run. The policy refuses `--with`, `--with-editable`, `--with-requirements` and `-w` anywhere after `uv run`, including attached values and program arguments. It cannot distinguish these flags from program arguments, and they can download a package. Thus `uv run grep -w expected README.md` is refused as `has -w after uv run, where it can download a package`. Run `grep -w expected README.md` directly instead. `mise exec` runs only as `mise exec -- <program>`. An unknown first command of `pnpm` or `yarn` names a script or program, which the policy also checks.
  4. Interpreters run project scripts or modules, never inline code. Refused forms include `node -e`, `python -c`, `deno eval`, `elixir -e`, `elixir --erl`, `iex -e`, `groovy -e`, `scala -e` and `kotlin -e`. They also include `erl -eval`, `erl -s`, `erl -run`, `php -r`, `php -B`, `php -R`, `php -F` and `php -E`. Versioned interpreter names follow the same rule. Option values are not code: `perl -Mstrict t/x.t` and `php -c php.ini artisan test` can run. `php -dmemory_limit=1G artisan test` can run too. Build and task runners also refuse inline code: `make --eval`, `rake -e`, `rake --require`, `gradle --init-script`, `just --command`, `mvn exec:*`, `mvn antrun:*` (also by plugin coordinate, `mvn org.codehaus.mojo:exec-maven-plugin:*`), `rails runner`, `rails r`, `mix run -e`, `mix run --eval` and `mix eval`. `mix do` checks each task it chains as its own `mix` command. A `make` operand cannot set `SHELL`, `.SHELLFLAGS`, `MAKEFILES`, `MAKEFLAGS` or `GNUMAKEFLAGS`, or assign with `!=`.
  5. `npx` runs only as `npx --no-install <tool>`, and `npm exec` only with `--no-install`. Neither takes `--yes` or `-y`. Refused download launchers include `bunx`, `uvx`, `pnpx`, `pipx run`, `pnpm dlx`, `yarn dlx`, `bun x`, `uv tool run` and `go run <package>@<version>`. Every `corepack` command is refused. `pnpm env` and `yarn set` are refused too.
  6. Setup subcommands and goals are refused. Examples include `npm ci`, `pip install`, `go generate`, `go get`, `go mod tidy`, `mvn install`, `bundle install`, `composer install` and `cargo install`. The policy also refuses `pnpm up`, `yarn up`, `poetry lock`, `uv lock`, `bundle lock`, `cargo generate-lockfile` and `gradle wrapper`. It refuses `npm dedupe`, `pnpm dedupe`, `yarn dedupe`, `npm prune`, `pnpm prune`, `npm shrinkwrap` and `pnpm shrinkwrap`. These added verbs apply only to their named tools. Verification targets such as `make lock` can run. `npm run <script>` names a package script, so its name is not a setup verb. A bare `yarn`, `bundle` or `composer` installs, so it is refused too. The policy finds the subcommand after the tool's own options. It checks every operand up to and including the first operand that does not follow an option, because an operand after an option can be the option's value. Write the subcommand or target before the options: `cargo --locked test sync` and `pytest -v tests/ -k install` are refused, and `cargo test --locked sync` and `pytest tests/ -k install -v` can run. An option written as `--option=value` holds its own value. Thus `go -C . generate ./...`, `uv --directory . sync`, `poetry -C . install`, `composer -d . install`, `bun --cwd . install` and `pip --python .venv/bin/python install x` are refused. The check stops before `run`, `run-script` and a forwarder subcommand such as `exec`. Thus `npm --silent run update` names a package script and can run. For `npx`, the check stops before the tool, and the policy checks the tool and its arguments as one command (`runs a setup command (vitest sync)`).
  7. The policy refuses every `config`, `pkg` or `version` subcommand of `npm`, `pnpm` and `yarn`. This includes `config get` and `config list`. An `audit` with `fix` or `--fix` is refused for these tools. An audit without a fix can run.
  8. Programs that do not verify a change are refused. These include `git`, `rm`, `mv`, `cp`, `osascript`, `sed`, `tar`, `docker`, `kubectl` and system package managers. Refused network tools include `curl`, `wget`, `ssh`, `scp`, `nc`, `ncat`, `socat`, `telnet`, `ftp` and `sftp`. The policy refuses `find` with `-delete`, `-exec`, `-execdir`, `-ok` or `-okdir`. Other `find` checks can run. Only `make`, `just` and `rake` must use the project's own task file, in its directory. Options such as `make -C`, `make -f`, `make -I`, `just -d`, `just -f`, `just -g`, `rake -f`, `rake -C` and `rake -R` are refused. For `rake`, this also includes `--rakefile`, `--directory`, `--rakelibdir`, `--rakelib`, `-g` and `--system`. The row names the option, for example `uses the definition-changing option rake -f`.
  9. A package script in any `package.json` or `composer.json` of the workspace, a `Makefile`, `justfile`, `Rakefile` or `rakelib` task, a build wrapper, or an interpreter script that this run changed or created is refused (see **Changed scripts**). A test file is not a check definition: a test this run wrote or changed runs (`node --test test/new.test.js`). `node --check <file>` and `node -c <file>` with no other option parse the file without running it, so they can check any file, also one this run changed. `deno task` tasks and `mix.exs` aliases are not compared. A `package.json` script named `start`, `stop` or `restart` is refused in every form, for example `npm start`, `pnpm --filter x start` and `yarn workspace x run start`. Such a script starts or stops the application and does not verify a change (`runs the package script start, which starts or stops the application and does not verify a change`). `bun test` and `bun build` are bun's own test runner and bundler, so they name no script. `bun run build` names the `build` script.

  SPLITBRIEF gives every refused command a `refused` row that names the rule it broke, for example `runs a program by path` or `runs a setup command (pip install)`. A plan `cmd` check follows the plan command policy. The policy permits package managers, `make`, `just` and commands allowed for each supported stack. It refuses a program run by path, inline code and an interpreter script. Two `node` forms pass: `node --test` with test-runner options and only test files after them, and `node --check <file>` or `node -c <file>` with no other option, which only parses its file. `test -e`, `test -f`, `test -x` and `test -L` pass with one relative workspace file and no other argument. They read the state of the file and run nothing, so a plan can check a file mode or a symbolic link without a test file. The test reporter must be one of Node's built-in reporters (`dot`, `junit`, `spec`, `tap` or `lcov`). Write option values with `=`, such as `--test-name-pattern=parse`, so the following file stays the test target. Each operand must be a relative workspace file with no `..`, glob or trailing `/`. A test file matches a JavaScript or TypeScript test file pattern or sits under a `test`, `tests` or `__tests__` folder, such as `node --test test/unit/parse.mjs`. There, a package manager runs only its bare `test` (`npm run test`, `pnpm run test` and `yarn run test` count as the bare `test`, since they run the same scripts), `npx` runs only `npx --no-install <tool>`, and `make` or `just` runs only a bare `typecheck`, `lint` or `test` target. A package script (`npm run <script>`) in a plan check needs an approved plan and a script that the project defines. The plan approval is your consent to run that script. With `workflow.approve: none` no one approves the plan, so the policy refuses `npm run lint` and the planner is told this rule. A plan whose `npm run` check names a script that `package.json` does not define goes back to the planner, unless a task of the plan lists `package.json` and so can add the script. A check with an npm option before `--`, such as `-w` or `--prefix`, can name another `package.json`, so SPLITBRIEF does not judge its script. When such a check runs and `package.json` still does not define the script, the check fails, and the reviewer can answer it with a fix task. A plan whose `cmd` check the policy refuses from its text goes back to the planner once (`refused-check-command`). A `test` check names one test file path, so a plan whose `test` check holds more than one word, such as a command, goes back the same way. A review's fix tasks follow the same rules: a fix task whose `cmd` check the policy refuses from its text, whose `npm run` check names a script that `package.json` does not define while no fix task lists `package.json`, whose `test` check holds more than one word, or whose `render` check has no `validation.render` to run it, fails the review answer, and the reviewer gets its one repair, so a refused command never becomes a check of a fix brief. A brief that a consult rewrites or splits follows the same rules: a replacement task whose `cmd` check the policy refuses, whose `test` check holds more than one word, or whose `render` check has no `validation.render` to run it, fails the consult answer, and the consulted seat gets its one repair. A refused plan check is recorded as `refused`, not as a failed check: the reviewer sees it as refused, and it is neither a pass nor a failure. A refused check halts the run before the review (`Checks cannot run`). A command the planner discovers passes the safety check of rung 3 in [How a `test` check resolves its command](#how-a-test-check-resolves-its-command).
- **Changed scripts.** SPLITBRIEF refuses a reviewer check whose package script, task file, build wrapper or interpreter script this run changed. It compares each definition with the run base:
  A syntax-check flag exempts only the file that Node parses. A command that can resolve to a package script still compares that script, including its `pre` and `post` scripts. For example, `pnpm node -c src/a.js`, `yarn run node --check src/a.js` and `bun run node -c src/a.js` compare the `node` package script. This comparison also applies through a forwarder, such as `npm exec --no-install pnpm node -c src/a.js`.
  - **Package scripts.** SPLITBRIEF resolves the script name with the policy's own option tables. It compares that script in every `package.json` of the workspace, at the root and nested. A gitignored `package.json`, a `package.json` in `node_modules` and a `package.json` under a stack test directory (a fixture) are not compared. With `--prefix`, `-C`, `--dir`, `--cwd`, `-d` or `--working-dir`, SPLITBRIEF also compares the manifest in that directory, also when it is a fixture or gitignored. Thus `pnpm --filter x test`, `npm -w pkg run test`, `yarn workspace x test` and `pnpm -r test` are covered. For every `package.json` runner (`npm`, `pnpm`, `yarn` and `bun`), SPLITBRIEF also compares the `pre` and `post` scripts of the script. A runner that does not run them gets a refusal only when this run changed them. The comparison does not know which package a filter selects. When this run changed `scripts.test` in one nested `package.json`, SPLITBRIEF refuses every `test` script command, also `pnpm --filter <other> test`. The row names the nested file: `runs the package script test, which this run changed in packages/x/package.json`.
  - **Composer scripts.** SPLITBRIEF compares the `scripts` of `composer.json` as JSON values, so an array value works too. It follows `@<name>` references (`"check": ["@lint", "@test"]`), but not `@php`, `@composer` or `@putenv`. A changed `scripts-aliases` refuses every composer script command. A dependency change (`require`) stays admitted.
  - **Task files.** Changed `Makefile`, `justfile` or `Rakefile` content refuses the corresponding `make`, `just` or `rake` target. A `Rakefile` is `Rakefile`, `rakefile`, `Rakefile.rb` or `rakefile.rb`, and every file in `rakelib/` counts too. The comparison also applies through a forwarder: `uv run make test` and `bundle exec rake test`.
  - **Build wrappers.** `./gradlew` compares `gradlew` and every file of `gradle/wrapper/`. `./mvnw` compares `mvnw` and every file of `.mvn/wrapper/`, also a gitignored one. A symbolic link in the wrapper directory or in `rakelib/` is compared by the file it names. When the wrapper directory, `rakelib/` or one of their parent directories is a symbolic link, SPLITBRIEF refuses the check (`runs ./gradlew on gradle/wrapper, which is a symbolic link`). A project that gitignores `.mvn/wrapper/maven-wrapper.jar` has every `./mvnw` check refused while that jar is present, because the run base does not hold it. Use `mvn` there. In worktree mode, the first `./mvnw` check downloads that jar, so a later `./mvnw` check in the same run is refused.
  - **Interpreter scripts.** These include `python manage.py test`, `bun x.ts` and `deno run x.ts`, also through `npx`, `bundle exec` or `uv run`. SPLITBRIEF refuses a changed interpreter script, or a script outside the run workspace.

  A file that this run created, or a file that the run base does not hold, is refused with the reason `which the run base does not hold`. The run base snapshot holds no gitignored file. Thus in checkout mode, `php vendor/bin/phpunit` is refused (`runs vendor/bin/phpunit, which the run base does not hold`). In worktree mode, `vendor/` is absent anyway. Run `composer test` (a composer script) or `composer exec phpunit` instead.

  SPLITBRIEF does not compare these definitions:
  - `deno task` tasks. Run `deno test`, `deno lint`, `deno check` or `deno fmt --check` directly.
  - `mix.exs` aliases. A changed alias can redefine `mix test` without this refusal.
  - Rails `lib/tasks`, and the files that a `Rakefile` or `Makefile` loads with `require`, `import` or `include`.
  - A script that a package script calls in its text. For `"test": "npm run lint && vitest"`, SPLITBRIEF compares `test`, not `lint`.
  - `turbo`, `nx` or `lerna` called directly. Through a root package script, SPLITBRIEF compares them.

  Stack test patterns and test directories identify test files, which SPLITBRIEF never compares. This refusal applies only to reviewer checks. Plan and task checks may run a script that the plan adds.

  SPLITBRIEF does not compare build manifests (`pom.xml`, `build.gradle`, `Gemfile`, `mix.exs`, `build.rs`) with the run base. It also does not compare `composer.json` as a dependency manifest: only its `scripts` and `scripts-aliases` are compared. A dependency change edits these files, and a refusal would block the check that verifies it. The refusal guards against a swapped check definition. It does not establish trusted execution.
- **Base re-run.** The project gate runs once at the run base before the first brief, with the same command text, one command at a time, and each result is stored. A red reviewer check is compared with that result: a failure key red there too is pre-existing. A red plan or task check that runs the same command text as a gate command is compared with that result too. Failure keys include both failing test names and diagnostic lines, with repeats removed. A diagnostic line drops the trailing rule of heavy dashes that Biome prints. An output that lists only whole paths is keyed by those paths. Keys come from the full process capture. An incomplete capture gives one placeholder key. A fix command must pass when its capture is incomplete. A timeout has no failure key, and a red with no test name and no diagnostic line has none either. Two such reds do not prove the same failure, even with the same exit code. When the run base result is red and either run has no failure key, no failure is pre-existing: the Checks Log line reads `failed (<keys>), not verified at the run base (<reason>); the reviewer decides`. The reason is, for example, `both runs timed out`, `both runs exited with code 1 without diagnostics` or `the workspace run timed out`. When the output prints an error line, the reason quotes the first one: `both runs exited with code 1: Error: Cannot find module 'src'`. An output of one line is quoted. The lines that npm, pnpm, yarn or bun print around a script are not part of that output: the banner, the `$ <command>` line, the failure summary and the `<package> <script>: ` head of a recursive or filtered run. This also applies to a chained, nested, filtered, recursive or workspace run and to a `pre` script. Through pnpm 11, yarn 1 or bun, or when a signal ends the run, a line that the script prints itself and that starts with `$ ` reads as such a command line. In a run over several packages, the lines of all packages count: when two failed packages print one line each, the reason reads `without diagnostics`. When a signal ends the run, the reason can quote the line in which the package manager names the signal. Such a red keeps its keys new: it stops the list, and it becomes a pending input that says SPLITBRIEF could not verify the same failure. The reviewer decides from the output. The reviewer can set aside this input, or a reviewer check with new failures, when it rejects the input with a reason. A set-aside input no longer blocks the review; every other red input still does. The red `Reviewer check` row counts the failures in three parts: `1 new, 2 pre-existing`, or `1 not verified at the run base · both runs timed out`. An older run without a workspace record has no run base, so every failure is new.
- **Stop rule.** The first reviewer check with new failures stops the list. Each later one gets a `not run · <id> failed` row.
- **Verdict.** Every result goes to the reviewer's verdict call in a `## Reviewer checks` section, and each new or not verified failure becomes a pending input (`V1.1`, …).

### How a `test` check resolves its command

A planner `test` check resolves its command through one ladder — `config → manifest → discovered → stack default → none` — and takes the first rung that yields a command:

1. **Project config** — `test_command` overrides everything.
2. **Manifest** — a `package.json` `test` script (`npm test`), a `Makefile` or `justfile` `test` target, or the `[tool.pytest.ini_options]` section of `pyproject.toml` (`pytest`). Deterministic, and read before any model output.
3. **Planner-discovered** — in the planning session, the planner reports the project's test toolchain in the `validation` block of `plan.json` (`language`, `test`, `testPattern`). `testPattern` is a file name pattern with one `*`, such as `*.test.js` or `test_*.py`. It has no directory part (`/` or `\`) and no `..`. SPLITBRIEF searches beside the changed file and in the stack's test folders. SPLITBRIEF emits `discovered_validation_refused` when it refuses a discovered pattern. It uses the configured pattern, if present. Otherwise, it uses the stack's patterns. SPLITBRIEF saves the accepted settings with the run. A discovered command passes a safety check first. Among its rules, a package manager passes only as `<manager> test` with no path after it, `make` and `just` only as `<runner> test`, `uv run` and `poetry run` only before a Python stack tool, and `node` or `python` only without a script, a module other than a Python stack tool, or inline code. `node --test <test file>`, `node --check <file>` and `node -c <file>` pass it. A refused command becomes a warning (code `discovered_validation_refused`) that names the reason; the transcript shows it as one dim `Validation` row, a note on the plan rather than a fault. The check uses config, the manifest or the stack default.
4. **Stack default** — SPLITBRIEF selects the first stack it finds, checking for Rust, Go, Python, TypeScript and JavaScript in that order. Set `validation.stack` to select the stack yourself. See the test commands for each stack in [Validation pipeline](./FEATURES.md#validation-pipeline--checkpoints).
5. **None** — SPLITBRIEF records the check as `not-runnable` with the reason `no test command for an unrecognised stack; set validation.test_command`, never as passed. A check that is `not-runnable` halts the run with `required-checks-unrunnable`. SPLITBRIEF never guesses `npm test` on a project that is neither JavaScript nor TypeScript. The reviewer checks do not use this ladder. The reviewer names their commands, and the reviewer command policy admits any installed program of any language.

A command from rung 4, or from rung 2 on a recognised stack, is narrowed to the tests the check's file affects (`npm test -- <file>`, `pytest <file>`, `go test ./<pkg>/`, `cargo test --test <name>`). On Rust, `tests/<name>.rs` runs `cargo test --test <name>`, `examples/<name>.rs` runs `--example <name>`, `benches/<name>.rs` runs `--bench <name>`, and a module file such as `src/a/b.rs` or `src/a/b/mod.rs` runs `cargo test -- a::b::`. A file in a folder such as `tests/<name>/` runs that folder's target (`--test <name>`) when the folder holds a `main.rs`. A crate root (`src/lib.rs`, `src/main.rs`, `src/bin/…`) or a module whose file name is not a Rust name runs the whole crate. A file belongs to the crate of its nearest folder with a `Cargo.toml`; a member crate adds `--manifest-path <crate>/Cargo.toml`. Any other Rust file, such as `build.rs` or a file in a folder without a `main.rs`, has no test target, so its check fails with `the workspace has no test file for <file>`, like a check on a file the workspace does not hold. A narrowed Rust check whose output shows no test that ran fails too, with `the command ran no test`; it is never a pass. An explicit `test_command` from rung 1 and a discovered command from rung 3 run as written, without adding the check's file. Every `test` check runs the same command: with `node --test test/a.test.js`, each check runs that one test file; with `node --check src/a.js`, each check only parses `src/a.js` and passes when its syntax is valid. Use `cmd` checks to check individual files. A `package.json` test script that chains commands (`node --test test/unit && node --test test/e2e`, `node --test | tap-spec`) also runs as written: `npm test -- <file>` hands the file to its last command only. To run one test file there, name it as a `cmd` check that runs the test runner on the file directly (`node --test test/a.test.js`, `npx --no-install vitest run test/a.test.ts`, `npx --no-install jest test/a.test.js`). To run a test through another script, name it as a `cmd` check (`npm run test:integration -- <file>`).

### Pre-existing failures

Only the project gate runs at the run base, once before the first brief. A red reviewer check reads its result. A red plan or task check that runs the same command text as a gate command also reads it: when its brief ends, before the final review, and when Apply runs the checks again on a merged result. Plan checks, task checks and the Apply re-check do not run at the run base. SPLITBRIEF creates a detached Git worktree outside your checkout at the commit where the run started. It applies the recorded snapshot, which includes the uncommitted files from the start of the run. The checkout supplies that commit's Git history, nested `.splitbrief/` files, file modes and symlinks. Snapshot reconciliation preserves the checked-out mode when replacing an existing regular file's contents. The snapshot records contents only; it does not reproduce uncommitted mode changes or recreate symlinks, and new regular files get default permissions. The base tree adds no Git ref and is removed after the base run.

Any failure preparing the base tree settles each base re-run row as *not run* with the error as its detail, and a red reviewer check reads *not verified at the run base* with that error. Preparation includes directory creation, listing stale trees, Git checkout, submodule initialization, snapshot reconciliation and linking `node_modules`. The reviewer decides, no base command runs and the check gets no `base` field. If cleanup also fails, the row's detail includes both errors. A cleanup failure after the base commands completed is a warning that names the tree; their stored results stay, and the review compares with them. A callback error propagates unchanged, with any cleanup failure reported as a warning that names the tree.

Each base tree is a `base-<pid>-XXXXXX` directory under `$XDG_STATE_HOME/splitbrief/bases/` (`~/.local/state/splitbrief/bases/` by default). SPLITBRIEF pads the name with `_` before the six random characters, so the base tree path has as many characters as the run workspace path. Both paths are measured with their links resolved, as a check reads its folder. A check whose result depends on the length of its folder path then gives the same result at the run base as in the run workspace. When the run workspace path is shorter than the shortest base tree path, such as the checkout in `workflow.isolation: none`, the base tree gets no padding. A name is never longer than 255 bytes. Every base re-run, including staged-copy and unborn runs with no base commit, first removes trees whose PID belongs to no live process. A recycled PID keeps its tree until that process ends too. For a registered worktree, SPLITBRIEF resolves its owning repository through the tree's `.git` file and runs `git worktree remove --force <dir>` there. This removes both the directory and its registration, even when it belongs to another project. If the gitdir named in `.git` no longer exists, SPLITBRIEF removes the tree from disk because its registration is gone. Snapshot-only copies and directories where worktree creation never ran are also removed from disk. There is no repository-wide prune; unrelated registrations remain. A stale tree that cannot be removed, such as a locked worktree, is reported as a warning that names the tree. The sweep continues with the other stale trees, and the current base re-run runs and compares its keys as usual, so one broken leftover cannot block later base re-runs. Older `base-*` directories without a PID stay untouched and need one-time manual removal; see [Troubleshooting](./TROUBLESHOOTING.md#symptom-the-base-re-run-is-red-although-the-same-commit-passes-in-your-checkout).

A run that recorded no base commit gets only the snapshot copy, without Git history or the committed file modes and symlinks. A red base re-run in such a copy is *not verified at the run base*; its keys are not compared. SPLITBRIEF records the base re-run output, bounded like the workspace output, in the check's `base` field in `evidence.json`. A red reviewer check, plan check or task check is compared with the stored result of the same command text at the run base. The comparison uses failure keys: both the failing test names and the diagnostic lines, with repeats removed. Diagnostic keys keep the path, position and message. SPLITBRIEF reads the keys from the whole captured output of each run, not from the bounded output tail it records, so a failure list at the end of a long run is not lost. An incomplete capture gives one placeholder key and requires a passing fix command. A timeout, or a red with no failure key, is never pre-existing; output such as an `npm` script banner or a `make` error summary names no file and gives no key: when the base re-run is red too, the failure is *not verified at the run base*, and the reviewer decides (see **Base re-run** above).

The result carries its matching keys in `preExisting`. Only new failures become review defects. A plan or task check whose failures are all pre-existing does not fail its brief, and the final review counts it as passed. A new failure, or a failure not verified at the run base, fails the brief. A plan or task check whose command no gate command runs fails its brief on every failure. The Checks Log names the pre-existing keys, and the reviewer reports them without raising a finding against the run.

### What a check can reach

A check runs the project's own code. Plan checks, reviewer checks, base re-runs, the checks of a fix task, `render` checks and the formatter start the project's tests, build scripts, `Makefile` recipes and package scripts. These commands run with your user's permissions, in the run workspace. SPLITBRIEF has no OS sandbox for them.

SPLITBRIEF applies these limits to the commands it runs.

- **Working directory.** A check runs in the run workspace. In worktree and staged-copy mode, the run workspace is not your checkout. In checkout mode (`workflow.isolation: none`), the run workspace is your checkout. A base re-run runs in a disposable run base copy outside the checkout.
- **Environment.** Checks inherit your environment variables after SPLITBRIEF removes known credential variables, selectors and helpers. The filter removes provider keys, cloud credentials, tokens, AWS profiles, credential files, SSH sockets, askpass helpers and npm userconfig selectors. The same rule applies to every command SPLITBRIEF runs itself. The real `HOME` and `USERPROFILE` stay; `PATH` keeps only absolute entries. `NODE_ENV` is the value your shell had when you started SPLITBRIEF, or unset when your shell had none; hooks and the editor get the same value. Secrets under ordinary names still reach checks, including passwords in `DATABASE_URL`, proxy URLs with user:password, and freely named variables.
- **Time.** Each command stops at `validation.timeout_ms` when you set it. Without it, a command has no time limit.
- **Output.** SPLITBRIEF keeps a bounded part of the output of each command.
- **Process group.** Each command starts in its own process group. At a timeout or a stop, SPLITBRIEF kills the whole group.

SPLITBRIEF does not isolate these things:

- **File system.** A check can read and write every file your user can, also under your real `HOME`: `~/.ssh`, `~/.npmrc`, cloud credential files and your other projects. An admitted `./gradlew` or `./mvnw` downloads the distribution that its properties file names into `~/.gradle/wrapper/dists` or `~/.m2/wrapper/dists`, as `gradle` already writes under the real `HOME`. With no `distributionSha256Sum`, the integrity of that download rests on TLS to its URL. When you set `validation.timeout_ms`, the first download can reach it: run `./gradlew --version` once yourself, or raise `timeout_ms`.
- **Network.** A check can open any connection.
- **Other processes.** A check can see and signal the other processes of your user.

Claude Code BUILD uses Claude Code's OS sandbox for shell commands when it can start. On Linux, if `bwrap` or `socat` is missing, SPLITBRIEF warns and the run can start. Shell commands Claude Code permits can then run without its OS sandbox. [PLANNERS-AND-IMPLEMENTERS.md §Posture, trust, and auth](https://github.com/b4r7x/splitbrief/blob/main/docs/PLANNERS-AND-IMPLEMENTERS.md#posture-trust-and-auth) gives the isolation of each seat. The plan card shows each gate command before the build. It shows the command, not the code it runs: an unchanged `npm test` still runs the test files this run wrote.

**See also:** [Run guide](./FEATURES.md) (where validation sits in the loop).

---

## 5. `workflow`

Automatic staging, commits, and index checkpoints are not supported; commit changes manually.

Plan approval, review cadence, retries, git, isolation and transcript compaction. Every run plans in one session ([Run guide](./FEATURES.md#the-planning-session)); there are no workflow modes.

### Fields

| Field | Type | Default | Description |
|---|---|---|---|
| `approve` | enum | `plan` | `plan`: the plan card waits for your approval before the build starts. `none`: the plan goes straight to the build. Approving the plan never overrides a failed plan check. An unconfirmed protected write still asks during the build. |
| `review` | `end` \| `task` | `end` | `end`: each brief runs its own checks, except a `render` check. A consult `verify` runs only the checks it names, and on a fix brief the failed checks that brief answers. With `validation.end_checks: false`, a fix brief does not run the reviewer checks it answers. The final review runs the project gate that the plan names (`validation.end_checks`). The first reviewer check with new failures stops the list, and the reviewer turns its failures into fix work. `task`: each task runs its own checks and its due checks, then its review. A task review runs no project gate. The final review then runs the project gate that the plan names. Settings label **Review cadence**. `review` has no effect while REVIEW is None. |
| `isolation` | enum | `worktree` | Where every writer works: one linked git `worktree` or one `staged-copy` per run, used by tasks, retries, validation and code review until [Apply](./FEATURES.md#apply-discard-and-undo); or `none`, your checkout itself, with no Apply. Unset reads `worktree`. `splitbrief init` does not write this key. |
| `compactionThreshold` | int >= 10 | unset | On resume, auto-compact persisted transcript context when compacted message count exceeds this threshold and the planner supports self-summarisation. |
| `compactionFormat` | enum | `auto` | Summary format for transcript compaction: `auto` selects structured JSON for `api` planners, freeform text for `cli`; `freeform` preserves legacy markdown/text summaries; `structured` requires Zod-validated JSON and falls back to freeform text if validation fails. |

Headless runs approve the plan card automatically. Pass `--allow-protected-writes` to confirm the exact protected writes listed on the plan. With `approve: none`, the run skips the card and issues no confirmations.

Review each brief as well as the final change.

```yaml
workflow:
  review: task
```

### Implementer isolation

`workflow.isolation` chooses the workspace for planning, implementation, validation and review. SPLITBRIEF opens it before the first planner call. In Settings, press Space on Isolation to choose `worktree`, `staged-copy` or `none`. See [workspace data flow](https://github.com/b4r7x/splitbrief/blob/main/docs/HOW-IT-WORKS.md#run-workspace-and-apply).

| Value | What it does | Cost |
|---|---|---|
| `worktree` (default) | One linked git worktree, detached at your project's current commit, with no branch of its own. Its files take the file modes of your project. Installed Node dependencies are linked. Python virtualenvs, Go caches and Rust target directories are not linked. | One worktree creation per run. |
| `staged-copy` | One project copy per run, reused by tasks, retries and continuation. It excludes `.git`, `node_modules`, `.splitbrief/`, `.trees/` and credential files. It has no git history or installed dependencies. | One full project copy per run. |
| `none` (shown as "your checkout") | The implementer of every transport works in your checkout itself. SPLITBRIEF writes an extracted-code implementer's code there. Validation, checks and review run there. A passing review or the end of a REVIEW None run closes it without Apply. | No setup. Your checkout holds the run's edits as they happen. |

SPLITBRIEF can fall back to a staged copy if worktree creation fails. The project must be a Git repository with at least one commit. The staged copy follows Git’s ignore rules.

Distinct runs can start from the same checkout. Normally, a new isolated workspace includes your local edits. When another live run uses checkout mode, the isolated run uses the Git commit at HEAD when it starts. This also applies if it falls back to a staged copy. If there is no commit yet, make one before starting the isolated run alongside the checkout run.

A staged copy saves files at the start of each brief and attempt so the run can restore them.

An empty `.commandcode/taste/taste.md` that a run creates is Command Code's own state. It stays out of review, the run patch and Apply. To keep the file in the run's changes, give it content or stage it in the run worktree. A profile that exists when the run starts remains a project file.

**Checkout mode (`none`).** The run records its mode once in `state.json` (`workspace.kind: 'checkout'`). A later config change does not move a recorded run. Readiness warns about uncommitted changes and names the `reverted/` backup folder. Choose this mode only if you want runs to edit your checkout directly. Multiple checkout runs can edit the same files. A revert restores recorded writes only while the checkout still matches the recorded result. SPLITBRIEF preserves and names files with ambiguous edits. This protects overlapping SPLITBRIEF calls and edits made after a call settles. Avoid saving edits during an active CLI tool call. SPLITBRIEF cannot reliably distinguish those edits from writes the tool makes during the call. A CLI planner can also stop if files change during its call. It recognizes a completed write from another run when the recorded contents and permissions match the change. An edit or a commit between two implementer calls publishes a warning, and the next checks read the checkout as it is. A Git write during a call stops the run with `checkout-changed`. The implementer sees your `.env` and your gitignored files, because it works in the checkout. Every revert SPLITBRIEF makes in the checkout first saves the bytes it replaces under `.splitbrief/sessions/<id>/reverted/<stamp>/`.

Readiness checks for stacks the worktree cannot serve. These include linked Node workspace packages (`package.json` workspaces or `pnpm-workspace.yaml`), a Python editable install in a virtualenv under the project, `go.work`, and a Cargo workspace with a checkout `target/` directory. Links can resolve to checkout sources instead of workspace changes. With `workflow.isolation` unset, each finding blocks preparation. In the terminal UI, press **alt+c use your checkout** or **alt+w keep the worktree**. SPLITBRIEF saves the choice to `.splitbrief/config.yaml` and retries preparation. For unattended commands, set `workflow.isolation: none` or `workflow.isolation: worktree` in that file. To choose staged copy in the terminal UI, open Settings and select Isolation. An explicit `worktree` or `staged-copy` keeps these as warnings, and `none` silences them. Readiness never selects another mode automatically. Verify that configured checks assess the workspace candidate. The staged-copy fallback does not supply missing dependencies.

The workspace survives while the run stays open. [HOW-IT-WORKS.md](https://github.com/b4r7x/splitbrief/blob/main/docs/HOW-IT-WORKS.md#run-workspace-and-apply) owns its worktree location and persistence. [Apply](./FEATURES.md#apply-discard-and-undo) owns checkout integration and closure. No strategy provides shell or network confinement.

The worktree PATH includes the linked `node_modules/.bin`, resolved to its real path in the project. When the repository already ignores `node_modules`, SPLITBRIEF adds a rooted `/node_modules` line to the shared `.git/info/exclude`. This keeps the dependency symlink out of change detection. The entry uses a `# splitbrief run isolation <session id>` marker for cleanup. A repository that does not ignore `node_modules` falls back to `staged-copy`. If dependency linking fails during workspace acquisition, acquisition keeps the workspace usable and reports the error as a warning. During a base re-run, that error instead settles the row as *not verified at the run base*.

```yaml
workflow:
  isolation: worktree
```

### YAML examples

Use this config to keep isolated changes separate in a project where worktrees are unavailable.

```yaml
workflow:
  isolation: staged-copy
```

Minimal (the plan waits for your approval):

```yaml
workflow:
  approve: plan
```

Run due checks after each task, then review that task. A task review runs no project gate. Only the final review runs the project gate that the plan names:

```yaml
workflow:
  approve: plan
  review: task
```

Headless CI:

```yaml
workflow:
  approve: none
```

**When to use what:**
- `isolation: worktree` (the default) creates a run workspace with installed Node dependencies linked, and your checkout receives the result at Apply. Choose `staged-copy` when a linked worktree cannot serve the project and a copy can. Both strategies need checks that can run inside the workspace.
- `isolation: none` when the stack only works in the checkout (linked workspaces, editable installs, a shared build cache), or when you want the edits in your project as they happen. See the [checkout mode rules](#implementer-isolation).

Set `workflow.approve` to control when the [plan card](./FEATURES.md#the-plan-card) waits for approval. Set `workflow.review` to choose when reviews run.

---

## 8. `hooks`

Workflow lifecycle hooks. Quick overview here; full schema, trust model, and substitution rules in [HOOKS-CONFIG.md](./HOOKS-CONFIG.md).

Use a script file for shell hooks. SPLITBRIEF rejects shell launchers such as `sh` and `bash` as the hook command.

YAML:

```yaml
hooks:
  pre_task:
    - command: ./scripts/snapshot-state.sh
      timeout_ms: 10000
      on_failure: warn
  post_task:
    - name: notify
      command: ./scripts/slack-ping.sh
      args: ["task complete"]
      on_failure: ignore
  on_error:
    - command: ./scripts/page-oncall.sh
      on_failure: warn
```

**When to use:** any cross-cutting concern that should run regardless of which task is executing — formatting, secret-scanning, notifications, snapshotting external state, audit logging.

**See also:** [HOOKS-CONFIG.md](./HOOKS-CONFIG.md) for trust prompts (`--allow-hooks`), substitution variables, environment passed to hook processes.

---

## 9. `approval`

Protected-path confirmation for file writes during the build. It is separate from `workflow.approve`, which controls the plan card. The block is strict: an unknown key fails the load.

| Field | Type | Default | Description |
|---|---|---|---|
| `feedRejectionsToPlanner` | boolean | `true` | When the user rejects an op, send the rejection back to the planner so it can adapt. |

To omit your earlier write rejections from the next planner prompt, set this option.

```yaml
approval:
  feedRejectionsToPlanner: false
```

## 10. `palette`

Custom slash-command actions for the in-TUI command palette.
SPLITBRIEF ignores entries that name an unknown slash command.

YAML:

```yaml
palette:
  customActions:
    - id: accept-run
      label: "Accept current run"
      description: "Mark the current run state as accepted"
      command: /run accept
    - id: briefs
      label: "Show briefs"
      command: /tasks
```

**When to use:** surfacing project-specific runbook actions inside SPLITBRIEF's TUI without leaving the session.

**See also:** [SLASH-COMMANDS-REFERENCE.md](./SLASH-COMMANDS-REFERENCE.md).

---

## 11. Session storage

SPLITBRIEF stores sessions in the project's `.splitbrief/` directory.

---

## 13. Environment variables

### Provider authentication

A `cli` runner uses the sign-in that the tool already has; sign in with the tool's own command. A session tool gets no API key of your shell. OpenCode and Kilo Code get every `*_API_KEY` of your shell ([API-KEYS.md §Child environment](./API-KEYS.md#child-environment)). Provider and model routes do not change how a tool signs in.

A custom provider has no inferable env var name, so it must set `service`, `offering`, `apiBase`, and an inline `apiKey` in YAML — an `apiKey: env:VAR` reference is refused for a provider the catalog does not know. `cli` `command-code` has no credential environment variable — its published CLI documentation names none, so it authenticates only through its own `cmd login` session, which the sandbox bridges as files.

### What checks receive

The commands SPLITBRIEF runs itself get a sanitized environment. [§4 What a check can reach](#what-a-check-can-reach) is its one home: the kept variables, the dropped ones, and what to do when a test needs a variable from your shell.

### What SPLITBRIEF's git calls receive

SPLITBRIEF runs its own git calls through simple-git 4. simple-git removes every `GIT_*` variable and `EDITOR`, `VISUAL`, `PAGER` and `PREFIX` from the environment of each call. It also sets `GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS=true`.

SPLITBRIEF keeps the variables that reach a remote or a checkout filter:

- Protocol: `GIT_ALLOW_PROTOCOL`, `GIT_PROTOCOL_FROM_USER`.
- SSH and prompts: `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_TERMINAL_PROMPT`.
- Proxy: `GIT_PROXY_COMMAND`, `GIT_PROXY_SSL_CAINFO`, `GIT_PROXY_SSL_CERT`, `GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED`, `GIT_PROXY_SSL_KEY`.
- SSL: `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`, `GIT_SSL_CERT`, `GIT_SSL_CERT_PASSWORD_PROTECTED`, `GIT_SSL_CIPHER_LIST`, `GIT_SSL_KEY`, `GIT_SSL_NO_VERIFY`, `GIT_SSL_VERSION`.
- HTTP: `GIT_HTTP_LOW_SPEED_LIMIT`, `GIT_HTTP_LOW_SPEED_TIME`, `GIT_HTTP_MAX_REQUESTS`, `GIT_HTTP_PROXY_AUTHMETHOD`, `GIT_HTTP_USER_AGENT`, `GIT_CURL_FTP_NO_EPSV`.
- Git LFS checkout: `GIT_LFS_SKIP_SMUDGE`, `GIT_LFS_SKIP_DOWNLOAD_ERRORS`.

Every other `GIT_*` variable does not reach git, for example `GIT_CONFIG_GLOBAL`, `GIT_TRACE` or `GIT_EDITOR`. Put a setting that SPLITBRIEF's git calls need in `~/.gitconfig`, `~/.config/git/config` or the repository config.

### Runtime overrides

| Variable | Purpose |
|---|---|
| `SPLITBRIEF_CONTEXT_LENGTH` | Sets a Prompt budget for the default implementer profile, the same as `implementer.contextLength`: a task or brief whose estimate does not fit it stops. It wins over `implementer.contextLength` in the config file, and the `--implementer-context-length` flag wins over it. Applies only to the default implementer profile. It does not change any provider-side model limit. |

### TUI / process

| Variable | Purpose |
|---|---|
| `CI` | If truthy, suppress fullscreen/alternate-screen rendering. Use `--json` or `--plain` when stdout must be machine-readable. |
| `TERM_PROGRAM` | Kitty keyboard-protocol detection for advanced key bindings. |
| `FORCE_HYPERLINK` | `1` (or any non-empty value other than `0`/`false`) forces OSC 8 hyperlink emission for markdown links; `0`/`false` forces plain styled labels; otherwise SPLITBRIEF sniffs `TERM_PROGRAM`/`VTE_VERSION`/`KITTY_WINDOW_ID`/`WT_SESSION`/`TERM` (Apple Terminal is excluded from auto-detection). The only configuration-surface change of the file-link feature — no YAML key. |
| `SPLITBRIEF_REDUCE_MOTION` / `REDUCE_MOTION` | Set to `1` to pin TUI spinner frames and slow status ticks to 1s. |
| `VISUAL` | Explicit external editor for the plan card's `plan.json` (`Ctrl+O`) and for **Show diff**. Takes precedence over every other editor source, including detected GUI editors. |
| `EDITOR` | External editor fallback when `VISUAL` is unset or empty. For `plan.json`, non-terminal values are used before auto-detected GUI editors; terminal editors such as `vim` or `nano` are used only after GUI detection and macOS `open -W -t` fail. Implicit GUI detection probes only safe absolute `PATH` segments and honors Windows `PATHEXT` plus `.cmd`, `.exe`, and `.bat` shims. **Show diff** uses `EDITOR` as it is and never detects a GUI editor. |
| `PAGER` | The pager for **Show diff** when `VISUAL` and `EDITOR` are both unset or empty. When `PAGER` is unset too, Show diff uses `less`. Show diff keeps `less` open on its own screen, also on a short patch and when `LESS` or `PAGER` sets `-e`, `-E`, `-F`, `-m`, `-M` or `-X`, and the `less` prompt reads `Press q to return.` |

---

## CLI overrides and validation

Use the [CLI reference](./CLI-REFERENCE.md) to look up flags. Run `splitbrief doctor` to check the selected tools, their sign-in and the project config.

See [Migration guides](./MIGRATION.md#config-changes-in-version-3) for retired and removed keys.

## 17. Full production example

A representative config: Claude Code subscription as planner, a small model behind your own OpenAI-compatible endpoint as implementer, hooks, and plan approval. Use it as a starting point, then adjust credentials, hooks, and approval for your environment.

<!-- config-example: full-production -->
```yaml
version: 3

# ---------- Planner: Claude Code on its own sign-in ----------
planner:
  kind: cli
  tool: claude-code
  model: opus
  contextLength: 1000000
  effort: high
  timeout: 600000
  # Moves the planner to Codex when Claude Code hits a spent account or a long limit.
  fallback:
    tool: codex
    model: gpt-5-codex

# ---------- Implementer: small model behind your own endpoint ----------
# contextLength is the input window, not the output cap; max_tokens is clamped to
# the model's max-output limit independently.
implementer:
  kind: api
  provider: custom-endpoint
  service: custom-endpoint
  offering: payg
  apiBase: https://api.example.test/v1
  apiKey: <paste-your-endpoint-key>
  model: your-implementer-model
  contextLength: 32768
  timeout: 240000

# ---------- Validation: reviewer checks on, pinned test command ----------
validation:
  end_checks: true
  test_command: npm test -- --run --reporter=dot

# ---------- Workflow: plan approval, manual commits ----------
workflow:
  approve: plan
  isolation: worktree

# ---------- Hooks: format, secret-scan, notify ----------
hooks:
  pre_task:
    - command: ./scripts/snapshot-external-state.sh
      timeout_ms: 15000
      on_failure: warn
  post_task:
    - name: notify
      command: ./scripts/slack-ping.sh
      args: ["task complete"]
      on_failure: ignore
  on_error:
    - command: ./scripts/page-oncall.sh
      on_failure: warn
  on_complete:
    - command: ./scripts/upload-artifacts.sh
      timeout_ms: 60000
      on_failure: warn

# ---------- Approval: a write to a protected path asks ----------
approval:
  feedRejectionsToPlanner: true

# ---------- Custom palette actions ----------
palette:
  customActions:
    - id: briefs
      label: "Show briefs"
      command: /tasks
    - id: accept-run
      label: "Accept current run"
      command: /run accept
```

What this run needs locally (never commit credential values):
- Your endpoint key in place of `<paste-your-endpoint-key>` for the implementer
- A signed-in CLI tool for each CLI seat; each tool runs with the sign-in that it already has

Then:

```bash
splitbrief start --allow-hooks "your feature description"
```

---

## 18. API providers

Reference for the `kind: api` providers in SPLITBRIEF. Credential handling: [API-KEYS.md](./API-KEYS.md).

### Service and offering

API runners store **service** identity separately from **offering** semantics:

| Field | Meaning |
|---|---|
| `service` | Stable provider identity (for example your own custom-endpoint name). |
| `offering` | Commercial posture: `payg`, `free-quota`, `coding-subscription`, or `local`. |

Credential prefix or env presence validates the configured offering but **never chooses or changes** the offering.

### Bundled model catalog

For a named CLI model, SPLITBRIEF uses a context window from the tool's model list, then models.dev, then the bundled catalog. For an API model from a catalog provider, SPLITBRIEF checks models.dev first. Set `contextLength` for a custom API endpoint to give SPLITBRIEF its input window.

No bundled row is **`recommended`**: every row is **`compatible-only`**.

### Generic remote OpenAI-compatible endpoint

Use a custom `provider` string only when you control the endpoint. SPLITBRIEF cannot infer a safe env var name for unknown providers. **Normalized-origin trust** is required: the declared `apiBase` origin must be the only origin that receives the configured credential; redirects to another origin are rejected with `provider-endpoint-invalid` rather than followed.

A custom provider must carry an **inline** `apiKey`. `apiKey: env:VAR_NAME` is refused for provider names the catalog does not know (`Custom/unknown provider … cannot use env apiKey reference`), so an unrecognized `apiBase` in a checked-in config can never reach one of your environment credentials. Substitute your own key locally and keep the file out of version control — `.splitbrief/` is gitignored by `splitbrief init`.

<!-- config-api-generic-remote: remote -->
```yaml
implementer:
  kind: api
  provider: custom-openai-compatible
  service: custom-openai-compatible
  offering: payg
  apiBase: https://llm.internal.example/v1
  apiKey: <paste-your-endpoint-key>
  model: hosted-model
```

### Required API identity triple

Every `kind: api` block declares all three of `provider`, `service`, and `offering`:

- A block with a provider name of your own that omits `service` or `offering` fails validation with the missing path named in the error, for example `planner.service`.
- Custom providers declare their own `service` and `offering` alongside an explicit `apiBase`.

Writing the triple explicitly keeps the selected service and its credentials aligned.

### Named implementer profiles

`implementerProfiles` (§3) reuses the same runner schema as top-level `implementer`, including `service`/`offering` on API profiles. Profile names are stable identifiers (`codex-small`, `small-cloud`, …). Task routing picks one capable profile per Task Brief.

### Excluded API offerings

These offerings have no built-in provider ID, descriptor, endpoint policy or picker row. **Generic endpoint only** means you can reach the endpoint through the [generic endpoint configuration](#generic-remote-openai-compatible-endpoint) above, without SPLITBRIEF support. Excluded CLI candidates: [PLANNERS-AND-IMPLEMENTERS.md](https://github.com/b4r7x/splitbrief/blob/main/docs/PLANNERS-AND-IMPLEMENTERS.md#excluded-researched-candidates).

<!-- api-excluded-offerings -->
| offering | support | reason |
|---|---|---|
| `minimax-token-plan` | Not supported | The `sk-cp-…` plan key is documented for "any OpenAI-compatible tool", but the plan is limited to individual interactive development with dynamic throttling, and an orchestrated SPLITBRIEF run is not confirmed as interactive use. PAYG `minimax` is unaffected. |
| `kimi-code` | Not supported | Personal-interactive-only guidelines prohibit non-interactive automation and batch use, and SPLITBRIEF is not on the supported-tool lists. Never spoof another client identity. PAYG `moonshot` is unaffected. |
| `zai-coding-plan` | Not supported | GLM Coding Plan terms restrict quota to officially supported tools and prohibit SDK or custom-app direct calls without a separate written agreement. PAYG `zai` is unaffected. |
| `alibaba-coding-plan` | Not supported | Plan terms expressly prohibit automated scripts, application backends and non-interactive use, and the `sk-sp-…` key is scoped to that route. PAYG `dashscope` is unaffected. |
| `siliconflow` | Not supported | `stream_options.include_usage` is undocumented, the extra `eos` finish reason has no mapping, model churn is high, 40K TPM can block a brief, and public terms restrict commercial and third-party use. |
| `cloudflare` | Generic endpoint only | The account-scoped base (`…/accounts/{account_id}/ai/v1`) needs a dynamic endpoint, and free neurons are not comparable to tokens. There is no Cloudflare-specific transport. |
| `github-models` | Not supported | A public preview for experimentation, with a typical 8K input / 4K output account-tier cap far below the practical brief size. |
| `huggingface` | Generic endpoint only | The USD 0.10/month free credit is negligible, and capability and data policy vary by downstream provider. |
| `vllm` | Generic endpoint only | Ports, auth and models are operator-defined; a per-deployment provider ID adds nothing over the generic endpoint block. |
| `localai` | Generic endpoint only | The same operator-defined surface as vLLM across a broader backend set; behaviour depends on the selected backend, not on a SPLITBRIEF descriptor. |
| `local-openai` | Generic endpoint only | Configure a generic local OpenAI-compatible server as a custom API provider. |
| `sambanova` | Not supported | The official free-tier and onboarding pages conflict, and the documented free rate is only 20 requests/day. |
| `nvidia-nim` | Not supported | Hosted free use is for prototyping and development only; production use requires NVIDIA AI Enterprise licensing. |

---

## See also

- [Run guide](./FEATURES.md) — the planning session and plan approval in depth
- [HOOKS-CONFIG.md](./HOOKS-CONFIG.md) — hook events, configuration fields and trust
- [API-KEYS.md](./API-KEYS.md) — secret handling and redaction
- [SLASH-COMMANDS-REFERENCE.md](./SLASH-COMMANDS-REFERENCE.md) — runtime overrides and palette commands
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md#config) — diagnosing config load failures
