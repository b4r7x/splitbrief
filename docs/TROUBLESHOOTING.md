# Troubleshooting

Run `splitbrief doctor` to check the project, config and crew. Read each blocker and its suggested fix.

## Diagnostic modes

Read `.splitbrief/sessions/<id>/session.jsonl` to see where a saved run stopped. Use `splitbrief status` to find the default run or `/sessions` to find a different one. Use `splitbrief doctor --json` for a machine-readable readiness report.

Use `jq` to find errors and failures in a saved run. Replace `SESSION_ID` with its ID.

```bash
jq 'select(.type == "error" or .type == "run_failed"
  or .type == "implementer_generate_failed" or .type == "runner_call_error"
  or (.type == "task_completed" and .data.method == "failed"))' \
  .splitbrief/sessions/SESSION_ID/session.jsonl
```

### Debug environment variables

Set `SPLITBRIEF_DEBUG=1` to write `.splitbrief/logs/debug.log`. Use [CLI reference](./CLI-REFERENCE.md#headless-event-stream---json) for help with headless output.

## Run readiness and doctor diagnostics

Run `splitbrief doctor`. Read the fix under each blocker before starting again. The command exits `1` on a blocker and `0` on a ready report or warnings only.

If a compatible CLI's sign-in cannot be confirmed, run in a terminal to review the warning. Use `--allow-unverified-auth` for a headless run you choose to proceed with. See [doctor](./CLI-REFERENCE.md#splitbrief-doctor).

### `splitbrief doctor --json`

`splitbrief doctor --json` writes one JSON object to stdout (not NDJSON):

```json
{ "type": "readiness_report", "report": { "status": "ready|blocked|warning", "nextAction": { ... }, "checks": [ ... ] } }
```

Each `report.checks[]` entry includes `id`, `severity`, `summary`, `stateId` (or `null`), and `remediation` (or `null`). Section titles from human output are omitted — parsers should use `stateId` and `remediation`, not decorative banners. `start --json` emits the same `readiness_report` shape as its first stdout line. `resume` re-probes CLI readiness for start gates but emits no `readiness_report`.

```bash
splitbrief doctor --json
```

Exit `0` when ready or ready-with-warnings; exit `1` when blocked (the JSON report is still written first). Full field reference: [CLI-REFERENCE.md](./CLI-REFERENCE.md#json-output-doctor---json).

### Readiness `stateId` index

Prefer these stable identifiers in automation and log correlation. Remediation strings match the runtime output.

| Symptom (what you see) | `stateId` | Copyable remediation |
|---|---|---|
| Configured CLI is not installed or not on `PATH` (`spawn-not-found`, executable was not found). | `missing-binary` | Install the configured CLI, then run `splitbrief doctor` again. |
| Executable identity does not match the trusted fingerprint (untrusted project-bin or stale fingerprint). | `untrusted-path` | Install the configured CLI outside the project. Put its absolute directory first on PATH, then run `splitbrief doctor` again. |
| Installed CLI version is outside the tested or qualified range. | `incompatible-version` | Install the tested CLI version, then run `splitbrief doctor` again. |
| The CLI version check timed out. | `version-timeout` | Run the configured CLI with `--version` in a terminal and wait for it to finish, then run `splitbrief doctor` again. |
| Required credentials are missing or invalid. | `unauthenticated` | Sign in to the configured CLI, then run `splitbrief doctor` again. |
| Auth probe could not determine login state. | `auth-unknown` | If a call to the CLI fails to authenticate, sign in again. Stored credentials do not prove a session; only a real call does. |
| The CLI sign-in check timed out. | `auth-timeout` | Run SPLITBRIEF in a terminal to review the sign-in warning, or pass --allow-unverified-auth to start without confirming sign-in. |
| The CLI sign-in check could not connect. | `auth-offline` | Check the network connection, then run `splitbrief doctor` again. |
| SPLITBRIEF could not read the CLI sign-in check result. | `auth-malformed` | Run `splitbrief doctor` again. If the result is still unreadable, update the CLI. |
| An access policy denied the CLI sign-in check. | `auth-policy-denied` | Check the account and access policy, then run `splitbrief doctor` again. |
| Provider `apiBase` violates the declared endpoint policy (wrong scheme, origin, or redirect target). | `endpoint-invalid` | Fix the provider endpoint to match its declared policy, then run `splitbrief doctor` again. |
| Environment credential prefix or family does not match the declared provider. | `credential-family-mismatch` | Use a credential that matches the declared provider family, then run `splitbrief doctor` again. |
| CLI or API output protocol error, including a missing terminal result line. | `protocol-failure` | Check the CLI or provider version and output protocol, then run `splitbrief doctor` again. |
| Provider returned quota or rate-limit pressure (for example HTTP 429). | `quota-rate-limit` | Wait for quota or rate limits to reset, reduce request volume, or switch providers, then run `splitbrief doctor` again. |
| Runner configuration contains mutually exclusive CLI arguments. | `conflicting-args` | Remove conflicting runner arguments from the config, then run `splitbrief doctor` again. |

On Linux, Antigravity session authentication reports `auth-policy-denied`. Choose another tool in Settings > Crew, or use macOS. Other policy refusals use the account and access policy remedy above.

If a seat reaches a usage limit during a run, read **Seat down**. A configured fallback may take over automatically. If the tool reports a reset time and the run waits for it, leave the run open. See [Seat fallback](./FEATURES.md#seat-fallback).

### Runner `state` outcomes (workflow commands)

During `start`, `spec`, `resume`, and other planner/implementer invocations, distinguishable subprocess outcomes use `state` (not readiness `stateId`). Remediation strings match the runtime output.

| Symptom (what you see) | `state` | Copyable remediation |
|---|---|---|
| An API seat's answer reached the provider's output token limit before it was complete. | `output-budget-breach` | The provider ended the answer at its output token limit. Ask for a shorter answer or choose a model with a larger output limit, then retry. |
| Implementer completed without staging the expected working-tree change. | `no-staged-change` | Make the requested change in the staged project, then retry. |
| Implementer tool call reached outside the isolation directory. | `implementer-left-isolation` | The implementer reached outside its isolation directory and was stopped. Check your checkout, then retry, switch the seat or skip the brief. |
| Git state changed during an implementer call. See [Implementer isolation](./CONFIGURATION.md#implementer-isolation). | `checkout-changed` | Your checkout's git state changed while the implementer ran, and SPLITBRIEF reverted nothing. Check the named changes, then retry, switch the seat or skip the brief. |

Other runner outcomes (`spawn-not-found`, `protocol-failure`, `incompatible-version`, `unauthenticated`, and others) overlap readiness families above or are documented in [PLANNERS-AND-IMPLEMENTERS.md](https://github.com/b4r7x/splitbrief/blob/main/docs/PLANNERS-AND-IMPLEMENTERS.md).

### Canonical support documentation

| Topic | Canonical doc |
|---|---|
| Admitted CLI tools, tested versions, readiness probes | [PLANNERS-AND-IMPLEMENTERS.md](https://github.com/b4r7x/splitbrief/blob/main/docs/PLANNERS-AND-IMPLEMENTERS.md) |
| Endpoint policy, runner args, conflicting-flag validation | [CONFIGURATION.md](./CONFIGURATION.md) |
| Credential resolution and provider families | [API-KEYS.md](./API-KEYS.md) |
| `doctor --json` fields, exit codes, CLI flag reference | [CLI-REFERENCE.md](./CLI-REFERENCE.md#splitbrief-doctor) |

---

## Setup and install

### Symptom: `splitbrief requires Node.js 22 or newer`, `SyntaxError: Unexpected token`, or `engine "node" is incompatible`

Run `node --version`. Use Node 22 or newer. Reinstall SPLITBRIEF with `npm install -g splitbrief` after changing Node.js versions.

### Symptom: Run Readiness is blocked

Run `splitbrief doctor` and follow the fix for each blocker. Use a Git repository with at least one commit. If a tool is missing or signed out, install it and sign in, then run `splitbrief doctor` again.

If readiness asks you to choose an isolation mode, choose one in the app or set `workflow.isolation` in the config. See [Implementer isolation](./CONFIGURATION.md#implementer-isolation).

### Symptom: `EACCES` on a file under `.splitbrief/`

Check ownership and permissions with `ls -ld .splitbrief`. Run SPLITBRIEF as the user who owns the checkout. If another user created the directory, have that user or an administrator restore your access.

### Symptom: the run halted with "Tool recipe rejected by Claude Code CLI" and `sandbox required but unavailable`

On Linux or WSL, install `bubblewrap` and `socat`, then check readiness. For Debian and Ubuntu, use `sudo apt-get install bubblewrap socat`. If Claude Code still refuses the call, read its reason or use `/crew build` to pick another tool.

## Seats and models

### Symptom: a CLI needs sign-in

Open the tool directly and sign in using its own instructions. Return to the seat picker and press `Ctrl+R` to check it again. If OpenCode or Kilo Code names a provider, sign in to that provider in the tool or choose a route with an existing credential.

### Symptom: the selected model is missing from the picker

Use `/refresh` to check installed tools and model lists again. If the tool accepts an exact model ID that the list does not show, enter it with **Add custom model**. If a provider route requires sign-in, sign in before selecting it.

A successful CLI model listing updates `.splitbrief/cli-catalogs.json`. If you upgraded OpenCode while SPLITBRIEF was open, use `/refresh` to read the list for the new version.

### Symptom: context overflow

Choose a model with a larger input window or ask the planner to split the change. If you set a prompt budget, check its value in Settings or the seat's `contextLength` in config. Changing that value does not change the provider's limit.

### Symptom: two consecutive timeouts halted my run

A seat has no default limit on any kind, so this halt follows an opt-in limit on the seat. The run reports `runner-timeout-repeated` after two consecutive BUILD timeouts or idle cuts on the same brief. Inspect `timeout` and `idleKillMs`, or change BUILD to a tool that can finish the brief.

## Planning, checks and review

### Symptom: `Cannot send` or `Cannot start` names a file

Check that the path points to a readable file up to 10 MiB and uses a supported type. In the CLI, put the feature text first and `@file` arguments after it. In the composer, quote a path with spaces, for example `@"design notes.md"`. A refused plain send keeps the draft. A refused `/steer` stays in the composer so you can correct it. See [File attachments](./FEATURES.md#file-context-injection).

### Symptom: the plan still fails its checks after one repair

Read the listed plan failures. Give the planner a correction or end the run and start with a narrower request. A plan that fails again stops before the plan card.

### Symptom: a plan or reviewer check is refused

Read the refused command and reason. Ask for an allowed command that checks the same result. Use the project's existing scripts. Reviewer checks cannot run a script or wrapper the run changed or that the run base lacks. See [Reviewer checks](./CONFIGURATION.md#reviewer-checks) for the command policy.

### Symptom: a planner `test` check is `not-runnable` with `no test command for an unrecognised stack; set validation.test_command`

Set `validation.test_command` to the command you use to run tests in this project. If you want automatic test selection, give the project a test script or target the planner can find. See [test command resolution](./CONFIGURATION.md#how-a-test-check-resolves-its-command).

### Symptom: The base re-run is red although the same commit passes in your checkout

Check whether the command relies on ignored files, installed dependencies or environment variables. The project gate runs on a disposable copy of the run base and finishes before the first brief starts. Its output can differ for those inputs. A failing brief check can use that base result when it runs the same command as a gate check. Read the error in the Checks log. See [Pre-existing failures](./CONFIGURATION.md#pre-existing-failures) and [What a check can reach](./CONFIGURATION.md#what-a-check-can-reach).

### Symptom: the reviewer said `fail` — what now

Read `.splitbrief/sessions/<id>/review.md` and the blocking findings. Ask for **Review again** with a correction or choose an action offered by the recovery panel. A headless run can print `review: failed` even when every brief finished. See [Recovery stops](./FEATURES.md#recovery-stops) and [Accept as is](./FEATURES.md#accept-as-is).

### Symptom: Final review needs a REVIEW seat that reads images

Use `/crew review` to choose a seat that can read images. Choose **Try again** to repeat the review. If the current seat can read images, ask it to inspect the render named in the review. See [Render checks and the review seat](./CONFIGURATION.md#render-checks-and-the-review-seat).

### Symptom: Review input too large

Choose a review tool with a larger context or reduce the change. The halt can offer **Change REVIEW tool** or **Skip review**. Read the open findings before applying a result whose final review you skipped.

## Continuing, applying and undoing

### Symptom: a message waits while BUILD works on a brief

Enter queues your message for the seat. Use `/queue` to inspect the queue or `/steer <text>` to stop the current call and send your correction. See [slash commands](./SLASH-COMMANDS-REFERENCE.md#steer-text).

### Symptom: the saved run opens for inspection only

A run still driven by another terminal opens for inspection. Continue it after the driver exits. An applied, discarded or ended run stays closed. Use `splitbrief status` or open `/sessions` to find the run you want.

### Symptom: `splitbrief resume` refuses unreadable or unsupported saved state

Use `splitbrief status` to find the session. Check that its `state.json` exists and contains valid JSON. States from versions 3 and 4 migrate on load. If a newer SPLITBRIEF version wrote the state, upgrade SPLITBRIEF. If the state is unusable, start a new run with the saved plan or review.

### Symptom: the checkout changed during a call

Inspect the files and Git change listed on the halt. Resolve overlapping work before you retry or switch seats. SPLITBRIEF stops when it detects a Git operation that changes the project during the call.

### Symptom: Apply found conflicting files

Read the paths on the recovery panel. Resolve the overlapping changes in your checkout, then choose **Re-run Apply**. See [Apply, discard and undo](./FEATURES.md#apply-discard-and-undo).

### Symptom: Apply stopped part way

Choose **Re-run Apply** to finish, or **Restore backup** to undo the partial write. Resolve the partial Apply before closing or discarding the run. See [Partial Apply recovery](./FEATURES.md#partial-apply-recovery).

### Symptom: I discarded or ended a run and need its work

Look for `run.patch` in `.splitbrief/sessions/<id>/`. Inspect the patch before applying it yourself.

### Symptom: `APPROVAL_REQUIRED` in a headless run

Copy the whole command after `Continue with:` and run it in a terminal. The command includes the project path. Keep any quotes around it. The next line explains how to retry or end the run in the terminal. The recovery panel lists every choice, including **Skip brief**. Choose **Try again** to approve or deny the protected write, or choose **End run**. For an unattended run, use `--allow-protected-writes` when approving a plan that names the exact writes. A protected write outside that list still needs confirmation. See [protected writes](./FEATURES.md#protected-path-confirmation).

## Config

### Symptom: `Configuration errors in .splitbrief/config.yaml:`

Correct the named field and run `splitbrief doctor` again. Use `version: 3`. Check [Configuration](./CONFIGURATION.md) for current keys and [Migration guides](./MIGRATION.md) for removed values.

### Symptom: a config change does not take effect

Check the selected project and the copied path in the error or status report. Command-line flags override the settings they name for that invocation. During a run, a saved crew change takes effect at the next boundary shown by the app.

### Symptom: config load fails with an endpoint or credential error

Check the URL and its origin. Use an inline key for a custom API endpoint. Keep the config private and never commit the key. See [API keys](./API-KEYS.md) and [Custom API endpoints](./CONFIGURATION.md#generic-remote-openai-compatible-endpoint).

### Symptom: the config is writable by others

Run `chmod 600 .splitbrief/config.yaml`. Run `splitbrief doctor` to confirm the notice clears.

## Hooks

### Symptom: a hook fails or cannot run

Read the hook command and error. Check the script is executable and its dependencies are on `PATH`. See [Workflow hooks](./HOOKS-CONFIG.md) for the working directory, environment and failure policy.

### Symptom: `Hook config is not trusted and no TTY available`

Review the project's hooks. To authorize them for a headless run, use `--allow-hooks`. See [Workflow hooks](./HOOKS-CONFIG.md).

## Get more help

Include the command, the readiness report or error and the relevant lines from `session.jsonl`. Remove credentials, private paths and project content before you share them. [Open an issue](https://github.com/b4r7x/splitbrief/issues).
