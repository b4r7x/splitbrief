# CLI Reference

Complete reference for every `splitbrief` command.

```
SPLITBRIEF — an orchestrator of two coding tools: one plans and reviews, the other executes, and it holds the contract, validation, retry, escalation and evidence
```

## Global behavior

- **Binary name:** `splitbrief`. The `npm run dev -- <cmd>` form is equivalent during local development.
- **Working directory:** Most commands accept `--project <dir>`. When omitted, the project starts from the current working directory. Every command then canonicalizes it to the git toplevel, so a session started from `packages/web` is the same session `status`, `doctor` and `resume` see from the repository root, and `spec` never auto-creates a second config next to a nested `package.json`. An explicit `--project` pointing inside a repository prints a one-line relocation warning; a bare subdirectory invocation relocates silently.
- **Runtime requirement:** the CLI reads `process.versions.node` before it parses anything and refuses a Node older than 22, the lowest major in `package.json`'s `engines.node` (`^22.0.0 || ^24.0.0`), with `splitbrief requires Node.js 22 or newer; this process is Node.js <version>.`
- **Mistyped subcommands:** `start` is the default command, so a bare token becomes a feature description. To stop `splitbrief doctro` from buying a planner call, a single bare operand that is not a registered command but is within one edit of a short command name (≤ 4 characters) or two edits of a longer one is rejected: `unknown command 'doctro' — did you mean 'doctor'?`, exit `1`. Transpositions count as one edit. The guard only looks at an invocation whose leading operand run is exactly one whitespace-free token, so `splitbrief "fix the typo"`, `splitbrief fix the typo` and the explicit `splitbrief start doctro` all still run. The guard skips tokens that start with `@`; they are file references, and `start` handles their refusal.
- **Exit codes:**
  - `0` — success.
  - `1` — generic CLI failure. Almost every command throws via `cliError(message)` which defaults to `exitCode: 1`. The top-level handler prints `Error: <message>` to stderr and exits with the carried code.
  - `2`: `start` refuses an `@file` input, an empty feature description before `@file` inputs, or a feature description that starts with `@`. Guardrail hooks also use this code.
  - `130`, `143`, `129`: a command stopped by SIGINT, SIGTERM or SIGHUP. Before it exits, it stops the tool checks it started, ends their tool processes and removes their temporary folders. A headless run (`--plain` or `--json`) stops resumably. See [Headless event stream](#headless-event-stream---json).
- **Error format:** Command errors print `Error: <message>` in red on stderr. Blocked `doctor` readiness prints its report on stdout and exits `1` without a repeated error message. Use `doctor --json` to read readiness blockers programmatically.

### Global options

`splitbrief --help` lists these entries next to the eight commands in the [Command index](#command-index).

| Option or command | Description |
|---|---|
| `-V, --version` | Print the version number and exit. |
| `-h, --help` | Print help and exit. After a command name, it prints the help for that command. |
| `help [command]` | Print the top-level help, or the help for `command`. |

## Command index

| # | Command | Purpose |
|---|---|---|
| 1 | `splitbrief start` | Launch a workflow (TUI or headless). Also the default command: `splitbrief "feature"` works without `start`. |
| 2 | `splitbrief spec` | Run the planning session only — write `plan.json`, `plan.md` and `tasks.md`, no implementation. |
| 3 | `splitbrief init` | Create `.splitbrief/config.yaml` with detected models. |
| 4 | `splitbrief status` | Show the state of the default run. |
| 5 | `splitbrief resume` | Continue a saved run or watch one open elsewhere. |
| 6 | `splitbrief continue` | Open a run or take a recovery or Apply action. |
| 7 | `splitbrief doctor` | Check run readiness without creating a workflow session. |
| 8 | `splitbrief review` | Review the working-tree diff in one reviewer call — no session, no planning. |

---

## splitbrief start

**Synopsis**

```
splitbrief start [feature] [files...] [options]
```

Launch a complete plan-and-implement workflow. Without a feature argument the TUI opens to the home screen so you can pick one interactively. With a feature, SPLITBRIEF runs one planning session, shows the plan card (unless `workflow.approve: none`), then dispatches the implementer loop. You can start independent runs in the same project. Each run gets its own worktree or staged copy before planning unless you choose [checkout mode](./CONFIGURATION.md#implementer-isolation).

Without a config, the TUI opens Setup and proposes detected ready tools. If a ready tool other than BUILD can review, the proposal uses it for REVIEW. Otherwise, REVIEW follows PLAN. Setup saves your choices to `.splitbrief/config.yaml`. A headless start (`--plain` or `--json`) saves a detected ready crew before starting; runner flags apply to that invocation. If detection finds no default crew, supplying every seat through runner flags saves that crew instead. In that case, REVIEW follows PLAN unless a flag sets it. If any seat is unavailable, start exits with a `splitbrief init` instruction and writes no config.

**Shorthand.** `splitbrief "feature"` is equivalent to `splitbrief start "feature"` — `start` is the default command (`isDefault`). No subcommand required for the happy path.

**`@file` syntax.** Put the feature description first, then the `@file` inputs. Example: `splitbrief "refactor auth" @context.md @screenshot.png`. A feature description cannot start with `@`. Example: `splitbrief "Implement @mentions in comments"`.

An `@file` input is the user's explicit choice. SPLITBRIEF reads the file wherever it is. Use an absolute path, a path relative to the project root, or `~/…`. SPLITBRIEF expands only a leading `~/` to the home folder. It follows symlinks. The file must exist, be a regular file, be at most 10 MiB, and be readable.

Text must use UTF-8 and contain no control bytes except whitespace. SPLITBRIEF refuses binary content with `not-text`. Images must use PNG, JPEG, GIF, WebP, or BMP.

Text enters planner context on every planner call and stays in the run's `state.json`. Images become planner attachments. The transcript lists each file as `text · <path>` or `image · <path>` under the request. Paths inside the project are relative; outside paths are resolved and absolute. `--plain` prints one `attached files:` line. `--json` carries `attachedInputs` on the `user_message` event.

Any refused input stops `start` before the run begins, with exit code `2`. One error names every refused input, its reason, and the fix. An empty feature description before `@file` inputs also stops `start` with exit code `2`. SPLITBRIEF attaches nothing from that command line.

CLI `@file` arguments are strict: a missing file always refuses the command. The [composer syntax](./FEATURES.md#file-context-injection) also accepts references within a message. A bare composer `@word` stays text when no file exists.

**A bare path.** A path without `@` in the feature text stays text. The plan seat uses its own tools and policy to read it. An `api` plan seat shows one warning before planning for existing absolute paths. The TUI shows the warning in the transcript. `--plain` and `splitbrief spec` write it to stderr. `--json` writes it as a `warning` record on stdout.

The warning reads `The plan seat reads no files, so it cannot open <p1>, <p2>. Put @ before a file path to attach its text.`

### Usage

```
splitbrief start [feature] [files...] \
  [--planner <tool>] [--planner-model <model>] \
  [--planner-api-base <url>] [--planner-api-key-env <var>] [--planner-args <arg>] \
  [--planner-output-format <format>] [--planner-context-length <number>] \
  [--implementer <provider>] [--implementer-model <model>] \
  [--implementer-api-base <url>] [--implementer-api-key-env <var>] [--implementer-args <arg>] \
  [--implementer-output-format <format>] [--implementer-context-length <number>] \
  [--reviewer <tool>] [--reviewer-model <model>] \
  [--reviewer-api-base <url>] [--reviewer-api-key-env <var>] [--reviewer-args <arg>] \
  [--reviewer-output-format <format>] [--reviewer-context-length <number>] \
  [--model <model>] [--provider <provider>] \
  [--planner-effort <level>] [--reviewer-effort <level>] \
  [--skills <ids>] [--project <dir>] \
  [--no-fullscreen] [--no-mouse] [--hover] \
  [--allow-hooks] [--allow-repo-runners] [--allow-unverified-auth] [--on-seat-down <halt|switch>] \
  [--json]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--planner <tool>` | string | from config | Planner tool: `claude-code`, `codex`, `opencode`, `kilo-code`, `cursor`, `command-code`, `antigravity`. `splitbrief start --help` prints the same list. A CLI tool id here always selects the CLI; an API provider that reuses a CLI tool's id is configured in `.splitbrief/config.yaml` (`kind: api`) and cannot be selected by this flag. |
| `--planner-model <model>` | string | from config | Planner model (CLI and API planners). |
| `--planner-api-base <url>` | string | from config | Planner API base URL. Applies only to `api` runners; ignored for other kinds, with a readiness warning. |
| `--planner-api-key-env <var>` | string | from config | Environment variable holding the planner API key; stored as an `env:<var>` reference. A bare name is normalized to `env:<var>`. Applies only to `api` runners; ignored otherwise, with a readiness warning. |
| `--planner-args <arg>` | string | from config | Append one planner CLI/shell argument. Repeatable; each use adds another argument. Applies to `cli`, `shell`, and `agent` runners. |
| `--planner-output-format <format>` | enum | from config | Planner output format: `stream-json`, `jsonl`, `text`, or `opencode`. Applies to `cli`, `shell`, and `agent` runners. |
| `--planner-context-length <number>` | number | from config | Planner context length in tokens. Consumed only by the `api` planner kind, where it sizes the request's `max_tokens` output budget; other kinds delegate the budget to their backend and ignore it. |
| `--planner-effort <level>` | enum | — | Planner effort hint: `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. The seat's tool accepts a subset and reports what it rejects. A seat whose tool takes no effort flag does not get the value: the readiness warning `--planner-effort is ignored: <reason>.` (`config.warning`) names it, with the fix `Remove the flag from the command.` |
| `--implementer <provider>` | string | from config | Implementer provider: `claude-code`, `codex`, `opencode`, `kilo-code`, `cursor`, `command-code`, `antigravity`. `splitbrief start --help` prints the same list. A CLI tool id here always selects the CLI; an API provider that reuses a CLI tool's id is configured in `.splitbrief/config.yaml` (`kind: api`) and cannot be selected by this flag. |
| `--implementer-model <model>` | string | from config | Implementer model identifier. |
| `--implementer-api-base <url>` | string | from config | Implementer API base URL. Applies only to `api` runners; ignored for other kinds, with a readiness warning. |
| `--implementer-api-key-env <var>` | string | from config | Environment variable holding the implementer API key; stored as an `env:<var>` reference. A bare name is normalized to `env:<var>`. Applies only to `api` runners; ignored otherwise, with a readiness warning. |
| `--implementer-args <arg>` | string | from config | Append one implementer CLI/shell argument. Repeatable; each use adds another argument. Applies to `cli`, `shell`, and `agent` runners. |
| `--implementer-output-format <format>` | enum | from config | Implementer output format: `stream-json`, `jsonl`, `text`, or `opencode`. Applies to `cli`, `shell`, and `agent` runners. |
| `--implementer-context-length <number>` | number | from config | Implementer context length in tokens. |
| `--reviewer <tool>` | string | from config | Reviewer tool. Same tools as `--planner`. Without any `--reviewer-*` flag and without a `reviewer` block in config, the planner keeps the review seat. `--reviewer` gives a None REVIEW a runner for that run. A CLI tool id here always selects the CLI; an API provider that reuses a CLI tool's id is configured in `.splitbrief/config.yaml` (`kind: api`) and cannot be selected by this flag. |
| `--reviewer-model <model>` | string | from config | Reviewer model (CLI and API reviewers). |
| `--reviewer-api-base <url>` | string | from config | Reviewer API base URL. Applies only to `api` runners; ignored for other kinds, with a readiness warning. |
| `--reviewer-api-key-env <var>` | string | from config | Environment variable holding the reviewer API key; stored as an `env:<var>` reference. Applies only to `api` runners; ignored otherwise, with a readiness warning. |
| `--reviewer-args <arg>` | string | from config | Append one reviewer CLI/shell argument. Repeatable. Applies to `cli`, `shell`, and `agent` runners. |
| `--reviewer-output-format <format>` | enum | from config | Reviewer output format: `stream-json`, `jsonl`, `text`, or `opencode`. Applies to `cli`, `shell`, and `agent` runners. |
| `--reviewer-context-length <number>` | number | from config | Reviewer context length in tokens. Consumed only by the `api` kind, where it sizes the request's `max_tokens` budget. |
| `--reviewer-effort <level>` | enum | — | Reviewer effort hint: `off`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. The seat's tool accepts a subset and reports what it rejects. Requires the review seat to have its own runner: with no `reviewer` block in config and no `--reviewer`, the run is refused with a message naming `--reviewer`. A None REVIEW is refused the same way. A configured reviewer whose tool takes no effort flag does not get the value: the readiness warning `--reviewer-effort is ignored: <reason>.` (`config.warning`) names it, with the fix `Remove the flag from the command.` |
| `--model <model>` | string | — | Alias for `--implementer-model`. |
| `--provider <provider>` | string | — | Alias for `--implementer`. |
| `--skills <ids>` | string | — | Comma-separated skill ids to attach to every seat for this run. Resolved against the same scan roots as the `/skills` picker before planning starts. An unknown id fails with `Unknown skill: <id> (scanned: <roots>)` and exit `2`. On `start` it applies in both modes and preselects the skills in the interactive picker. On `resume` and `continue` it applies in both modes, to that continue only — it is not saved, so a later continue without it uses the selection the run saved when it started. |
| `--yolo` | removed | — | Rejected with a removed-flag error. Only a protected-path write asks; the plan card follows `workflow.approve`. |
| `--project <dir>` | path | cwd | Project directory. |
| `--no-fullscreen` | boolean | fullscreen on | Disable the alternate screen buffer. Useful when piping or debugging. |
| `--no-mouse` | boolean | mouse on | Disable Ink mouse tracking — click, hover and scroll. Tracking runs only in fullscreen, so `--no-fullscreen` disables it too and leaves this flag a no-op. |
| `--hover` | boolean | `false` | Opt in to hover highlighting under the mouse. Requires both mouse tracking and fullscreen; a no-op with `--no-mouse` or `--no-fullscreen`. |
| `--allow-hooks` | boolean | `false` | Trust the hook config without prompting (CI). |
| `--allow-repo-runners` | boolean | `false` | Grant this run every `shell`/`agent` runner command the project config declares, including profile runners, package-manager script indirection, and project-local PATH resolution. Headless runs have no other way past the trust prompt; the grant is not persisted. The run keeps the grant while SPLITBRIEF stays open: after a stop, Resume, `⏎`, `/resume` or `/sessions` continue it under the same grant. A new SPLITBRIEF process needs the flag again (`splitbrief continue --allow-repo-runners`). A command or argument that contains `{prompt}` fails config validation; SPLITBRIEF sends the prompt on stdin. |
| `--allow-unverified-auth` | boolean | `false` | Let a headless run proceed when a compatible CLI runner's authentication could not be verified. Only affects headless runs (`--json` or `--plain`); interactive runs disclose the unverified state and prompt instead. |
| `--json` | boolean | `false` | Headless: emit public NDJSON records to stdout, skip TUI. Workflow events are wrapped as `{ "type": "event", "data": <EngineEvent> }`. Requires a `feature`. |
| `--plain` | boolean | `false` | Headless: emit one plain line per phase, task, reviewer check, review and completion instead of NDJSON (see [Plain output stream](#plain-output-stream---plain)). Requires a `feature`. Mutually exclusive with `--json`. |
| `--on-seat-down <policy>` | enum | unset | Headless: `halt` stops on a seat-down halt; `switch` applies the seat's declared `fallback` at once. Unset applies a declared fallback too. `switch` with no declared fallback exits `2`. The swap goes through the TUI's own path, and a swap that leaves the halt pending exits `1` with `recovery_required`. See [Seat down](./APPROVAL-AND-RECOVERY.md#seat-down). |

### Examples

```bash
# Shorthand — no subcommand needed (start is default)
splitbrief "fix the typo in README"

# With @file context injection
splitbrief "refactor auth" @design-notes.md @screenshot.png

# Interactive TUI (no feature → home screen)
splitbrief start

# A workflow on a feature description
splitbrief start "extract auth into module"

# Headless / CI: stream NDJSON events
splitbrief start --json "fix flaky test in user.test.ts"

# Headless / CI: line shapes a shell script can read
splitbrief start --plain "fix flaky test in user.test.ts"

```

### Exit codes

- `0` — workflow completed (or TUI exited cleanly). A run with REVIEW None exits `0` when it reaches `complete`: it has no review that can fail.
- `1` — invalid or unwritable config, planner/implementer failure, a pending recovery nobody answered, a final review that ended `failed`, or a run that did not reach `complete` (it is saved `open` or `ended` and can be continued with `splitbrief continue <id>`), or any uncaught error.
- `2` — an invalid flag combination, such as `--plain` together with `--json`, or an unusable flag value such as an unknown `--skills` id or a `--action` that names no continue action. `start` refuses an `@file` input, an empty feature description before `@file` inputs, or a feature description that starts with `@`.
- `130` — a headless run stopped by SIGINT. `143` — by SIGTERM. `129` — by SIGHUP. The run stops resumably.

### Files affected

- **Reads:** `.splitbrief/config.yaml`, `.splitbrief/sessions/<id>/state.json` (if resuming), repo files supplied to the planner.
- **Writes:** `.splitbrief/sessions/<id>/{readiness.json,plan.json,plan.md,tasks.md,state.json,session.jsonl}`, working-tree changes by the implementer.

### See also

- `splitbrief spec` — planning only, no implementation.
- `splitbrief resume` — continue an interrupted run.
- [WORKFLOW.md](./WORKFLOW.md), [ARCHITECTURE.md](./ARCHITECTURE.md), [CONFIGURATION.md](./CONFIGURATION.md).

### Behavior notes

- `start` does not accept `--action`; use `continue --action` to answer recovery or settle a ready run.
- `--json` requires a feature where it starts a new workflow.
- `--plain` and `--json` are two renderings of one headless stream and cannot share stdout; passing both exits `2` with `--plain and --json cannot be combined; choose one output mode.`
- Before planner or implementer calls, `start` computes Run Readiness. Blockers stop the run. Each warning appears as a Warning row under your request when the run starts, with its details and fix as `splitbrief doctor` prints them, and `--json` also emits it in the readiness report. The compact session artifact is `.splitbrief/sessions/<id>/readiness.json`; it keeps each warning and blocker with its details and fix. Stable `stateId` values and copyable remediations for missing-binary, untrusted-path, version, authentication, endpoint, credential-family, protocol, quota/rate, and conflicting-argument conditions are documented under `splitbrief doctor --json`.
- Readiness inspects validation configuration and package-script posture only. It runs no validation command, model call or network probe.
- An admitted `start --json` opens with a `readiness_report` that carries the saved `sessionId`. A blocked admission reports readiness without a session ID.
- The `setupWorkflow()` step may show an interactive setup screen if config is incomplete; pass `--allow-hooks` in CI to skip the hook-trust prompt.
- The `--reviewer-*` flags start from whatever runner currently holds the review seat — the `reviewer` block when config has one, the planner when it does not — and write the result back as the reviewer. `--reviewer` gives a None REVIEW a runner for that run, and the flags start from the planner; if no flag applies, REVIEW stays None. If no `--reviewer-*` flag applies to the resolved runner kind, nothing is written and the planner keeps the review seat; a flag that names the planner's own tool still writes an explicit `reviewer` block, so the seat is admitted and displayed on its own. The nine flags are declared once, so `start`, `resume` and `continue` all accept them.
- Runner override flags are validated against the resolved runner kind. `--planner-api-base` / `--reviewer-api-base` / `--implementer-api-base` apply only to `api` runners, and `--planner-api-key-env` / `--reviewer-api-key-env` / `--implementer-api-key-env` apply only to `api` runners. Passing one for an incompatible kind drops the value rather than erroring. Its notice (e.g. `--planner-api-base is ignored: the planner 'cli' runner does not use it.`) is a readiness warning (`config.warning`), and its fix reads `Remove the flag from the command.` It shows as a Warning row under your request when the run starts, and on stderr in `--plain`; `--json` emits it in the readiness report. A continue with the flag shows it once under the resume line. `splitbrief spec` and `splitbrief review` print it on stderr.

---

## splitbrief spec

**Synopsis**

```
splitbrief spec <feature> [options]
```

Run only the planning session. It writes `plan.json`, `plan.md` and `tasks.md` to a fresh session folder, then exits without invoking the implementer. Useful for review-only flows or scripting.

Without a config, spec saves a detected ready crew to `.splitbrief/config.yaml`. If no crew is ready, it asks you to run `splitbrief init` and leaves the config absent.

The planning session is the same one `splitbrief start` runs ([WORKFLOW.md](./WORKFLOW.md#3-the-planning-session)): the planner answers with one typed plan, SPLITBRIEF checks it (`checkPlan`, plus the context fit when a Prompt budget is set), and a plan that fails its checks goes back to the planner once.

### Usage

```
splitbrief spec <feature> [--project <dir>] [--allow-hooks] [--allow-repo-runners] [--allow-unverified-auth] [runner options]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--project <dir>` | path | cwd | Project directory. |
| `--allow-hooks` | boolean | `false` | Trust the hook config without prompting (CI). |
| `--allow-repo-runners` | boolean | `false` | Grant this run the planner runner command the project config declares. |
| `--allow-unverified-auth` | boolean | `false` | Let headless planning proceed when a compatible CLI's sign-in could not be confirmed. |

`spec` accepts the planner, implementer and reviewer overrides listed in the [start options](#options), including `--model` and `--provider` for the implementer. These overrides apply to the current invocation and leave an existing project config untouched. Only the planner runs. The implementer settings inform the plan.

### Examples

```bash
# Plan a feature for review
splitbrief spec "add SSO via Okta"

# Run in another repo
splitbrief spec --project ../service-a "add health endpoint"

# CI-friendly invocation (no terminal: every question takes its default)
splitbrief spec --allow-hooks "tighten zod schemas"
```

### Exit codes

- `0` — the plan passed its checks and `plan.json`, `plan.md` and `tasks.md` were written.
- `1` — not a git repo, invalid or unwritable config, hooks distrusted, a removed flag (`--mode`, `--approve`), planner failure, a plan that failed its checks again after one repair, a third round of questions, init failure, or any other failure (the underlying error message is preserved through `Error.cause`).

### Files affected

- **Reads:** `.splitbrief/config.yaml`, repo files passed to the planner, `~/.splitbrief/trust/hooks.json`.
- **Writes:** `plan.json`, `plan.md` and `tasks.md` under `.splitbrief/sessions/<id>/`. Planning with `spec` leaves the default workflow selection unchanged.
- **On a failed planner call:** SPLITBRIEF removes the session directory and preserves the previous default run.

### See also

- `splitbrief start` — full plan-and-implement.
- [TASK-CONTRACT.md](./TASK-CONTRACT.md#the-plan-contract), [WORKFLOW.md](./WORKFLOW.md).

### Behavior notes

- If a compatible planner's sign-in status is unknown or its sign-in check times out, `spec` prints a warning before planning in a terminal. With piped input, pass `--allow-unverified-auth` to proceed.
- The line printed before planning starts names the feature and the planner: `Planning feature: <feature> (planner: <name>)`.
- The planner's stream is not echoed: its answer is typed JSON.
- A network failure or a server error on the planner call retries the same call up to 10 times. The first wait is 2s, each wait doubles, and no wait is longer than 60s. A `retry-after` from the provider sets the wait instead. Each retry prints one line: `Network or server failure · retry <n> of 10 in <wait>`.
- A usage limit that names its reset makes the command wait until that reset. Then it calls the planner once more. The wait prints one line: `Waiting for <tool> · resets <clock>`. A limit that names no reset, or a limit on the call after the wait, fails the command with exit code `1`.
- Questions: the planner may ask questions, for at most two rounds, and every question carries a default. `spec` prints them under `The planner asks:`. In a terminal it reads one line (`Your answer (⏎ takes the defaults): `), and an empty line takes the defaults. Without a terminal every question takes its default.
- The planner is told the BUILD context when it is known: the profile's declared `contextLength`, else the model catalog. `spec` takes no `--skills`, so its prompt carries no skills block, as a `start` with no skills selected.
- `spec` shows no plan card. `--mode` and `--approve` were removed and fail the command with exit code 1.
- The stale-session sweep runs before the new session is prepared — a crashed prior run will not block this one.
- Session id is generated from the feature. The final summary prints `Planning complete.`, the session id and the path of `plan.json`, `plan.md` and `tasks.md`, with the task count as `(N tasks)`.

---

## splitbrief review

**Synopsis**

```
splitbrief review [options]
```

One reviewer call over the current diff. The command needs no session: it creates none, runs no planning phase and enters no state machine. It collects the diff, hands it to the review seat with the same review prompt a full run uses, and writes the review to `.splitbrief/reviews/<timestamp>/review.json` and `review.md`. A CLI review seat reads the diff from `change.diff` in that folder, which its prompt names; an API, shell or agent seat takes the diff in its prompt. Then it prints the rendered review, the verdict and the findings.

Without a config, review saves a detected ready crew to `.splitbrief/config.yaml`. If no crew is ready, it asks you to run `splitbrief init` and leaves the config absent.

Without `--base`, the diff is the staged changes, the unstaged changes and the untracked files. With `--base <ref>`, it is `git diff <ref>` plus the untracked files. Untracked files under `.splitbrief/` and `.trees/` are left out.

The specification line in that prompt reads `none — review for correctness, scope creep, and test coverage of the diff`, because a one-shot review has no spec and no Task Briefs to check against.

### Usage

```
splitbrief review [--reviewer <tool>[:<model>][@<effort>]] [--base <ref>] [--project <dir>] [--allow-repo-runners] [--allow-unverified-auth]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--reviewer <spec>` | seat | the configured reviewer, else the planner; required while REVIEW is None | The review seat in the same grammar the skills use for `impl=` / `review=`: `<tool>[:<model>][@<effort>]`, split on the first `:` and the last `@`. `codex`, `codex@high`, `opencode:opencode-go/kimi-k3@high` are all valid. The `@` word is the variant on a variant-channel tool (opencode, kilo-code) and the effort on every other tool, as in `continue --action switch-seat:`. A seat whose tool takes neither does not get the word: stderr names it, for example `@high in --reviewer is ignored: the Cursor Agent CLI model id sets the effort.`, with the fix `Remove @high from --reviewer.` |
| `--base <ref>` | git ref | working tree | Diff against this ref (`git diff <ref>` plus untracked files) instead of the uncommitted working tree. |
| `--project <dir>` | path | cwd | Project directory. |
| `--allow-repo-runners` | boolean | `false` | Grant this run the shell/agent runner commands the project config declares. |
| `--allow-unverified-auth` | boolean | `false` | Let this review run headless when the review seat's CLI authentication could not be verified. A one-shot review runs no hooks, so there is no `--allow-hooks` to pass. |

### Examples

```bash
# Review everything uncommitted
splitbrief review

# Review the branch against main, with a second-opinion seat
splitbrief review --base main --reviewer codex@high

# Review another repo's working tree
splitbrief review --project ../service-a
```

### Exit codes

- `0` for `pass`, `pass_with_notes`, or `nothing to review`.
- `1` if the command cannot run the review, get a usable verdict, or save the review.
- `2` for `fail`. The command saves the review and prints its findings before exiting.

### Files affected

- **Reads:** `.splitbrief/config.yaml`, the git diff, repo files the reviewer opens itself.
- **Writes:** `.splitbrief/reviews/<YYYY-MM-DD-HHMMSS>/review.json` (the verdict record) and `review.md` (the rendered review) next to it. For a CLI review seat, also `change.diff`, the diff the seat reads. Nothing under `.splitbrief/sessions/`, and the `.splitbrief/active` pointer is never touched.

### See also

- `splitbrief start` — the full loop, whose final review uses the same prompt with the run's spec and briefs.
- [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md) — the three seats and how the review seat resolves.

### Behavior notes

- Refuses while REVIEW is None. Pass `--reviewer`.
- The review seat resolves exactly once, through `resolveReviewerRunner`: a configured `reviewer:` block, or the planner holding the seat. `--reviewer` overrides that seat for this call only; nothing is written back to the config.
- The reviewer runs in its tool's read-only mode (for Claude Code, `--permission-mode plan`).
- A clean tree prints `nothing to review` and exits `0` before any runner is constructed — the command never spawns a tool with nothing to say.
- Before the call the command prints one line that names the subject and the seat: `Reviewing the working tree (reviewer: <seat>)`, or `Reviewing changes since <ref> (reviewer: <seat>)` with `--base`.
- The reviewer call takes the same retries and the same wait as `splitbrief spec`. It prints the same lines: `Network or server failure · retry <n> of 10 in <wait>` and `Waiting for <tool> · resets <clock>`.
- The reviewer's live output is not printed. After the call, the rendered review prints with terminal control sequences stripped, then the verdict, each finding by severity (`critical`, `warning`, `note`) and the path of `review.md`.

---

## splitbrief doctor

**Synopsis**

```
splitbrief doctor [--project <dir>] [--json] [--probe-seat <plan|build|review>]
```

Check whether the current repository and SPLITBRIEF configuration are ready for a safe run. The readiness report is read-only. It makes no model call and writes nothing: no `.splitbrief/active`, session folders, worktrees, snapshots or config rewrites. With `SPLITBRIEF_DEBUG` set, it writes only the debug log. With `--probe-seat`, `doctor` makes one paid call instead of the report; see [Seat probe](#seat-probe---probe-seat). The readiness report probes each configured CLI runner the way `start` does — installation, trust, version, authentication, and the arg vector SPLITBRIEF would emit compared against that binary's own `--help` — and runs no validation subprocess.

With plan approval enabled, the TUI waits for you to approve the plan. Headless runs approve it automatically. Context windows are sized automatically unless you set an override. Tool permission warnings explain what your coding tools can do; open Settings > Crew to change a seat.

Doctor and `start` check the tool's sign-in for automatic seats, including seats with no model field. For OpenCode and Kilo Code, an explicit `provider/model` selection also lets them check the provider route. When a route needs a model listing, both commands use the saved listing if it applies or read it from the tool. If a listing saved before OpenCode joined the crew omits the selected provider, doctor and `start` request a fresh listing that includes providers from the project's `opencode.json`.

| Sign-in state | Doctor result |
|---|---|
| Empty credential store, own gateway (`opencode/…` or `kilo/…`) | Tool sign-in blocker only, whether the gateway model is listed, missing, or the model listing cannot be read. |
| Empty credential store, explicit external provider | A current listing of any model from that provider clears the blocker for that seat. If the provider is absent or the listing cannot be read, the blocker remains. Neither case produces a route warning. |
| Empty credential store, automatic, omitted, or providerless model | Tool sign-in blocker only. It names only the seats that still need sign-in. |
| Matching provider credential | The gateway or external route passes the sign-in check regardless of the model listing. |
| Credentials for other providers only | The tool's own gateway gets a route warning regardless of the model listing. An external provider gets one only if a readable listing contains no current model from that provider. |
| Unreadable credential listing | No provider-specific warning. |

With an empty credential store, a seat on `opencode/big-pickle` reports `OpenCode CLI is not signed in.` even when the model appears in the listing.

When doctor shows a route warning, it names the seat and the tool's sign-in command.

```
  warning  BUILD: OpenCode CLI has no credential for ollama-cloud.
           Fix: Run `opencode auth login ollama-cloud`, or choose another model in Settings > Crew > BUILD.
```

`start` shows the same warning before the run spends a call. When OpenCode then refuses the route, the seat halts as **Seat down** with the same sentence; see [Approval and recovery](./APPROVAL-AND-RECOVERY.md).

With `validation.render` set, the REVIEW line says when the review seat cannot see images. That seat cannot verify the criteria of a render check. The sentence is a detail of the `ok` line. It is not a warning, and the exit code does not change:

```
  ok       REVIEW OpenCode CLI · opencode-go/qwen3.7-max configured.
           The review seat, OpenCode CLI, cannot see images. The criteria of render checks cannot pass with this seat. In Settings > Crew > REVIEW, change the review seat to a tool that reads images.
```

A review seat that follows PLAN gets the same sentence under its inherited line. A None REVIEW reads `REVIEW None. No review, no end-of-run checks and no render check run.`, with no such sentence. See [Render checks and the review seat](./CONFIGURATION.md#render-checks-and-the-review-seat).

### Usage

```
splitbrief doctor [--project <dir>] [--json] [--probe-seat <plan|build|review>]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--project <dir>` | path | cwd | Project directory. |
| `--json` | boolean | `false` | Emit one stable JSON readiness object to stdout for automation (`doctor --json`). |
| `--probe-seat <seat>` | string | — | Make one paid call through the `plan`, `build` or `review` seat's CLI adapter instead of the readiness report. See [Seat probe](#seat-probe---probe-seat). |

### Examples

```bash
splitbrief doctor
splitbrief doctor --project ../service-a

# Automation: stable stateId + remediation per check
splitbrief doctor --json

# One paid call through the build seat: is its sign-in and quota working?
splitbrief doctor --probe-seat build
```

### Exit codes

- `0` for ready or ready with warnings. With `--probe-seat`, the probe passed and its record was saved.
- `1` for blocked readiness. With `--json`, the command writes the readiness report before exiting. With `--probe-seat`, the probe failed, could not start, or could not save its record.

### Files affected

- **Reads:** git status, `.splitbrief/config.yaml` when present, `.splitbrief/active` when present, `package.json` when present, and each configured CLI runner's own version, auth, and `--help` output (read-only probes of the trusted executable identity).
- **Writes:** none for the readiness report. `--probe-seat` appends one record to `.splitbrief/probes/<tool>-<date>.jsonl`.

### Seat probe (`--probe-seat`)

`splitbrief doctor --probe-seat <plan|build|review>` makes one paid call through that seat's CLI adapter. Use it to learn whether the seat's sign-in and quota work before a run spends a planning phase.

- **What it runs:** the prompt `Reply with the word ok.`, with the seat's own tool, model, effort, variant and args. The call runs in a temporary empty git repository, in the same sandbox environment a run uses, and the repository is deleted after the call.
- **Limits:** the call has a 60-second time limit and a 64 KiB output limit.
- **Only the probe runs:** the readiness report and the preparation preflights do not run, so a readiness blocker does not stop the probe. `--json` has no effect on it.
- **Output:** one line, `Seat probe <seat>: <class>`. The class is `passed` when the call completed with exit status `0`; otherwise it is the failure class, and a second line prints `First error: <line>`.
- **Record:** the probe appends one JSON line to `.splitbrief/probes/<tool>-<date>.jsonl` (file mode `0600`). It holds the time, seat, tool, class, exit status, the time-limit and output-limit flags, and the stdout and stderr with the seat's credential values removed.
- **Exit codes.** A saved `passed` probe exits `0`. A failed probe exits `1`, as do errors starting the call or saving its record.

### JSON output (`doctor --json`)

`splitbrief doctor --json` writes a single JSON object to stdout (not NDJSON):

```json
{ "type": "readiness_report", "report": { "generatedAt": "...", "projectDir": "...", "status": "ready|blocked|warning", "counts": { ... }, "nextAction": { ... }, "checks": [ ... ], "metadata": { ... } } }
```

`report.checks` is a flat list; section titles from human output are omitted. Each check carries:

| Field | Meaning |
|---|---|
| `id` | Stable check identifier (for example `runners.cli.claude-code.readiness`, `config.invalid`). |
| `severity` | `ok`, `info`, `warning`, or `blocker`. |
| `summary` | One-line human summary. |
| `stateId` | Stable diagnostic state ID when the check maps to a known failure family; `null` otherwise. |
| `remediation` | Copyable next action when `stateId` is set or the check supplies a fix; `null` otherwise. |
| `details` | Optional detail lines (secret-redacted). |
| `nextAction` | Optional structured pointer (`kind`, `label`, `command`). |
| `modelSelection` | On `runners.<role>.configured`, and on `runners.reviewer.inherited` for a REVIEW that follows PLAN: `auto` (automatic selection), `explicit` (a model ID), or `unset` (no `model` key). Absent on other checks. |
| `seats` | On a check for a CLI problem: every seat it stops (`PLAN`, `BUILD`, `BUILD (<profile>)`, `REVIEW`). One check covers every seat that shares the problem, so a seat `id` such as `runners.preparation.planner` names only the first of them. Absent on other checks. |

Human and JSON output share the same remediation strings. CLI executable identity paths and secrets are redacted from check text; `projectDir` is emitted verbatim as the absolute project directory.

`start --json` uses the same `report` fields and adds `sessionId` when admission creates a run. `resume --json` opens with a `session` record. See [FEATURES.md](./FEATURES.md).

### Readiness diagnostic state IDs

CLI readiness, config validation, and provider posture checks map to stable `stateId` values. Prefer `stateId` and `remediation` in automation instead of parsing free-form text.

| `stateId` | Condition | Copyable remediation |
|---|---|---|
| `missing-binary` | Configured CLI is not installed or not on PATH. | Install the configured CLI, then run `splitbrief doctor` again. |
| `untrusted-path` | Executable identity does not match the trusted fingerprint (untrusted project-bin or stale fingerprint). | Install the configured CLI outside the project. Put its absolute directory first on PATH, then run `splitbrief doctor` again. |
| `incompatible-version` | Installed CLI version is outside the tested or qualified range. | Install the tested CLI version, then run `splitbrief doctor` again. |
| `version-timeout` | The CLI version check timed out. | Run the configured CLI with `--version` in a terminal and wait for it to finish, then run `splitbrief doctor` again. |
| `unauthenticated` | Required credentials are missing or invalid. | Sign in to the configured CLI, then run `splitbrief doctor` again. |
| `auth-unknown` | Auth probe could not determine login state. | If a call to the CLI fails to authenticate, sign in again. Stored credentials do not prove a session; only a real call does. |
| `auth-timeout` | The CLI sign-in check timed out. | Run SPLITBRIEF in a terminal to review the sign-in warning, or pass --allow-unverified-auth to start without confirming sign-in. |
| `auth-offline` | The CLI sign-in check could not connect. | Check the network connection, then run `splitbrief doctor` again. |
| `auth-malformed` | SPLITBRIEF could not read the CLI sign-in check result. | Run `splitbrief doctor` again. If the result is still unreadable, update the CLI. |
| `auth-policy-denied` | An access policy denied the CLI sign-in check. | Check the account and access policy, then run `splitbrief doctor` again. |
| `endpoint-invalid` | Provider `apiBase` violates the declared endpoint policy (wrong scheme, origin, or redirect target). | Fix the provider endpoint to match its declared policy, then run `splitbrief doctor` again. |
| `credential-family-mismatch` | Environment credential prefix or family does not match the declared provider. | Use a credential that matches the declared provider family, then run `splitbrief doctor` again. |
| `protocol-failure` | CLI or API output protocol error, including a missing terminal result line. | Check the CLI or provider version and output protocol, then run `splitbrief doctor` again. |
| `quota-rate-limit` | Provider returned quota or rate-limit pressure (for example HTTP 429). | Wait for quota or rate limits to reset, reduce request volume, or switch providers, then run `splitbrief doctor` again. |
| `conflicting-args` | Runner configuration contains mutually exclusive CLI arguments. | Remove conflicting runner arguments from the config, then run `splitbrief doctor` again. |

On Linux, Antigravity session authentication reports `auth-policy-denied`. Choose another tool in Settings > Crew, or use macOS. Other policy refusals use the account and access policy remedy above.

CLI installation, trust, version, and auth mapping for admitted tools: [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md). Endpoint and credential rules: [CONFIGURATION.md](./CONFIGURATION.md), [API-KEYS.md](./API-KEYS.md).

### Runner outcome states (workflow commands)

During `start`, `spec`, `resume`, and other commands that invoke planners or implementers, subprocess failures normalize to `RunnerOutcome` states in session events and `session.jsonl`. These differ from readiness `stateId` values but use the same copyable remediation pattern:

| `state` | Condition | Copyable remediation |
|---|---|---|
| `output-budget-breach` | An API seat's answer reached the provider's output token limit before it was complete. | The provider ended the answer at its output token limit. Ask for a shorter answer or choose a model with a larger output limit, then retry. |
| `no-staged-change` | Implementer completed without staging the expected working-tree change. | Make the requested change in the staged project, then retry. |

Other distinguishable runner outcomes (`spawn-not-found`, `protocol-failure`, `incompatible-version`, `unauthenticated`, and others) are documented in [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md) and [ENGINE.md](./ENGINE.md). Symptom-oriented guidance: [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).

### See also

- [FEATURES.md](./FEATURES.md) — when to run doctor and how readiness gates `start`.
- [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md) — admitted CLI readiness states and runner contracts.
- [CONFIGURATION.md](./CONFIGURATION.md) — endpoint policy, runner args, and conflicting-flag validation.
- [API-KEYS.md](./API-KEYS.md) — credential resolution and provider families.
- [TROUBLESHOOTING.md](./TROUBLESHOOTING.md) — symptom to state ID to remediation.

### Behavior notes

- A blocked readiness report exits `1`. It prints each blocker once in the report, with no repeated `Error:` message on stderr.
- Missing config reports `splitbrief init`; legacy config warnings report `splitbrief init --reconfigure`, but `doctor` does not run setup commands.
- Every load-time config notice is listed, one per retired key (`codebase`, `workflow.mode`, `workflow.approve: all|spec|default`, `workflow.task_review`, `workflow.brief_review`, `workflow.speckit`, `approval.tiers`, `validation.typecheck|lint|test|typecheck_command|lint_command`; see [CONFIGURATION.md §16](./CONFIGURATION.md#retired-keys-that-still-load)). The **Workflow** section explains whether you approve the plan in the TUI or approval is automatic. Context windows are sized automatically; an explicit limit below 32,000 tokens gets a warning.
- A seat setting that the seat's tool does not apply is a warning: `runners.<seat>.effort-not-applied`, `runners.<seat>.variant-not-applied`, `runners.<seat>.temperature-not-applied` and `runners.<seat>.tool-call-limit-not-applied`, where `<seat>` is `planner`, `reviewer` or `implementer`. Each warning names its fix, for example `Delete variant from planner in .splitbrief/config.yaml.` On OpenCode CLI 2.0.0 or later, an automatic seat with a variant gets `runners.<seat>.variant-not-applied` too, with the fix `Choose a model for PLAN in Settings > Crew > PLAN.` BUILD gets no effort warning, and a REVIEW that follows PLAN gets none of its own. See [CONFIGURATION.md §15](./CONFIGURATION.md#15-validation-behavior).
- On Linux, when an implementer profile is `cli` `claude-code`, the check `runners.sandbox.claude-code` looks for `bwrap` and `socat` on `PATH`. If either program is missing, `splitbrief doctor` names each missing program in a warning and gives an install command. On Debian and Ubuntu, run `sudo apt-get install bubblewrap socat`. The run can start with this warning. `splitbrief spec` and `splitbrief review` call no implementer, so they skip it. It does not start the sandbox. See [TROUBLESHOOTING.md](./TROUBLESHOOTING.md#symptom-the-run-halted-with-tool-recipe-rejected-by-claude-code-cli-and-sandbox-required-but-unavailable).
- Validation readiness is posture only. It reports whether End-of-run checks are on (`validation.configured`; `validation.end-checks-off` is a warning when they are off), the command a planner `test` check resolves, and a missing npm script. With REVIEW None the summary reads `End-of-run checks: off (REVIEW is None).`, its detail reads `Each brief runs its own checks, except a render check. No other check runs.`, and no warning shows. It runs no command. The `--probe-validation` flag was removed: the plan names the project gate during the run, so no fixed command set exists to probe before it.
- Runner availability is probed for the `api` runners a run would call (`runners.availability.planner`, `runners.availability.implementer.<profile>`, and `runners.availability.reviewer` when a `reviewer` block is configured). Each probe is one model-list round trip against the endpoint the runner already targets. The probes run in parallel, and each waits up to one minute, the same limit as the tool checks. An unreachable planner or default implementer is a blocker — the planning phase runs before the implementer is first used — while a non-default profile is a warning. A runner that does not answer within the minute is reported as not answering in time, with the same severity as an unreachable one. A probe that could not run reports `not-probed` (info); it never reports available. When no probe runs at all, readiness says so and makes no claim (`runners.availability`).
- The arg-vector preflight runs here too, so a blocker `start` would raise can be inspected without starting a run: a flag the installed binary's help does not advertise is a blocker (`runners.cli.<tool>.arg-vector.<role>`), a flag it marks deprecated is a warning, and a help text that cannot be read reports ok. See [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).
- A `shell` or `agent` runner reaches execution only through an owner-only trust receipt, so `doctor` replays that admission read-only (`runners.consent.planner`, `runners.consent.implementer.<profile>`, and `runners.consent.reviewer` when a `reviewer` block is configured) instead of only warning that the runner can execute commands. The verdict is reported for a run started the way `doctor` was started: on a TTY it is a warning naming the one-time confirmation `start` would prompt for, and with `--json` or a non-TTY stdin it is the blocker a non-interactive run receives. Nothing is written and no receipt is granted — `doctor` takes no `--allow-repo-runners`, so a run that passes that flag can be admitted where `doctor` reports a blocker, and the check's remediation names the flag.
- Headless runner admission is replayed the same way: with `--json` or a non-TTY stdin, `doctor` runs the same `runners.preparation.*` checks `start --json` would fail on when a configured CLI runner lacks a trusted readiness identity or would otherwise be refused headless admission. Each check's remediation names `--allow-unverified-auth` when that flag would admit the run; `doctor` accepts no override flags, so a headless run that passes `--allow-unverified-auth` can proceed where `doctor` reports a blocker. Interactive `doctor` on a TTY does not emit these preparation blockers — interactive `start` discloses and prompts instead.
- `doctor --json` never prints decorative section banners; checks are serialized semantically for parsers.

---

## splitbrief init

**Synopsis**

```
splitbrief init [--project <dir>] [--reconfigure] [--yes]
```

Bootstrap a project. Opens the TUI setup screen with the detected planner / implementer providers and models. Until the first save, init writes nothing in your checkout. That save creates `.splitbrief/config.yaml` and adds `.splitbrief/` to `.gitignore` when git does not ignore it yet. Safe to re-run with `--reconfigure` to start over.

`--yes` skips the setup screen, detects ready tools and saves a crew. On a Codex-only machine, Codex fills every seat. If no crew is ready, init asks you to choose and sign in to your tools with `splitbrief init` and writes no config. This mode serves CI, container builds and piped shells: the setup screen needs a TTY, and without `--yes` a non-TTY invocation refuses and points at `--yes`.

### Usage

```
splitbrief init [--project <dir>] [--reconfigure] [--yes]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--project <dir>` | string | cwd | Project directory. Canonicalized to the git toplevel, like every other command. |
| `--reconfigure` | boolean | `false` | Overwrite an existing `.splitbrief/config.yaml`. Without this flag, init refuses to overwrite. |
| `--yes` | boolean | `false` | Detect and save a ready crew without the interactive picker. Requires no TTY. |

### Examples

```bash
# First-time setup in a repo
splitbrief init

# Non-interactive: CI, Dockerfile, or a piped shell
splitbrief init --yes

# Bootstrap another checkout without cd-ing into it
splitbrief init --yes --project ~/code/other-repo

# Throw away current config and start over
splitbrief init --reconfigure
```

### Exit codes

- `0` — config exists / was created and the TUI exited cleanly, or `--yes` wrote the config.
- `1` — no ready crew, no TTY and no `--yes`, TUI render failure, or unexpected I/O error.

### Files affected

- **Reads:** existing `.splitbrief/config.yaml` (to detect collision), provider environment.
- **Writes:** on the first save, `.splitbrief/config.yaml` and the `.splitbrief/` rule in `.gitignore` when git does not ignore `.splitbrief/` yet. A later successful CLI model listing writes `.splitbrief/cli-catalogs.json`.

### See also

- [CONFIGURATION.md](./CONFIGURATION.md) — every config field.
- [API-KEYS.md](./API-KEYS.md) — credential resolution.
- [BOOTSTRAP.md](./BOOTSTRAP.md) — startup sequence.

### Behavior notes

- If `.splitbrief/config.yaml` already exists and `--reconfigure` is not passed, init prints "Config already exists at .splitbrief/config.yaml" plus a hint and exits `0`.
- The TUI launches in fullscreen mode. The `setup` screen handoffs to the home screen when the user finishes.
- `--project` pointing inside a repository writes to the repository root, not the directory you named: init prints `--project <dir> is inside git repository <root>; using repository root.` and configures `<root>`.

---

## splitbrief status

**Synopsis**

```
splitbrief status [--project <dir>]
```

Show the default run selected by [`resume`](#splitbrief-resume). Output can include `Feature`, `Status`, `Task`, `Resume at`, `Started`, `Session`, `PLAN`, `BUILD`, `REVIEW`, `Done`, `Escalated`, and `Failed`, in that order. `Feature` is the feature description. `Status` reads `running`, `waiting for you`, `stopped`, `ready to apply`, or the closed outcome `applied`, `apply undone`, `discarded`, `ended` or `complete`. `Task` shows the brief position as `N/M`. Once every brief has settled it reads `M/M`. A run with no briefs yet prints no `Task` line. `Resume at` shows where an open run at rest will continue with the current REVIEW setting. `Started` is the time the run started, and `Session` is the session id. `PLAN`, `BUILD`, and `REVIEW` name the tool and model of each seat. `Done`, `Escalated`, and `Failed` count the briefs in that state.

### Usage

```
splitbrief status [--project <dir>]
```

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `--project <dir>` | path | cwd | Project directory. |

### Examples

```bash
# What is the current run doing?
splitbrief status

# Inspect a different repo
splitbrief status --project ../other-repo
```

### Exit codes

- `0` — always (status is read-only).
- `1` — only on unexpected I/O failure when reading session files.

### Files affected

- **Reads:** `.splitbrief/active`, `.splitbrief/sessions/<id>/state.json`.
- **Writes:** none.

### See also

- `splitbrief resume` opens the default run.

### Behavior notes

- If there is no default or other open run, prints `No active workflow.`
- Without a `reviewer:` block in the config, the planner holds the review seat, so the `REVIEW` line names the same tool and model as `PLAN`, also after the plan seat switches. A switch of the review seat gives `REVIEW` its own tool and model. With `reviewer: none` the `REVIEW` line reads `None`. `--reviewer` gives a None REVIEW a runner for that run, and the `REVIEW` line names it. The line follows a REVIEW change in Crew during the run: after a move to None it reads `None`, and after a move from None to a seat it names that seat, such as `REVIEW:    OpenAI Codex CLI · GPT-5.5`.
- `Done`, `Escalated`, `Failed` lines only appear when the corresponding count is non-zero.

---

## splitbrief resume

**Synopsis**

```
splitbrief resume [session-id-or-number] [options]
```

Open a run by session ID or numeric alias. With no argument, `resume` selects the most recently started or explicitly continued run. If the default is missing, closed or unavailable, SPLITBRIEF selects the newest saved open run. Watching a run leaves the default selection alone.

If another process drives the session, an interactive terminal opens it in a read-only view. The viewer follows live activity while that process reports a current heartbeat. If the heartbeat is stale, the viewer shows the last saved activity. After that process exits, press Enter or use `/resume` to continue an open run. Ready runs take Apply or Discard.

With `--plain`, `--json` or in CI, the command refuses to drive a session that another process already owns. Display flags apply to the viewer. Runner overrides and `--skills` apply when you continue the run.

The run screen needs a terminal. When starting a continuation without a terminal, use `--json` or `--plain`.

### Usage

```
splitbrief resume [session-id-or-number] \
  [--planner <tool>] [--planner-model <model>] \
  [--planner-api-base <url>] [--planner-api-key-env <var>] [--planner-args <arg>] \
  [--planner-output-format <format>] [--planner-context-length <number>] \
  [--implementer <provider>] [--implementer-model <model>] \
  [--implementer-api-base <url>] [--implementer-api-key-env <var>] [--implementer-args <arg>] \
  [--implementer-output-format <format>] [--implementer-context-length <number>] \
  [--reviewer <tool>] [--reviewer-model <model>] \
  [--reviewer-api-base <url>] [--reviewer-api-key-env <var>] [--reviewer-args <arg>] \
  [--reviewer-output-format <format>] [--reviewer-context-length <number>] \
  [--model <model>] [--provider <provider>] \
  [--planner-effort <level>] [--reviewer-effort <level>] \
  [--skills <ids>] [--project <dir>] \
  [--no-fullscreen] [--no-mouse] [--hover] \
  [--allow-hooks] [--allow-repo-runners] [--json] [--plain]
```

### Options

Resume accepts the same workflow override options as `start`. See [`splitbrief start`](#splitbrief-start) for the shared runner flags.

| Flag | Notes |
|---|---|
| `<session-id-or-number>` | Session ID or numeric alias. Omit it to open the default run. |
| `--json` | Resume the run in headless mode, streaming NDJSON to stdout. |
| `--plain` | Resume the run in headless mode, writing plain lines to stdout. Mutually exclusive with `--json`. |
| `--on-seat-down <halt\|switch>` | Headless seat-down policy, as on `start`: `halt` stops on a seat-down halt, `switch` applies the declared `fallback`. Unset applies a declared fallback too. |
| `--skills <ids>` | Comma-separated skill ids for every seat. The list applies to that continue only: it is not saved, so a later continue without it uses the selection the run saved when it started. Applies in headless and interactive mode alike. |
| Planner, implementer and reviewer flags | Override the persisted values for this run only. |

### Examples

```bash
# Open the default run
splitbrief resume

# Open a named run, or use its number from the session list
splitbrief resume 2026-05-01-add-auth
splitbrief resume 1

# Resume in headless mode for CI re-runs
splitbrief resume --json

# Force a different implementer for the rest of the run
splitbrief resume --implementer claude-code --implementer-model claude-sonnet-4-5
```

### Exit codes

- `0` if the viewer exits normally or the run continues successfully.
- `1` if there is no eligible run, the saved state cannot load, the run is ready or closed, a headless command tries to drive an owned session, or the run fails.

### Files affected

- **Reads:** `.splitbrief/active`, the saved session state and transcript, and `.splitbrief/config.yaml` when continuing.
- **Writes during continuation:** run state, transcript and workspace edits. The viewer reads the saved run.

### See also

- `splitbrief start` — fresh run.
- `splitbrief continue` — continue a run by id or alias.
- `splitbrief status` — see the current phase before continuing.
- [WORKFLOW.md](./WORKFLOW.md) — schema migrations.

### Behavior notes

- The version guard rejects resume with: `saved state is from an older version and cannot be resumed. Please start a new workflow with 'splitbrief start'.`
- A session with a pending recovery is not refused headlessly. `resume --plain` and `resume --json` print the issue, the recommended action and the `splitbrief continue … --action …` line to stderr and exit `1`; pass that action to `continue` to carry on.
- A ready run is refused with `Run <id> is ready to apply.` and the two lines that apply or discard it (`splitbrief continue <id> --action apply|discard`). For a run accepted as is, the apply line names `--action apply-as-is`. A closed run is refused with `Run <id> is closed (<complete|ended|applied|undone|discarded>); nothing to resume.` A run killed during validation or escalation re-enters at the start of its brief. SPLITBRIEF restores the brief's changes from its task-start snapshot. In checkout mode it restores recorded writes whose current entries still match. See [run status](./WORKFLOW.md#run-status).
- A continuation prints a short `Resuming: <feature> (task N/M)` line before the TUI mounts. A run with no briefs yet prints `Resuming: <feature>` with no position. `N` never exceeds `M`: a run whose briefs have all settled reads `M/M`.
- The plan approval level comes from `workflow.approve`, else `plan`. Resume overwrites the level the run saved with that value. A run saved by an older release continues as one planning session if it stopped before its plan: its saved mode is ignored, and only the plan card (or nothing, under `approve: none`) opens before the build.

---

## splitbrief continue

**Synopsis**

```
splitbrief continue [session-id-or-number] [--action <skip|retry|restore|switch-seat:<tool>[:<model>][@<word>]|accept-as-is|end-run|apply|apply-as-is|discard>] [resume options]
```

Open a run by session ID or numeric alias. An interactive command without `--action` uses the same default and fallback as `resume`. With `--action`, pass a session ID or number to choose a run. If you omit it, the command acts on the current default only. In an interactive terminal, a command without `--action` can watch a session that another process owns. See [`resume`](#splitbrief-resume). With `--action`, `--plain` or `--json`, the command refuses to drive an owned session. `skip`, `retry`, `restore`, and `switch-seat` first answer a pending recovery. `accept-as-is` answers a halt that offers **Accept as is**, as that row does on the run screen. `end-run` closes an open run, with or without a pending recovery, as End run does on the run screen. If Apply did not finish, restore or retry Apply first. Use `--action apply` or `--action discard` to settle a run whose review passed in its workspace, or a REVIEW None run that waits for Apply. Use `--action apply-as-is` to apply a run that was accepted as is. The command refuses a closed run with exit `1`. With `--json`, the refusal writes an error record before the final `result`: `{"type":"error","message":"Run <id> is closed (<as>); nothing to resume."}`.

Without `--json` or `--plain`, a continue that carries the run on opens the run screen, which needs a terminal. In a shell with no TTY it exits `1` with `interactive mode needs a TTY — use --json or --plain`, as `start` does, before it answers a recovery: the run stays as it was. `end-run`, `discard` and `restore` never open the run screen. `apply` and `apply-as-is` open it only when the merged result goes through its checks again, and through its review when REVIEW names a seat; without a terminal that run then needs `splitbrief continue <id> --plain`. `accept-as-is` at final review does not carry the run on: the run is then ready to apply or closed. As **Skip review** after a task review, it carries the run on, so it needs a terminal, `--json` or `--plain`, as every continue that goes on does.

### Options

| Flag | Type | Default | Description |
|---|---|---|---|
| `<session-id-or-number>` | string \| number (positional) | default run | Session ID or numeric alias. When you pass `--action`, omitting the ID limits the action to the current default. |
| `--project <dir>` | path | cwd | Project directory. |
| `--allow-hooks` | boolean | `false` | Trust hook config without prompting. |
| `--allow-repo-runners` | boolean | `false` | Trust repo-local shell/agent runner commands from project config for resumed workflow execution. |
| `--action <skip\|retry\|restore\|switch-seat:<tool>[:<model>][@<word>]\|accept-as-is\|end-run\|apply\|apply-as-is\|discard>` | enum | — | `skip`, `retry`, `restore`, `switch-seat` and `accept-as-is` need a pending recovery and answer it. `switch-seat:<tool>[:<model>][@<word>]`: the `@<word>` is the variant on a variant-channel tool (opencode, kilo-code) and the effort on every other tool. `skip` means `skip-current-task`. `retry` means `retry-same-worker`. `restore` means `restore-backup`: after a partial Apply (`apply-partial`) it puts back the checkout files Apply replaced, from the Apply backup. No other halt offers it. It prints `Restored <n> files in your checkout.` on stderr, also with `--plain`, and leaves the run ready to apply, with the lines that apply or discard it. When it leaves files you changed after Apply, it also writes the warning `Restored Apply backup: <counts>; left as you changed them: <paths>` on stderr. `switch-seat:<tool>[:<model>]` moves the blocked seat. Without a model, the seat keeps no model and the tool runs its own default model. After a model refusal, `switch-seat:<tool>` on the seat's own tool drops the refused model, and `switch-seat:<tool>:<model>` names a listed model instead. `skip`, `retry` and `switch-seat` continue the run. `accept-as-is` answers a halt that offers **Accept as is**, as that row does on the run screen. With `--json`, the `recovery_required` record of such a halt lists `accept-as-is` in `availableActions`. The command records the accept and prints it on stderr in one sentence: `Run accepted as is with 1 red check and 2 open findings: V1 failed · npm test · <last output line>; <finding>; <finding>.` A worktree or staged-copy run is then ready to apply. The lines that apply or discard it follow on stderr. With `--json`, the command writes a `ready_to_apply` record with `override: true`, and its `applyCommand` ends in `--action apply-as-is`. A checkout run, or an older run without a workspace, closes, and the command prints `Run <id> closed.` as `end-run` does. In each case the command exits `0`. On a `review-input-too-large` halt, the same word is **Skip review**. At final review it gives the same results. After a task review it records the skip, and the run goes on. A halt that does not offer the row refuses the word: `Recovery action "accept-as-is" is not available for <reason>.` A run with no halt refuses it: `No pending recovery issue is available.` Each refusal exits `1` and leaves the run as it was. `end-run` closes an open run, with or without a pending recovery, as End run does on the run screen. If Apply did not finish, restore or retry Apply first. It prints `Run <id> closed.` and stops. With `--json` this line goes to stderr. For a checkout run, it adds ` The files it wrote are still on disk.` while files the run wrote are still in the checkout. A run that ended before its first brief started wrote no files, and a halt or a skip that put a brief's files back took them out, so the line does not show then. An older run without a workspace gets the line after a brief of the run started. On a run ready to apply, it closes the run `discarded` and keeps `run.patch`. An already closed run exits `1` with `Run <id> is closed (<as>); nothing to end.`. `apply` runs Apply on a run that is ready to apply. Apply merges the run workspace into the checkout. It prints `Applied <n> files to your checkout.` on stderr and closes the run `applied`. `apply` and `restore` first load `.splitbrief/config.yaml`: a config that does not load stops the command with exit `1` before it changes a file. `apply` and `apply-as-is` ask for hook trust before they change a file, so a refused command leaves the run ready to apply. Apply reads REVIEW from `.splitbrief/config.yaml`, or from `--reviewer` when the command passes it, each time it runs. If Apply changes the reviewed candidate, SPLITBRIEF runs its checks and whole-run review again, and prints `Your checkout changed files run <id> changed too; the merged result goes through its checks and review again.` on stderr. With REVIEW None it runs the checks only, and the line ends `goes through its checks again.` An Apply conflict halts with `Needs you (apply-conflict)`. A run accepted as is refuses `apply` with exit `1` and changes no file. The refusal names the word that applies the run: `Run <id> was accepted as is with <counts>; apply it as is with: splitbrief continue <id> --action apply-as-is`. `<counts>` reads, for example, `1 red check and 2 open findings`. `apply-as-is` applies a run that was accepted as is. It first prints the accept on stderr, in the sentence that `accept-as-is` prints, with each red check and each open finding. When the accept has a note, `Your note: <note>.` or `Planner's note: <note>.` follows the sentence. The word is the one confirmation that Apply needs for such a run. Apply then runs as it does for `apply`, with the same lines, results and exit codes. On a ready run that was not accepted as is, `apply-as-is` exits `1`, changes no file and reports `Run <id> was not accepted as is; apply it with: splitbrief continue <id> --action apply`. `discard` closes the run `discarded`. It keeps the run changes in `run.patch` in the session folder and prints `Run <id> discarded.` and the patch path on stderr. Discard does not apply the run result to the checkout. Apply and Discard keep stdout for the `--plain` and `--json` records. |
| `--skills <ids>` | string | — | Comma-separated skill ids for every seat, in headless and interactive mode alike. The list applies to that continue only: it is not saved, so a later continue without it uses the selection the run saved when it started. |
| `--json` | boolean | `false` | Continue the run in headless NDJSON mode. |
| `--plain` | boolean | `false` | Continue the run in headless plain-line mode. Mutually exclusive with `--json`. |
| `--on-seat-down <halt\|switch>` | enum | unset | Headless seat-down policy, as on `start`. See [Seat down](./APPROVAL-AND-RECOVERY.md#seat-down). |
| Other resume flags | — | — | Runner overrides, `--no-fullscreen`, `--no-mouse`, `--hover`. `--yolo` was removed. |

### Examples

```bash
# Open the default run
splitbrief continue

# Continue by numeric alias
splitbrief continue 1

# Continue a specific session
splitbrief continue 2026-05-01-add-auth

# Apply a run that is ready to apply
splitbrief continue 2026-05-01-add-auth --action apply

# Answer a pending recovery without a TUI: skip the blocked brief and carry on
splitbrief continue 2026-05-01-add-auth --action skip --plain

# Move a quota-blocked seat to another tool and carry on
splitbrief continue --action switch-seat:claude-code:sonnet --json

# Give up on a halted run: close it, keep everything it wrote
splitbrief continue 2026-05-01-add-auth --action end-run

# Accept a failed final review as it is, without a TUI
splitbrief continue 2026-05-01-add-auth --action accept-as-is

# Apply the run that was accepted as is
splitbrief continue 2026-05-01-add-auth --action apply-as-is
```

### Exit codes

- `0`: The viewer exited normally, the run continued, `--action accept-as-is` recorded the accept at final review, `--action end-run` closed an open run, or `--action apply|apply-as-is|discard` settled it. `end-run` needs no pending recovery. A ready run closes `discarded` and keeps `run.patch`.
- `1`: No run to continue, another process owns the session and observation is unavailable, unusable saved state, a closed run, a project config that does not load, or an underlying failure. `end-run` on an already closed run reports `Run <id> is closed (<as>); nothing to end.`. End run during a partial or interrupted Apply reports `Apply did not finish. Restore or retry Apply first, then end the run.`. Both refusals use the same `{"type":"error","message":"..."}` record with `--json`. `skip`, `retry`, `restore`, `switch-seat` and `accept-as-is` need a pending recovery. This code also covers an action the pending recovery does not allow. The refusal names the refused action and the halt reason: `Recovery action "<action>" is not available for <reason>.` `<action>` is the full name of the action, for example `skip-current-task` for `skip`. With `--json`, the `recovery_required` record of the halt lists the actions that the halt offers in `availableActions`. It also covers `--action apply|apply-as-is|discard` on a run that is not ready to apply; `apply-as-is` then reports `Run <id> is not ready to apply; --action apply-as-is settles a run that was accepted as is in its workspace.` It also covers `--action apply` on a run accepted as is, and `--action apply-as-is` on a ready run that was not accepted as is. Each of these two refusals names the word that applies the run.
- `130`, `143`, `129`: a headless continue stopped by SIGINT, SIGTERM or SIGHUP. During `--action apply`, `apply-as-is` or `restore`, Apply finishes first and prints its line; the code then follows the signal.
- `2`: `--action` did not name a continue action. The message is `'<value>' is not a continue action. Use skip, retry, restore, switch-seat:<tool>[:<model>][@<effort>], accept-as-is, end-run, apply, apply-as-is, or discard.` The message says `@<effort>`, which fits every tool except opencode and kilo-code; their `@` word is the variant.

### Files affected

- **Reads:** `.splitbrief/active`, `.splitbrief/sessions/<id>/lockfile.json`, `.splitbrief/sessions/<id>/state.json`.
- **Writes:** same as `resume`.

### See also

- `splitbrief resume` opens a run by ID, numeric alias or default selection.

### Behavior notes

- `continue` uses the existing resume path when an action continues the run. This path supports `--json` and `--plain`.
- `switch-seat` checks the requested tool before it saves the seat or clears the halt. If the check refuses the tool, `continue` shows the reason and keeps the halt, its choices, and the saved config.
- `--action end-run` records the close in `state.json`. It closes an open run, with or without a pending recovery, as End run does on the run screen. It refuses an unfinished Apply: restore or retry Apply first. The run lists as `ended`. A run ready to apply closes `discarded` and keeps `run.patch`. The command returns `0` without starting more work. An already closed run exits `1` with `Run <id> is closed (<as>); nothing to end.`. Apply and Discard also return `0` when they settle the run.
- The run continues from the state the recovery action leaves. After `accept-as-is` at final review, that state is ready to apply or closed, so the command stops there. Without `--action`, headless mode prints the pending recovery, recommended action, and exact `continue --action` command to stderr. It exits `1`. `resume --plain` behaves the same way.
- Both commands compare the crew they are about to run against the crew the session last ran with (`.splitbrief/sessions/<id>/seats.json`). A seat that changed prints one stderr line per seat — `PLAN seat changed <old> → <new>; context will be rebuilt` for the plan seat, `…; no seat reviews the rest of the run` when REVIEW moves to None, and `…; the rest of the run uses the new seat` for the others. A moved plan seat also drops the saved planner session, because it cannot be replayed on a different tool, so the run rebuilds planner context from the transcript. The run itself re-records the crew once it starts, so a resume that never gets past preparation keeps the notice for the next attempt, and an in-app resume from the sessions overlay maintains the record the same way (it records the change as a seat row ending in `crew changed`). The record compares the configured ids (`Claude Code CLI · opus · max`), so a model the catalog renames never reads as a seat that moved; it also keeps each seat's tool and model ids and the runner kind the seat ran on, and the notice spells both sides the way the crew rows and the workflow header do (`Claude Code CLI · Opus 5.5 · max`) — a custom API provider that reuses a CLI tool's name is spelled as the provider, not as that CLI. The record also keeps whether the review seat follows PLAN, so a closed run names a reviewer set to the planner's tool and model as its own REVIEW seat; a resume that adds or removes that reviewer rewrites the record without a notice. A record written before the ids, the runner kind or the review seat's PLAN mark were kept gains them on the next run without a notice; should that run report a seat change, its notice keeps the recorded labels on both sides.

---

## Cross-cutting reference

### Diagnostic state IDs and support

Commands in this section share stable `stateId` / `state` identifiers and copyable `remediation` strings with `splitbrief doctor --json` (see [`splitbrief doctor`](#splitbrief-doctor)). Canonical references: [PLANNERS-AND-IMPLEMENTERS.md](./PLANNERS-AND-IMPLEMENTERS.md), [CONFIGURATION.md](./CONFIGURATION.md), [TROUBLESHOOTING.md](./TROUBLESHOOTING.md).

### Common flags across multiple commands

| Flag | Commands | Default | Notes |
|---|---|---|---|
| `--project <dir>` | most | cwd | Project directory. |
| `--allow-hooks` | `start`, `resume`, `continue`, `spec` | `false` | Skip the hook-trust prompt. CI flag. |
| `--allow-repo-runners` | `start`, `resume`, `continue`, `spec`, `review` | `false` | Trust repo-local shell/agent runner execution from project config. Separate from hook trust. |
| `--allow-unverified-auth` | `start`, `resume`, `continue`, `spec`, `review` | `false` | Let a headless command proceed when a compatible CLI's sign-in could not be confirmed. |
| `--allow-protected-writes` | `start`, `resume`, `continue` | `false` | Confirm the exact protected writes listed on the plan when a headless run approves its plan card. |
| `--plain` | `start`, `resume`, `continue` | `false` | Plain-line headless stream — `phase:`, `task:`, `reviewer checks:`, `reviewer check …:`, `review:` and `done:` lines. Refuses to run alongside `--json` (exit `2`). |
| `--json` | `start`, `resume`, `continue`, `doctor` | `false` | Public NDJSON record stream for workflow commands; a single JSON object for `doctor`. The stream covers recovery actions, Apply, Discard and refusals for a resolved run. |

### Where state lives

| Path | Owner | Purpose |
|---|---|---|
| `.splitbrief/config.yaml` | `init` | Provider, model, workflow, and hooks config. |
| `.splitbrief/active` | Session selection | Points to the last session started or explicitly continued. Each session's lockfile records its liveness. |
| `.splitbrief/sessions/<id>/plan.json` | planning session | The checked plan: the one source the briefs compile from. |
| `.splitbrief/sessions/<id>/plan.md` | planning session | Rendering of `plan.json`; the body of the plan card. |
| `.splitbrief/sessions/<id>/tasks.md` | planning session | Rendering of the compiled Task Briefs. |
| `.splitbrief/sessions/<id>/state.json` | orchestrator | Persisted machine state for `resume` / `status`. |
| `.splitbrief/sessions/<id>/seats.json` | `start`, `resume`, `continue` | The crew the session last ran with, spelled as the crew rows spell it, so a resume can report a seat change. Rewritten by every run that starts, resumes included; a resume that never starts leaves it alone. |
| `.splitbrief/sessions/<id>/session.jsonl` | orchestrator | Append-only transcript and event log. |
| `.splitbrief/sessions/<id>/snapshots/<snap-id>/` | runtime `/run accept` | The run's snapshots: the run-start `baseline`, the `workspace-base` a workspace run starts from, the `pre-final-review` snapshot, the `post-task-<n>` snapshots of a checkout run and, for a run without a workspace, the accepted-run snapshot `/run accept` records, plus the run ledger. A workspace run restores from its Apply backup instead ([WORKFLOW.md §Apply](./WORKFLOW.md#apply)). |
| `~/.splitbrief/trust/hooks.json` | `start`/`resume`/`continue`/`spec` trust prompt | Hook trust receipts, owner-only, keyed by checkout. Never inside the project. |
| `$XDG_STATE_HOME/splitbrief/trees/<hash>/<session-id>/` | run isolation | The run's worktree, detached at the commit chosen before planning. SPLITBRIEF creates no branch for it. Defaults to `~/.local/state/splitbrief/trees/...` when `XDG_STATE_HOME` is unset; `<hash>` is the first 12 hex chars of `sha256(realpath(git-common-dir))` so every linked checkout shares one trees root. Outside `.git/` (direct-writing CLIs refuse paths there) and outside the project root (so project-rooted test globs never walk the second copy). `git worktree list` is how you find one that outlived its run. |

### Headless event stream (`--json`)

With `start --json`, `resume --json` or `continue --json`, stdout emits one public JSON record per line (NDJSON). The first record for an identified command carries `sessionId`. An admitted start opens with `readiness_report`. If the report exceeds the public size limit, its `warning` still carries the ID. Resume and continue open with `{ "type": "session", "sessionId": "<id>" }`, including when you select the run by alias or default.

Pass the emitted `sessionId` directly to `resume` or `continue`. The stream uses a stable `run:…` reference when redaction would change the ID or a suggested command. The same value appears in the stream's suggested commands.

The last record for that command is `result` with the same `sessionId`, the numeric `exitCode` and an `outcome` of `success`, `error` or `stopped`. When saved state is available, `status.kind` reports whether the run is `running`, `open`, `ready-to-apply` or `closed`. A closed run includes `status.as`. A run ready to apply includes `status.override`. Read `reviewStatus` for the saved verdict when available. An accepted-as-is run can be ready to apply with a failed verdict. A blocked start with no saved run and standalone `doctor --json` report readiness without an invocation result.

The command exits with the signal code even when stdout is blocked. Use the process exit code if a signal ends the stream before the result.

Live workflow events use `{ "type": "event", "data": <EngineEvent> }`. Other records use named top-level types such as `readiness_report`, `recovery_required`, `final_review_failed` (with the `blocking` finding count, and, after an accept as is, `accepted` with who accepted, the note and `redChecks`: the id, the command and the last output line of each red check that the accept recorded), `final_review_incomplete` (the review never finished), `warning`, and `error`. Public records are bounded and secret-redacted before writing. When a tool check runs past 10 seconds, the `Checking tools · <tool> <check> 10s` line goes to stderr, so stdout keeps only these records. The TUI is not started, the alternate screen buffer is never entered, and `--no-fullscreen`/`--no-mouse`/`--hover` are no-ops in this mode. Headless runs approve the plan card unattended. Pass `--allow-protected-writes` to confirm the exact protected writes listed on that card. The flag applies when `start`, `resume`, or `continue` approves the card. A BUILD retry uses the receipts already saved for the run. With `workflow.approve: none`, the run skips the card and issues no receipts. Both `--json` and `--plain` use the defaults for new and saved planning rounds when every question has a usable default. With `--json`, the `user_message` event lists the questions and chosen answers in `data.qa`, in the order sent to the planner. A saved round that needs your reply exits non-zero and prints `splitbrief continue <id>` so you can answer it in the run screen. In JSON mode this also emits `input_required`. During a build or review, the run uses the default when a consult question supplies one. In JSON mode, the consult reply's `user_message` event carries the question and answer in `data.qa`. A seat call has no default end: after 5 minutes of no output the stream emits `runner_call_stalled`, and `runner_call_stall_cleared` when output returns, while the call continues. A CI job has its own timeout; an unattended caller sets `idleKillMs` or `timeout` on the seat. SIGINT, SIGTERM and SIGHUP stop the run resumably. The command writes `Run <id> stopped. Continue with: splitbrief continue <id>` on stderr and exits `130`, `143` or `129`. A signal during a headless Apply lets Apply finish and record its exit first, because Apply has no stop. Continuation retry prompts never park, recovery pauses exit non-zero, failed sessions exit non-zero, and an unconfirmed protected write fails with `APPROVAL_REQUIRED`.

The `recovery_required` record carries `reason`, `status` (`awaiting-user` | `applying`; a `paused` status that an older run saved reads as `awaiting-user`), message, task/files when known, `availableActions`, and `recommendedAction`; `status` was added after the initial release and older consumers must treat it as optional. The record leaves out `files` when the list would pass the record's size limit. The command fails with exit code 1 for **every** pending recovery status — `applying` exits non-zero exactly like `awaiting-user` — and the error message names the recommended action and the command that continues the run.

### Plain output stream (`--plain`)

`--plain` renders the same headless run as a small set of line shapes and nothing else, so a shell script can read a run without a JSON parser:

```
phase: planning
phase: reviewing-plan
phase: implementing
task T001: done (2 of 2 checks passed)
base re-run V1: passes
task T002: done (no checks)
base re-run V2: fails
task T003: done (1 of 1 checks passed)
phase: final-review
reviewer check V1: passed (npm test)
reviewer check V2: pre-existing · all 2 failures also fail before this run's changes (npm run lint)
reviewer check V2 pre-existing: src/report.ts:4:3 Unexpected any · src/report.ts:9:1 Missing return type
review: passed
phase: complete
done: 3 tasks
```

- `phase: <name>` — written once each time the run enters a new phase.
- `task <id>: done|failed (<checks>)` — `<passed> of <total> checks passed` for the checks that task ran, `no checks` when it ran none, and `skipped` for a task a recovery skipped. A task that wrote outside its declared files reads `task <id>: failed (effect-invalid: <paths>)`.
- `reviewer checks: off` — End-of-run checks are off (`validation.end_checks: false`), so no reviewer check ran before the review. Plan and task checks still ran.
- `reviewer checks: none (the plan names no end-of-run checks)` — the plan names no end-of-run checks, so no reviewer check ran before the final review. Plan and task checks still ran.
- `reviewer check <id>: passed (<command>)` or `reviewer check <id>: failed (<command>)` — the result of one reviewer check (`V1`, `V2`, …, a command of the project gate the plan names) in the run workspace.
- `reviewer check <id>: refused (<detail>)` — the reviewer command policy refused the reviewer check, and `<detail>` names the rule, for example `runs a program by path` or `runs a setup command (pip install)`, or a package script, task file, build wrapper or interpreter script this run changed or the run base does not hold (`runs vendor/bin/phpunit, which the run base does not hold`).
- `reviewer check <id>: not run (<detail>)` — the reviewer check did not run. An earlier reviewer check with new failures stops the later ones: `not run (V1 failed)`.
- `base re-run <id>: passes` or `base re-run <id>: fails` — during the build, the project gate runs once at the run base with the same command text, one command at a time, and the line reports each command there. A base command that is refused or does not run reads `base re-run <id>: refused (<detail>)` or `base re-run <id>: not run (<detail>)`.
- `reviewer check <id>: <m> new, <n> pre-existing (<command>)` — the reviewer check is red, the same command is red at the run base too, and `<m>` failures do not occur there. New failures stop the later reviewer checks. When the base command has not finished, the review waits for it.
- `reviewer check <id>: <k> not verified at the run base · <reason> (<command>)` — the run base is red too, but `<k>` failures cannot be compared, and the line puts `<m> new, <n> pre-existing, ` before them when there are others: a timeout, or a red with no failing test name and no diagnostic line. Such a failure is never pre-existing. It stops the later reviewer checks, it reaches the reviewer as a pending input, and the reviewer decides.
- `reviewer check <id>: pre-existing · all <n> failures also fail before this run's changes (<command>)` — every failure also occurs at the run base, so the run goes on (`the failure also fails …` for one).
- `reviewer check <id> new: <test> · <test> · +<n> more` and `reviewer check <id> pre-existing: <test> · …` — under a red reviewer check line with counts, one line for each side names its failing tests: the first three, then the rest as `+<n> more`. A failure that is not verified at the run base gets no names line. A session from before this release prints these counts and names on its `base re-run` lines.
- `fix check <id>: 2 failures gone · 3 others left for their fix briefs or the next review (<command>)` or `fix check <id>: failed · 1 failure · 1 left to T025 (<command>)` reports the own failures of a fix check. A diagnostic key includes its path, position and message. Match exact keys first, then pair unmatched diagnostics by message identity, with only the position removed. Pair each key once. Test failures match by name. Every unmatched re-run key counts as another failure. A red passes when no own failure remains. An own failure that an unfinished fix brief of the same cycle also carries reads `left to <task>` and does not gate the brief. Failures the brief does not own go to their fix briefs or the next review. Keys come from the full process capture. An incomplete capture gives one placeholder key. The command must pass.

  A green re-run reads `N failures gone`. A check with no own failure reads `no failure from this brief`. The line also reports judged plan and task checks. Their fix check row has no running state or duration. The line uses singular forms for one failure. Each fix check runs once, with no base re-run.

  A check without carried keys keeps `passed (<command>)` or `failed (<command>)`. A refusal reads `refused (<detail>)`; a check that did not run reads `not run (<detail>)`.
- `fix check <id>: off` — End-of-run checks are off (`validation.end_checks: false`), so a fix task does not run the reviewer check of the finding it answers. Its plan and task checks still run.
- `plan check <id>: passed|failed [· <duration>] (<command>)` — a plan or task check SPLITBRIEF ran before the review, with its command and, when recorded, its duration.
- `plan check <id>: refused|not run [(<detail>)]` — a plan check the command policy refused or that did not run, with the reason the call gave when it gave one.
- `<task> check <id>: refused|not run [(<detail>)]` — a check that a brief runs itself during the build and that did not run, named by its brief, for example `T007 check K034: not run (no test command for an unrecognised stack; set validation.test_command)`. A red brief check gets a line of its own when the same command also runs at the run base: `T007 check K034: 1 new, 2 pre-existing (npm test)`, or `pre-existing` with the reason. A passed brief check has no line of its own; the `task` line counts it. When the check id starts with the brief id, the line names the brief once: `check T007-K1: not run (<detail>)`.
- `verify <id>: passed|failed|pre-existing|<m> new, <n> pre-existing [· <duration>] (<command>)` — a check the review read or ran to verify one of its claims, or a check the planner ran again on a review without progress, with its command and, when recorded, its duration. A red reads `pre-existing` with the reason when every failure also occurs at the run base, and `<m> new, <n> pre-existing` when only some do. A refusal or a check that did not run reads `verify <id>: refused|not run [(<detail>)]`. A render check reads as a `Render <scenario>` line.
- `Render <scenario>: rendered|failed [· <duration>]` — a render check, named by its scenario, with the duration when recorded. Its command text is not part of the line.
- `Render <scenario>: refused|not run [(<detail>)]` — a render check the command policy refused or that did not run, with the reason the call gave when it gave one.
- `stalled: <role> (<tool>) · no output for 5:00` — one line when the watchdog warns that a seat call sent no output for 5 minutes (`idleWarnMs`). The call continues.
- `waiting: <tool> · resets <clock>` — one line when a seat starts waiting for its usage limit to reset. The clock is the local time of that reset. The date is included when that reset is not today. The stream writes this line once, when the wait starts. A wait whose reset has already passed writes no line.
- `retrying: <seat> · Network or server failure · retry <n> of 10 in <wait>` — one line each time a seat call hits a network or server failure and waits to try the same call again. The run goes on.
- `review: passed|failed [(<n> blocking)]|no verdict|stopped` — one line for each final review round. A review that fails starts a fix cycle and then reviews again, so a run can write `review: failed` and later `review: passed`. The last of these verdict lines before `done:` is the outcome, and the exit code states it too. A `review: Set aside` line is not a verdict line. `passed` covers a `pass` and a `pass-with-notes`, a pass that reported notes. `failed` means the reviewer reported blocking findings in that round and carries their count when the completion records the counts. `no verdict` means the review ended without one: its call failed, or its reply could not be read after one re-ask. `stopped` means the review stopped before a verdict. A last `failed` exits `1` even though every task reached `done`. An Accept as is override keeps the failed verdict and this exit code. `splitbrief continue <id> --action accept-as-is` on the halted run is a later command with its own exit code: `0` when it records the accept.
- `task review <id>: <words>` or `task review: <words>` — one line for each task review, with the same words as the final review. `<id>` is the task the review followed, and it is absent when the completion names no task.
- `review: Set aside <id>: <reason>` — one line after the review line for each failed check the reviewer set aside, with the reason it gave. A set-aside check no longer blocks the review. A task review writes the line with its own prefix: `task review <id>: Set aside <id>: <reason>`.
- `review: none (REVIEW is None)` — the run had no review, because REVIEW is None. The line comes before `done:`, and the run exits `0`.
- `done: <n> tasks` — the closing line, written on completion whatever the review said. `<n>` is the run's completed tasks, read from its state when it completes (`completedTasks` on `workflow_complete`): a task a review-fix cycle completes again counts once, a `continue` counts the tasks an earlier process completed, and a task that did not complete does not count, so `<n>` can be less than the length of the task list.

Everything else the run emits is dropped — including `recovery_required`, which is a `--json` record. A halt no one is there to answer ends the plain stream. On a task halt, the failing task's `failed` line is the last line written, there is no `review:` or `done:` line, and the command exits 1. A halt after a failed final review follows its `review: failed` line and the closing `done:` line, and the command exits 1. The halt itself is not silent — stderr carries the block below in both headless renderings.

Warnings and notes go to stderr, one line each. When a tool check runs past 10 seconds, every command that checks tools without a screen writes `Checking tools · <tool> <check> 10s` once on stderr, for example `Checking tools · OpenCode CLI sign-in 10s`. This covers `start`, `continue`, `resume`, `spec`, `review`, `doctor` and `init --yes`, in both headless renderings. A command with a screen shows the check on the screen. A planner that takes no images writes `<n> images dropped: the planner takes no images.` for the images it did not get. When a run fails, stderr carries its cause just before `Error: Workflow failed — see the error output above.`

`--plain` cannot be combined with `--json`.

### Pending recovery in a headless run

Every headless run that stops on a recovery issue — `--json` and `--plain` alike — writes the halt, the recommended action and the command that carries the run on to stderr, and exits `1`:

```
Error: Seat down (runner-usage-limit): OpenAI Codex CLI hit its usage limit. Wait for the limit to reset or change the BUILD tool, then continue. (resets 17:00)
Recommended: switch-seat
Continue with: splitbrief continue 2026-09-13-add-auth --action switch-seat:claude-code [--plain|--json]
```

A quota halt ends the first line with the clock its limit resets on, spelled when the line is printed; with `--json`, the halt's `error` event record carries it as `resetAt`. The `Continue with:` line is the command to paste. When the recommended action is one `continue` cannot take on its own, the line opens the recovery panel and names the row to choose there, in the panel's own words: `Continue with: splitbrief continue 2026-09-13-add-auth, then choose Continue in the recovery panel`. That line carries no `[--plain|--json]`: the panel needs the TUI. A halt that offers **Accept as is** prints one more line with that command, which needs no panel: `Accept as is: splitbrief continue 2026-09-13-add-auth --action accept-as-is [--plain|--json]`. When the change is too large for the REVIEW seat, the line starts with `Skip review with a note:`. With `--json`, `availableActions` lists `accept-as-is` for such a halt. Some review halts fail again on the same review seat: the seat cannot see the renders, or its context is too small. Their line adds the flag that changes the seat: `Continue with: splitbrief continue 2026-09-13-add-auth --reviewer <tool> --action retry [--plain|--json]`. Put the new review tool in place of `<tool>`. With `--json` the same facts also arrive on stdout as a `recovery_required` record carrying `reason`, `status`, `message`, `taskId`, `files`, `availableActions`, `recommendedAction` and `resumeCommand`. The record leaves out `files` when the list would pass the record's size limit.

### Planning session

There are no workflow modes. Every run plans in one session: one typed planner call, plus one per question round (at most two rounds), plus at most one repair when the plan fails its checks. The plan card then waits for approval unless `workflow.approve: none`. `--mode` was removed; see [MIGRATION.md](./MIGRATION.md#removed-commands-and-flags). Detailed semantics in [WORKFLOW.md](./WORKFLOW.md#3-the-planning-session).

### Runner kinds

| `kind` | What it is | Examples |
|---|---|---|
| `cli` | Known tool subprocess | `claude-code`, `codex`, `opencode`, `kilo-code`, `cursor`, `command-code`, `antigravity` (binary `agy`) |
| `api` | OpenAI-compatible HTTP endpoint | A custom endpoint in `.splitbrief/config.yaml` |
| `shell` | Arbitrary command (stdin → stdout), no shell/network sandbox | Custom scripts in `.splitbrief/config.yaml` |
| `agent` | Subprocess that writes files directly, no stdout extraction or shell/network sandbox | Custom file-writing tools in `.splitbrief/config.yaml` |

Schemas and YAML shape live in [ARCHITECTURE.md](./ARCHITECTURE.md) and [CONFIGURATION.md](./CONFIGURATION.md). Built-in CLI tools may run their own auto/permission modes according to their upstream behavior; SPLITBRIEF surfaces warnings but does not sandbox shell or network access.

### Getting help

```bash
splitbrief --help                     # top-level help
splitbrief <command> --help           # command help (Commander-generated)
splitbrief help <command>             # the same command help
splitbrief --version                  # the installed version
```

The [Global options](#global-options) table lists `-V, --version`, `-h, --help` and `help [command]`.

Commander emits a usage banner, the description string, and the option table verbatim — this reference document expands the same surface with examples, exit codes, files, and behavior notes.
