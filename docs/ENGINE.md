# SPLITBRIEF — Engine internals

How the orchestrator runs, how events flow, and how the engine talks to the UI without knowing the UI exists.

---

## The orchestrator

Each workflow start or continuation checks execution authority before it drives a session. Discovery can share compatible observations that are still in flight. Different sessions can run in the same project. A read-only viewer can open an owned session without preparing its runners.

Entry point: `runWorkflow()`. It builds a `WorkflowContext`, runs the planner, runs the implementer on each task, reviews the result, and writes a summary. The top-level sequence:

1. `initializeWorkflow()` (`run/init/initialize.ts`) — creates the EventBus, subscribes all sinks, prepares the seats and loads or initializes the run state. New runs record their workspace before planning.
2. `runPlanningPhases()` (`run/phases.ts`) — decides what this entry runs. A run whose resume step is a brief or a review is past planning and returns ready-for-tasks; a run parked at the plan card re-opens it (`resumeParkedApproval`); everything else runs the one planning session (`planning/session.ts`): typed questions or a typed plan, `checkPlan` with one repair, `plan.json` compiled into tasks, then the plan card.
3. `runTasksAndReview()` — runs the task loop (implementer writes code, validation runs), then calls the review seat for a final review. `runTaskLoop()` returns one of four statuses — `complete`, `stopped` (a recovery or a reconciled halt), `cancelled`, or `paused` (the operator asked for a pause after the current brief) — and only `complete` runs the review. A `paused` loop does not end the run: `runTasksAndReview` parks it in place, recording the brief it stopped before and awaiting a continuation exactly as a mid-call park does, then re-enters the loop when the operator continues. A host with no prompt surface records the park and returns, so the run resumes at that brief later. Each final review pass and each fix cycle first calls `takeSeatChangeAtBoundary` (`run/boundary-park.ts`), and so does each task review pass (`runScheduledReview`, `review/loop/scheduled.ts`): when a seat saved during the run waits and no pause waits, the run parks there with `cause: 'seat-change'`, is re-prepared on the saved config, and the pass or the fix brief starts on the new seat.
4. `saveFinalSession()` (`session-lifecycle/finalize.ts`) — saves `summary.json` at the end of every run pass. It does not take a status from its caller: it derives the run's status with `deriveRunStatus` from the tracked state, writes that into `summary.json` alongside the run's phase and summary, and clears the default receipt in `.splitbrief/active` when it still points to a run that closes. A stopped run remains eligible for continuation. A resumed pass drops the stop the last pass wrote as it starts (`reopenSessionRecord`), so `summary.json` never reports a stop the running run has left behind.

If any step throws, the catch block records the error on the state as `lastFailure: { step, message, at }`, saves state to disk, kills the run's subprocesses, publishes an error event, and returns a partial summary. The run is not marked failed — there is no such status. `deriveRunStatus` reads `lastFailure` and reports the run as `open`, stopped for reason `failed`, and continuing it retries the step it died on. Re-entering the run clears `lastFailure` (`RESUME_STEP`, dispatched by `runPlanningPhases`), so a later stop that records nothing reads `interrupted`, never the old error.

```mermaid
flowchart TD
  A[runWorkflow] --> B[initializeWorkflow]
  B --> C[runPlanningPhases]
  C --> E[runTasksAndReview]
  E --> F[saveFinalSession]
  B -->|planner unavailable| G[early return with summary]
  E -->|signal aborted| F
  A -->|catch| H[killProcessScope + recordLastFailure via commitWorkflowState + partial summary]
```

### Orchestrator subdirectories

The orchestrator is split by concern:

- **`planning/`** — The planning session. `run.ts` is the entry (`runPlanningPhase`): it takes a saved rewind, runs the session, then the plan card. `session.ts` runs the session (`runPlanningSession`): it builds the standing words and the turn state, then settles the outcome or the failure; `turn-state.ts` holds the steps on the turn state (`askTurn`: the queue drain, the continuation loop and the planner call with its heartbeat; `answerRound`: the reply to a question round); `turn-text.ts` builds the text of each turn (`planTurnText`); `compile.ts` checks and compiles the plan (`checkFullPlan`, `compilePlan`); `approval.ts` owns the plan card (`runPlanApproval`); `plan-session.ts` is the pure question/plan/repair loop; `plan-context-fit.ts` estimates each task's context fit.
- **`task/`** — The task loop. `loop.ts` iterates tasks, `step.ts` runs a single task (call implementer, validate, retry), `commit.ts` advances validated tasks without Git writes, `start.ts` runs pre-task setup.
- **`run/`** — The run's own entry and exit. `workflow.ts` is `runWorkflow`, `init/initialize.ts` builds the context (`initializeWorkflow`), `phases.ts` decides what a re-entry runs, and `continue.ts` is `continueRun` — the one path that picks a run up: it settles a park this process holds, re-enters a run at rest on its saved state with the operator's steer, or refuses a run that is missing, unreadable or closed, with the reason.
- **`escalation/`** — The retry ladder when the implementer fails. `handle.ts` is the entry (`handleRetryAndEscalation`): it delivers a correction held from the checks (`held-correction.ts`), moves the brief to escalating, runs the `pre_escalation` hook and hands the ladder state to the consult loop in `ladder.ts` (`runLadder`); `attempt.ts` runs one attempt and the halt it earns (`runConsultAttempt`). The seat-trouble rules are `seat/wait.ts` for the usage-limit wait or the halt that moves a seat to its fallback, and `isTransientSeatFailure` for backoff retries. A question that nobody answers, or a `cannot` answer, opens recovery; the planner does not take over writing the code.
- **`consult/`** — The read-only typed consult (`request.ts`). The planner answers every consult on its own session, the consult of a fix task included. `apply.ts` applies the five answers to the task or the run: guidance, rewrite-task, split-task, verify and ask-user.
- **`recovery/`** — User-facing recovery flow for anything a turn cannot decide alone: a consult question that nobody answers, a `cannot` answer, a failed consult call, and the planner-seat halts in `builders/planner.ts`. Presents the user with one of two halts, *Needs you* or *Seat down*, and the choices that halt allows: continue, retry the same worker, switch the seat, revise, accept as is, restore the backup, skip, or end the run. `bus.ts` builds the bus a recovery answered between two turns publishes on, so a host that holds no live orchestrator still records the prompt and the decision.
- **`approval/`** — The write gate for declared file writes. Classifies changed paths by risk (in-scope, out-of-scope, control-plane, package change, CI or secret file) and asks only for a write to a protected path; `confirm.ts` also turns an approved plan's `protectedOperations` into confirmations (`planConfirmations`).
- **`drift/`** — Brief drift detection. Checks the run's changed files against the briefs and the evidence ledger and reports findings (`analyze.ts`); the report passes when it has no `error` finding. There is no score and no cross-task chain.
- **`evidence/`** — Collects evidence of task completion for the final review. The `review-packet/` subfolder assembles all evidence into a structured packet for the review seat. The review seat answers a typed `ReviewAnswer`. Its verdict lives in `review.json` and its rendering in `review.md`. Its fix work lives in `state.triage`. `parseFinalReview()` stays only as the reader for sessions saved before the typed review. The verdict, criteria counts and finding counts land in the packet's final-review section and are rolled up into `summary.json` (`reviewPacket.finalReviewVerdict`, `reviewPacket.finalReviewFindingCounts`).
- **`apply/`** — Writes a ready run into the checkout once. `run.ts` is the entry (`runApply`): it asks for the one confirmation of a run accepted as is, then runs the steps of one Apply in order; `flow.ts` holds the steps on the Apply state (`answerApplyRecovery`: the answer to an Apply halt; `mergeCandidate`: merge the checkout with the run result; `settleChangedSide`: retry recognized concurrent checkout changes or report a conflicting change; `settleConflicts`: the conflict markers for the review, or the conflict halt; `recheckChangedMerge`: the recheck of a merge that changed the reviewed files; `writeMerged`: the write and its halts); `merge.ts` is the three-way merge of the workspace base, the checkout and the run workspace, and builds the merged entries that the review reads (`buildMergedEntries`); `backup.ts` makes the backup before the first write, `write.ts` the one hash-guarded write, `restore.ts` the backup restore, and `patch.ts` the `run.patch` that Discard and End run keep. A checkout edit during a run is not a halt: Apply merges it. See [WORKFLOW.md §Apply](./WORKFLOW.md#apply).

---

## WorkflowContext

Every orchestrator function receives a `WorkflowContext`. It carries everything the workflow needs:

```
projectDir, sessionId      — where we are, which session
workspaceDir               — the run workspace the writers and checks use
config                     — full resolved Config
callbacks                  — OrchestratorCallbacks (see "Events vs callbacks")
bus                        — the EventBus
planner, reviewer, implementer — the active runner instances (reviewer is the planner when no reviewer block is configured)
createImplementer          — builds another implementer for a profile switch
implementerProfile, routingDecision
                           — the selected implementer profile and the router's decision
steering                   — the SteeringPort for mid-call delivery
context                    — ProjectContext (name, dir, current skill delivery for each seat and its file roots)
signal                     — optional AbortSignal for cancellation
metadata                   — SpecMetadata for written artifacts
sinks                      — WorkflowSinks (abort handler, queue handler)
validator                  — validation pipeline
isolation                  — run-scoped isolation handle (worktree default, staged-copy fallback)
resumeHolder               — prior messages for stateless resume
modelCache                 — model identity and context lookup
drainPendingAttachments    — pulls attachments from store
streamingSink              — a short live preview of an extracted-code implementer's output
plannerContext             — the `@file` context the request carries to the planner
detectedContextLength      — boot-probed implementer context window
continuation               — the partial and steer the step the run stopped at takes
allowRepoRunners           — whether repository-defined runners may run
```

This is the "god object" of the orchestrator. It's created once in `initializeWorkflow()` and threaded through every function call. Functions that need a subset of it use `Pick<WorkflowContext, ...>` or narrower types like `PlannerCallbacksContext`, which carries the routing inputs (`modelCache`, `detectedContextLength`) so the readiness gate and the task-loop router resolve context from the same sources.

---

## EventBus

Created by `createEventBus()`. The bus decouples event producers (planner adapters, implementer base, orchestrator phases) from consumers (UI, audit log, hooks).

```ts
function createEventBus(): EventBus {
  // Two methods: publish(event) and subscribe(sink)
}
```

**Synchronous fan-out.** `publish()` calls every registered sink inline, in registration order. No async, no microtask scheduling. This guarantees that when `publish()` returns, all sinks have processed the event.

**Crash isolation.** Each sink call is wrapped in try/catch. If one sink throws (disk full, render error, hostile hook), the other sinks still run. The error is swallowed intentionally — sinks that care about their own failures can publish a warning event before throwing.

**External ownership.** The bus is usually created inside `initializeWorkflow()`, but can be passed in as `opts.eventBus` by a caller that owns the bus itself.

### Design decisions — Why EventBus

The bus replaces an earlier design that split events across two independent shapes — `TuiEvent` (consumed by the UI through `callbacks.onEvent`) and `OrchestratorEvent` (persisted to `session.jsonl` via `appendEvent`) — plus ad-hoc side-effects (`abortStore.markPending`, `feedbackStore.setError`, queue handler install). Three forces drove the collapse:

- **Layer violation.** `TuiEvent` lived in the workflow feature and was imported by seven engine files, breaking the "engine never imports from features/" rule and making headless runs impossible without dragging the UI type tree along.
- **Two sources of truth.** Adding an event meant touching `TuiEvent`, `OrchestratorEventPayloadMap`, and an emit helper that called both. Drift was silent — a typo meant the JSONL log and the UI disagreed on what happened.
- **Closed for extension.** `--json` stdout, session replay, and future subscribers all needed the same stream. With direct `callbacks.onEvent` + `appendEvent` call sites, there was nowhere to attach them.

The bus is synchronous by design so fan-out order matches the pre-bus `addEvent` → `appendEvent` back-to-back sequence that the workflow store and the session log writer rely on. Event `type` values use snake_case to match the on-disk JSONL convention (what users grep against); the old kebab-case `TuiEvent` names were dropped.

**Rejected alternatives:**

- **Keep two shapes plus a third union for non-UI consumers.** Triples the sources of truth and leaves the `engine → features` layer violation intact.
- **Fold `TuiEvent` into `OrchestratorEvent`, keep direct `appendEvent` + `callbacks.onEvent` calls.** Fixes type drift but every new consumer (headless, replay) becomes another direct call site scattered through the orchestrator — same architectural rigidity.
- **Node's `EventEmitter`.** Untyped payloads (`emit('x', anything)`) and async-by-default reverse the type-safety and ordering guarantees we rely on.
- **Pre-built lib (mitt, nanoevents, rxjs Subject).** A two-method interface with one ordering rule is ~30 LOC; a dependency costs more than it saves, same reasoning as the in-house `createStore` vs Zustand.

### EngineEvent

`EngineEventSchema` (the `EngineEvent` alias is `z.infer`d from it). It is dispatched by the mandatory `type` field (snake_case) and carries `ts` (epoch millis). Workflow events also carry `phase` when they occur inside a workflow phase. The `apply_started`, `apply_finished` and `run_rejected` events are phase-less. Event type names use snake_case to match the on-disk JSONL convention — no translation layer between memory and persistence.

Events cover the full workflow lifecycle. A few examples:

- `workflow_started` / `workflow_complete` — session boundaries
- `plan_compiled` records each plan's goal, brief and criterion counts, and file paths. Replay reads these values from the event so an earlier plan keeps its own goal and counts after an edit.
- `task_started` / `task_completed` / `task_skipped` — task lifecycle with timing, method, retries
- `review_started` / `review_completed` — review lifecycle with scope, seat, verdict, findings, and timing
- `planner_text` — streaming planner output chunks. Planner document chunks set
  `content: 'markdown'`; plain logs omit it or use `content: 'plain'`. The text of a
  sub-agent carries `subagentId`, the tool's id for that sub-agent; the main text and
  older logs have none.
- `runner_call_*` — normalized planner/implementer/backend call lifecycle, text deltas, raw tool-use, safe activity, session IDs, warnings, errors, and completion, plus `runner_call_heartbeat`: a frame with nothing to show that still proves the tool is working, such as Claude Code's thinking-token estimates, at most one a second per call. A heartbeat moves the Build progress block's freshness clock (`lastRunnerEventTs`), paints no row, and stays out of `session.jsonl`

The full union has many variants, but the pattern is consistent: every event is a flat object with snake_case type, timestamp, optional phase, and domain-specific fields. The phase is the run's phase when the event is published. A run follows every state head committed for its session (`followCommittedState`), so a call's own events, its text and a recovery event never carry a phase the run has already left. A recovery issue keeps the phase its halt was raised in.

`runFinalReviewPhase` publishes `review_started` and `review_completed` for both `task` and `final` scopes. Each start has one completion, including a failed call or a stop. A `preReview` halt publishes neither event. The review seat uses the configured reviewer, or the planner when no reviewer is configured. Both events carry that seat's `tool`, optional `model`, and nonempty `axes` from `seatAxisWords`. The review publishes no `planner_status`; that event belongs to planning.

Task reviews carry `afterTaskId`, the completed brief that scheduled the review. Final reviews omit it. A completion carries the derived verdict and `duration` in milliseconds. `findings` counts blocking and minor findings only when a verdict exists. It also carries `unverifiedCriteria` when a criterion remains unverified: the count of criteria no check verified, each of which fails the review. The count is positive and optional, and a review with none unverified omits it, so older event logs keep their display. A failed call records `no-verdict`; a stop records `stopped`. Neither outcome carries findings.

`review_step` names the engine's current step: `verdict`, the reviewer's call. A review after an answered question starts at `verdict`. The stores carry the recorded step into each review call and the gaps between calls.

### Runner call pipeline

Raw acquisition happens before the runner-call contract. The shared subprocess helpers drain child stdout/stderr while retaining bounded snapshots: stdout/result text defaults to 1 MiB with prefix+tail retention, and stderr defaults to a 256 KiB tail; an over-budget channel is retained-and-reported, never terminated. Snapshots carry `bytesSeen`, `bytesStored`, `omittedBytes`, `truncated`, policy, and budget. Only a CLI probe sets an output budget that stops its process; a seat call never does. A CLI seat's protocol stream and a `shell` or `agent` seat's stdout have no line bound, so an answer on one long line parses whole. Runner stderr streaming uses an 8 KiB line buffer; an oversized stderr line is skipped and becomes a bounded `stderr_line_overflow` warning. Process errors use only sanitized bounded snapshots.

When a CLI seat reports a usage limit or sign-in refusal on stderr before its terminal result, SPLITBRIEF gives the process two seconds to exit. It stops the process group if needed. It reads stderr during shutdown and uses the process exit to evaluate the result. If a pipe stays open after the group exits, the drain has a time limit. A failed terminal result that names a halt keeps its own words after a refusal stop. Otherwise, a fixed stderr signature quotes the matched line. Other refusals quote the stderr diagnostic within the existing message limit.

Backend calls are normalized through the runner-call contract. CLI tools, shell commands, API streams, and Claude Code adapters emit `RunnerCallEvent` values. `createRunnerCallRecorder()` validates every emitted value with `RunnerCallEventSchema`; invalid upstream data becomes a bounded `call_unknown_upstream` diagnostic with a safe preview instead of a malformed event. Final snapshots/results validate with `RunnerCallResultSchema`. Streaming parsers and provider adapters validate their own upstream message/block shapes before recording; unrecognized provider chunks also route through unknown-upstream diagnostics. The collector turns the ordered stream into a `RunnerCallResult` with:

- call identity: `callId`, role, backend kind, runner/model metadata
- lifecycle status: `completed`, `failed`, `truncated`, `aborted`, `timeout`, `refused`, `unsupported_tool`, or `incomplete`
- text with semantic channel (`assistant`, `result`, `system`, or raw compatibility text), usage, native session ID, tool-use, warnings, error, and `partial`

The recorder assigns an identity to each tool use whose upstream record has no id. Its input updates and completion keep that identity. A tool name is a label, never a tool-use identity.

No record bound ends a call. The recorder keeps the call's result whole and cuts only the copy that it gives the feed and the call log. Each cut is noted once per code with a `call_warning` at `debug` severity on the `debug` surface (`runnerCallLimitWarning`), so the transcript and the activity block do not show it. This covers a cut of the answer text, the structured answer, a streamed tool input, the tool-use records (`RUNNER_CALL_TOOL_USE_MAX_ITEMS`, the first 256 records), stderr, a tool payload, subagent text, the warning count and the unknown-upstream records. Memory has one bound, `RUNNER_CALL_RETAINED_OUTPUT_MAX_BYTES` (64 MiB): a value up to that size stays whole. Past it, the recorder keeps the head and the tail of the reply and drops streamed text from the middle, and a CLI seat's parsed protocol events keep their head, their tail and every usage, session, warning and result event (`createHeadTailEventLog`). The call runs on, and the drop is a `debug` note. Only a seat's opt-in `maxToolCalls` ends a call on its count of tool calls: the recorder's `stopAfterToolUses` stops the call at the tool call after that number, and the call ends `truncated` with `runner_call_tool_use_stop`, the number and the last tool calls. A provider that ends the answer at its own output token limit (`finish_reason: length`) also ends the call `truncated`; that limit is the provider's, not a SPLITBRIEF bound.


Planner and implementer paths publish those call events through `publishRunnerCallEvent()`. The helper requires the call's working directory as `rootDir`, preserves the call's recorded axis words, and attaches workflow phase, optional task id, and a monotonic sequence before publishing projected `runner_call_*` `EngineEvent` values on the EventBus. Safe `runner_call_activity` projections carry bounded redacted labels keyed by stable activity ids, so the UI does not inspect raw tool payloads to render activity. File targets and their labels are relative to the call's working directory when the file is inside it. Outside paths stay absolute. A command activity also carries the tool's own `description` when the tool sends one. For a script of more than one line, `target` is its first line and `moreLines` counts the other lines. A native session id still publishes `runner_call_session_id`, but produces no activity row. When the tool reports the model it runs, that event also carries `resolvedModel`. The call's `model` stays the saved seat value, for example an alias. The engine does not import UI code or stores; the TUI sink projects these events into workflow stores.

Terminal runner events always carry frozen timing and outcome fields: `startedAt`, `endedAt`, `durationMs`, `partial`, `error`, `usage`, `nativeSessionId`, runner name/model/axis words/attempt, role, backend kind, phase, and optional task id. `runner_call_completed` can only have `status: 'completed'` with `error: null`; `runner_call_error` can only use failure statuses.

Model answer text is transcript/output content. It is never repurposed as status chrome or tool/action activity. Structured assistant/model protocol chunks are recorded as assistant/result text channels, while operational progress must be explicitly classified into safe `runner_call_activity` before the UI can render it as activity.

Warnings are explicit, not a side effect of benign stderr. `call_stderr_delta` is raw diagnostic material and is dropped from the public `runner_call_*` projection by default. Warning-like stderr and stderr from failed calls are promoted to bounded `call_warning` records with `source: 'stderr'`; successful subprocesses can still write benign stderr without creating a warning row. Actionable warnings enter through `call_warning` and carry `code`, `severity`, `source`, `surface`, optional parser/upstream/channel metadata, `fingerprint`, `message`, and optional `rawRef`. A record that no parser recognizes is a `call_unknown_upstream` event. The collector and the session projection make a warning from it with `code: 'unknown_upstream'`, the record's parser, upstream type and channel, and a redacted safe preview, on the `debug` surface; the call record and the projected `runner_call_warning` event keep that diagnostic, and no activity row shows it. Fingerprints normalize volatile timestamps, session ids, attempts, pids, durations, temp paths, and project-local absolute paths. Primary UI surfaces are `status`, `activity`, and `transcript`; `hidden` and `debug` stay out of the main transcript/status. `operationsStore` groups warnings by fingerprint/code/source/surface and keeps count, first/last timestamps, latest message, and max severity. Native-session resume attempts buffer callback output; if the old backend session is expired and a fresh attempt succeeds, the failed attempt is not flushed as primary runner activity.

---

## Sinks

Several sinks can subscribe to the bus. The JSONL, logger and call-evidence sinks are unconditional; the rest are gated by config or runtime mode. All are registered by `attachRunSinks()` (`run/init/sinks.ts`), which `initializeWorkflow()` (`run/init/initialize.ts`) calls — a bus reused by a second run has the first run's sinks unsubscribed before the new ones attach. The registration order is the fan-out order: TUI (when supplied), JSONL, logger, call evidence, the one stdout sink of a headless run (plus the `--plain` stderr warning sink), the test-only `_eventSink`, then hooks (when configured).

**TUI sink** (`addTuiEvent`) — calls `addEvent()` from the workflow store. This is the bridge between engine and UI. It lives in the `features` layer, not in `engine`, because the engine layer must not import from React or stores. The sink is passed in as `opts.tuiSink` — the engine never constructs it.

**JSONL sink** (`createJsonlSink`) — appends byte-bounded, redacted events to `.splitbrief/sessions/<id>/session.jsonl`. This is the audit log and the source for session replay.

**Stdout JSON sink** (`createStdoutJsonSink`) — writes public NDJSON records to stdout. Live events pass the same payload bounds as every other external consumer before they are wrapped as `{ "type": "event", "data": <EngineEvent> }`; readiness, recovery, final-review, warning, and error records use their own top-level `type`. Only subscribed in `--json` headless mode.

**Stdout text sink** (`createStdoutTextSink`) — the `--plain` projection of the same stream: `phase:`, `task <id>:`, `stalled:`, `review:` and `done:` lines and nothing else, so a script can read a run with `grep`. It folds each event into its own run view with `reduceRunView`, the same fold the TUI reads, and writes a `phase:` line when the view's phase changes. A `task <id>:` line reads the checks its brief last ran from that view, and the `done:` line reads the completed count. Only subscribed in `--plain` headless mode, and exactly one of the two stdout sinks is ever installed — `attachRunSinks()` picks by `opts.plain`. Under `--plain` one more sink writes each `warning` and `info` event's bounded message to stderr. A `debug` event reaches neither the screen nor stderr.

Each `review_completed` prints one `review:` line with its scope, task anchor when present, verdict, and available blocking count. `workflow_complete` prints the run's `done:` line. It prints no review line, except `review: none (REVIEW is None)` before `done:` on a run with REVIEW None.

**Hook sink** (`createHookSink`) maps events to workflow hook triggers and dispatches matching hooks without waiting. Only five event types trigger hooks. `task_completed` maps to `post_task`. `checks_run` maps to `post_validation`. It fires after brief gate checks and after plan and task checks before the final review, once per task that owns them. Its payload has `taskId` and `results` (`{ id, status }[]`, where `status` is `pass`, `fail`, `not-runnable`, `refused` or `unknown`). `recovery_prompted` maps to `on_halt`. `workflow_complete` maps to `on_complete`. `error` maps to `on_error`. The sink ignores all other events.

`review_started` and `review_completed` never fire a hook. Only run completion fires `on_complete`.

**Logger sink** (`createLoggerSink`) — mirrors bounded events into the debug log at a level per event type. Writes nothing when the logger is disabled.

**Call-evidence sink** (`createCallEvidenceSink`) keeps start and terminal call identities from the live run and earlier passes. Status uses these records to identify the runner when an older state has no seat kind.

**Test observer** (`_eventSink` on `RunWorkflowOptions`, `run/init/options.ts`) — a test-only extra sink that integration tests subscribe to record the stream. No shipped entry point sets it.

```mermaid
flowchart LR
  E[Engine: bus.publish] --> T[TUI sink → stores → React]
  E --> J[JSONL sink → session.jsonl]
  E --> L[Logger sink → debug.log]
  E --> C[Call-evidence sink → summary usage]
  E --> S["Stdout sink → NDJSON (--json) or plain lines (--plain)"]
  E --> O[_eventSink → test recording]
  E --> H[Hook sink → post_task, on_halt, on_error, ...]
```

---

## Events vs callbacks

Two separate communication mechanisms serve different purposes.

**EventBus** — Broadcast, fire-and-forget. No return value. For state changes that anyone can observe. The engine publishes, sinks consume. Nobody waits for a sink to "respond."

**Callbacks** — Await-able request/response pairs on `WorkflowContext.callbacks` (`OrchestratorCallbacks`). For moments where the workflow must stop and wait for the user:

- `onApprovalNeeded(type, input, confirms)` — the plan card (`'plan'`, over the card's `plan.md`) or a custom planner's artifact review (`'artifact'`); `confirms` lists the protected operations that approving confirms in advance (`planConfirmations`; empty for an artifact review)
- `onPlannerReply(reply)` — the planner asked a round of typed questions; the session waits for the answers
- `onContinuationNeeded(partialResponse, at)` — a stop parked the run; `at` (`StepCut`) says whether it cut a call mid-step or landed on a boundary. The promise resolves with the operator's steer
- `onTieredApproval(request)` — a declared implementer write to a protected path needs confirmation
- `onComplete(summary)` — workflow finished

In **interactive mode**, the TUI fulfills callbacks by switching input mode (e.g., showing an approval prompt) and resolving the promise when the user acts. In **headless mode**, the plan card is approved unattended. With `--allow-protected-writes`, `runPlanApproval` records confirmations for the exact protected writes on that plan. The planning reply callback takes the defaults for eligible rounds. A saved round that needs a reply exits non-zero and emits `input_required` in JSON mode. Recovery exits non-zero. An unconfirmed protected write is denied with `APPROVAL_REQUIRED`.

The split exists because events and callbacks solve different problems. Events push state outward (anyone can listen). Callbacks pull decisions inward (the workflow needs an answer before it can proceed). Merging them would mean either every event blocks until consumed, or every callback becomes lossy.

---

## Payload bounds

`boundEngineEventForConsumer()` is applied before events leave the engine through the session log, the TUI store, or stdout JSON. It never drops an event: it bounds and revalidates one. An event that cannot survive bounding is replaced by a `payload-bounds` / `payload_omitted` warning carrying the original timestamp and phase, so the consumer sees why the payload is missing.

The bounding itself is shared by every consumer: terminal controls are stripped from strings, secrets are redacted with the shared redaction rules, strings and full payloads are byte-bounded per consumer context (`tui`, `stdout-json`, `stdout-text`, `hooks`, `session-log`), unsupported and circular values are replaced with placeholders, and the normalized payload is validated against its schema again. Hook command stdin and interpolated hook fields go through the same bounding at the `hooks` limits.

---

## How events reach the UI

The full path from engine to pixel:

1. Engine calls `bus.publish({ type: 'task_completed', ... })`
2. TUI sink calls `addEvent(event)` from the workflow store
3. `addEvent` dispatches to workflow sub-stores synchronously:
   - `runViewStore` — folds the event into the run view: the phase, when the run first entered each phase, the seat wait, the halt, the briefs, what the run asks, why it stopped and the Apply clock (`reduceRunView`). `planner_questions_asked` sets the open question round and the next `user_message` clears it; `plan_card_opened` opens the plan card and `plan_approved`, `plan_rejected` or `plan_regenerated` closes it; `turn_interrupted` sets the files the stop kept and `run_failed` the error the run stopped on, and `workflow_resumed` clears both; `apply_started` starts the Apply clock and `apply_finished` stops it; `workflow_started` clears all of them. `recovery_prompted` carries the halt (`issue`) and the step the run resumes at (`at`); `recovery_resolved` with the same id, `workflow_cancelled`, `workflow_complete` and `workflow_started` clear it. `workflow_config` records the pass seats, and `runner_call_session_id` records the last reported model for each seat. This fold runs before the cancellation gate, so a late event still moves the view
   - `eventsStore` — appends the TUI-safe event-log projection
   - `lifecycleStore` — updates run status, queue depth, terminal workflow timing; it reads a phase change from the run view's fold of the same event
   - `operationsStore` — updates active/last runner operation lifecycle for compact status
4. React components using `runViewStore.use((s) => s.briefs)` re-render when their selector output changes

**Ordering invariant:** run view, then the cancellation gate, then safe retained event log, lifecycle and operations. Strictly synchronous — no await, no setTimeout, no microtask scheduling between them. After the gate, `addEvent()` computes the safe event-log projection, then passes the original raw event to the operational stores in the same call. React 19 + Ink batch synchronous store updates, so subscribers observe one consistent commit with all workflow stores updated together.


`workflow_cancelled` is canonical. UI cancel aborts the run with a recognizable reason, and `runWorkflow()` publishes `workflow_cancelled` for UI aborts as well as OS-signal shutdown. Approval-gate `user_cancelled` follows the same event path. The store projection freezes lifecycle/operation duration immediately and accepts late terminal runner/cost events idempotently.

---

## State persistence

Two complementary paths:

`transitionAndSave()` calls `mutateState()` to replace `state.json` with the new state after a phase transition. `splitbrief resume` reads this file to recover the current phase, tasks, and progress.

The state-file reader reads the bytes and identity from one open file. It reuses a parsed state only when the content digest and file identity match the cached revision. The orchestrator's state operations compare the revision before writing, and `commitWorkflowState` stamps `WORKFLOW_STATE_VERSION`. No caller writes `state.json` directly or infers a revision from an event stream.

A persisted changed-files baseline has two provenance states: `head: null` records a known unborn start, and a SHA records the exact run-start commit. State without a baseline is rejected at final review (`finalReviewError.missingRunBaseline`) rather than reconstructed from commit subjects.

`runStartChangedFiles` is immutable run-start provenance, while rolling fingerprints retain absorbed `"missing"` tombstones. A symlink that stays inside the project is recorded by its target (`"symlink:<target>"`), the way git records it. An entry SPLITBRIEF refuses to read — any other symlink, a directory, an unreadable file — is recorded as `"unreadable"` rather than thrown. Right after changed-files baseline capture, the task loop publishes one warning naming those project-relative paths (code `unreadable_changed_files`); the entries are never opened.

**`createJsonlSink`** — appends bounded events to `session.jsonl` via the session log writer. This is the audit log and transcript source. Stateless backends (those that don't support session resume natively) rebuild planner context from the JSONL log on resume.

Session directory confinement for state and log writes is shared via `assertSessionDirConfined`.

The two serve different consumers: `state.json` is for the state machine (small, structured, overwritten), `session.jsonl` is for history (append-only, bounded events, including streaming planner text).

### Session JSONL format

`session.jsonl` contains three record types interleaved chronologically. Every record is a JSON object with a `kind` discriminant and a `ts` timestamp.

**Event records** (`kind: 'event'`). Written by `createJsonlSink` after payload bounding. Fields: `kind`, `ts`, `type` (the `EngineEvent` type name), optional `phase`, optional `taskId`, and a `data` object with event-specific fields. Known event payloads are validated before replay.

**Message records** (`kind: 'message'`). Written by the transcript buffer from planner and implementer streaming output. A planner call's text is written when the call settles: as a reply, or as the partial of a call that was cut or failed before it completed. A document the call lands is not written: it is the step's artifact, and the later step prompts carry it as an input. Fields: `kind`, `ts`, `role` (`'user'` or `'assistant'`), `text`, optional `phase`, and optional `interrupted`. The buffer accumulates streaming chunks and flushes above 16 KB or when the call ends. If the call is aborted, `flushInterrupted()` writes a final marker with `interrupted: true`, including an empty marker when the call printed nothing or its text was already flushed. `readInterruptedPartial` reconstructs that call's assistant stream after the last `runner_call_started`, retaining the last 8,000 characters for the continuation prompt. An earlier call's text never supplies the next call's partial. The implementer buffer takes normal, retry and consult-guided output, including a direct writer's narration, and writes it to the checkout's log, not to the isolation directory the writer works in. In-process steers use that same checkout log. Context rebuild on resume reads these records to reconstruct the planner conversation: user turns and planner replies, without the implementer's output.

**Summary records** (`kind: 'summary'`). Written by the compaction system (see SUBSYSTEMS.md section 11). Contains `text`, `summarizedUpTo` timestamp and optional `structured` fields. On resume, only messages after the latest summary's `summarizedUpTo` are loaded.

All three live in the same file because consumers need chronological ordering. Context rebuild reads message records and, when compaction exists, uses the latest summary record as a synthetic message before loading later messages. A separate file per record type would require merge-sorting at read time. Session-log writes and readers share bounded record-size limits; malformed or oversized lines are skipped with diagnostics rather than being silently treated as valid history.

### Replay

`readRunEvents(ref)` inverts `toEngineEventEntry`: it reads the session log through `readSessionLogWithDiagnostics`, lifts each event record's `type`, `ts`, `phase` and `taskId` back out of the record and onto the payload, turns the ISO timestamp back into epoch milliseconds, and validates the result with the engine's event parser. A record whose type no longer exists in the schema, or whose data no longer parses, is skipped and counted — a retired variant cannot stop an old session from replaying. A type is reported in `unknownTypes` only when no record of that type parsed, so one bad payload does not condemn the variant. The returned array is wrapped in the two replay events: `replay_started` first, `replay_complete` last, both carrying the read diagnostics (lines read, events replayed, and what was skipped and why). Both sit on the log clock, never the wall clock: `replay_started.ts` is the first replayed event, `replay_complete.ts` is the last, and `replay_complete.durationMs` is the span between them — the stretch of run the replay covers, not how long the read took. A replay is therefore byte-identical across repeated reads of the same log. Those two events have no other publisher; they are infrastructure-phase, so the lifecycle reducer ignores their `phase`, and they render no transcript row. Replay lives in `engine` rather than `core` because `core` may not import the event schema.

The consumer is `loadEvents`. It calls `resetWorkflow()` first — a loaded run replaces whatever was on screen, so no store may keep the previous run's briefs or lifecycle — then folds the whole array through the same reducers the live path runs per event and commits each store once. The event log is built by `foldEventLog`, the batch form of `mergeEvent`: both share the command replacement and text merge helpers, and the batch form marks evicted entries in place and materializes once, so a 50k-event log costs a single pass rather than a whole-array copy per event past the cap.

---

## Abort handling

A SIGINT — the OS signal a headless run gets from Ctrl-C — reaches the handler registered in `withSignalHandlers`, which runs `shutdownWorkflow()`:

1. `killAllProcesses()` — terminates all tracked subprocess (planner, implementer).
2. Saves `state.json` from whatever `trackedState` is at the moment of interruption.

**Process scope.** Every subprocess registers in the process registry. `runWorkflow` runs its body in a process scope (`runInProcessScope`, an `AsyncLocalStorage`), so a process that the run's work starts belongs to that run. The TUI run loop (`useRunLoop`) opens the scope for the whole loop, and `runWorkflow` joins it; a headless run opens its own. The composer queue handler that `installQueueHandler` installs runs in the run's scope too, because the composer calls it from outside the run. When a run fails, ends, stops or takes End run, `killProcessScope` ends only that run's processes. A process that no run started, such as a detection or model-list probe, keeps running. A store listener runs in the async context of the code that calls `store.set`, so a config reload inside the run would give the run's scope to the work the listener starts. Thus `refreshDetectionForCurrentConfig` runs its body through `runOutsideProcessScope`: a detection refresh belongs to no run, wherever it starts. Only the process shutdown paths call `killAllProcesses()`: `shutdownWorkflow` on a signal and the TUI cleanup.

Shutdown reverts nothing. A task that was in progress keeps whatever it had written; the run parks with its partial changes and the operator decides what happens to them. (In the TUI `ctrl+c` never reaches this path as a signal — Ink delivers it as a key and it becomes Stop now, which aborts the call through the same `AbortController` the sheet uses.)

The `withShutdownHandlers` wrapper in `session-lifecycle/shutdown.ts` returns the cancellation state so the run loop knows to stop and return a partial summary. For UI-originated aborts, `runWorkflow()` publishes a `workflow_cancelled` event with the abort reason; the TUI sink then freezes active operations through the store projection.

**Continuation loop.** When a planner call is interrupted (not the whole workflow, just the current call), `withContinuationLoop()` handles it. It aborts the in-flight call via a per-call `AbortController`, transitions the state to `awaitingContinue: true`, calls `onContinuationNeeded` to ask the user whether to continue, dispatches `CONTINUE_STEP` (it clears the park and keeps the phase), then rebuilds the prompt with the partial response and loops. The transcript buffer flushes with `interrupted: true` so the JSONL log marks the partial response.

This means Stop now during a planner call doesn't kill the workflow — it pauses the current call and asks the user what to do. A process-level signal (outside an active planner call, or with no continuation callback set) runs the shutdown path.

---

## Message queue

The message queue accepts messages during a live run. Its other functions read, drain, and clear pending messages. Enter with text queues a message while the current call continues. `ctrl+⏎` stops now and continues with the text through `requestSteer`, like `/steer <text>`.

`enqueueUserMessage()` adds a `QueuedMessage` to `state.messageQueue`, which caps messages awaiting first delivery at 50. It persists the message and publishes `message_queued` with a sanitized, bounded preview. `phaseStage(phase)` names the receiving seat: `plan`, `build`, or `review`. `message_queued` carries optional `seat` and `taskId` fields. For BUILD, `taskId` names the running brief.

The shared enqueue function rejects messages outside supported live phases or when the cap is full. It returns the rejection. The TUI shows the reason near the composer.

Without a matching steerable call, each seat uses the queue delivery path. PLAN reads pending messages at the next planner call. `drainQueue()` marks them drained and publishes `queue_drained`. `formatDrainedMessages` formats typed messages as `[user also says during <phase>]` blocks.

BUILD takes pending messages into the brief's corrections before every call, including retries. After a successful call, SPLITBRIEF runs a correction pass for messages that remain pending from that call, before the brief's checks. The pass uses the same brief and attempt, keeps the files, and uses the corrections as the steer. `runWithCorrectionPasses` starts the pass only while the run continues. After a failed or stopped call, messages stay pending until the next BUILD call after retry or continuation.

A message during checks goes to the same brief. BUILD runs a correction and checks again. If the checks pass with a pending message, BUILD runs a counted answer attempt on the same brief before accepting it. The attempt keeps the files and is not a consult. It increases the displayed lineage attempt count. SPLITBRIEF runs the checks again after the attempt.

If the checks fail, the brief goes to the consult, and the next attempt delivers pending messages.

`absorbBuildCorrections` is the shared delivery function. It takes `{ projectDir, sessionId, state, taskId, bus }` and returns `{ state, count }`. It claims all pending messages through `readQueueForPrompt`. It commits them through `commitQueueMessagesDrained` with destination implementer, seat `build`, and the brief's `taskId`. It records `formatDrainedMessages(...).trim()` once through `RECORD_CORRECTION`, unless the brief already has that correction.

BUILD delivery requires both the drain through `DRAIN_QUEUE` and the brief correction through `RECORD_CORRECTION`. `count` is the number of messages delivered by this call. Later correction passes act only on messages still pending.

The brief's corrections are its operator-instruction log. A queued message, a message during a call, the correction typed on a stopped run (`recordCorrection` in `task/implementer-loop.ts`) and an answer to a consult question (`applyAskUser`) all reach it through `recordBriefCorrection`. BUILD reads it as its steer, every consult reads it in `requestConsult`, and every review reads it as its *Operator Instructions* section. No seat reads operator text from the queue directly.

REVIEW reads messages that it has not read at the start of each verdict call. `drainQueueForReview` publishes `queue_drained` with seat `review` when it drains messages. After a successful call, SPLITBRIEF issues another verdict call if the run continues and messages remain unread by REVIEW. SPLITBRIEF uses the new verdict. After failure or stop, unread messages wait for retry or continuation.

A message typed while a task review is due (`workflow.review: task`, `pendingScheduledReview` set) names REVIEW. The review is due from its start until BUILD starts a brief, the review's fix cycle starts or the user accepts a review that is too large as is. It stays due through a halt, a stop or a review question. Under REVIEW None no review runs: `runScheduledReview` ends a due review with `CLEAR_SCHEDULED_REVIEW` on the next pass. `messageReader` then names BUILD while a brief is left, as BUILD on that brief reads the message, and no seat after the last brief. A message already queued then stays queued, as no step reads it. Words typed at rest for that review go to the step that `resumeStep` names, and a note saved with Review again joins the queue for the next brief.

`messageReader` gives `message_queued` its `seat`, `taskId`, and `timing`, and names the seat and brief a message can steer. For BUILD, it gives `starts` while the run is stopped, `checks` while checks run, and `ends` when the call is dispatched. A brief that still needs dispatch also reads at `starts`. `RECORD_DISPATCH` sets `dispatchedTaskId` after the task-start snapshot. `START_TASK` and `RESUME_STEP` clear it before the next dispatch. `CONTINUE_STEP` keeps it because the same call continues.

With REVIEW None, `messageReader` gives no seat in `final-review`, which only rechecks the merged result that Apply sent back. The composer then shows `/ for a command…`, and `enqueueUserMessage` refuses the message with `noWordsRefusal`: `Cannot send words to Apply. Clear them.` on a run that picks up at Apply, and `Cannot send words to the review. Clear them.` on a run in your checkout, which keeps the review step. `continueRun` gives the same refusal at rest.

`publishMessageReader` publishes `queue_reader` with `seat`, `taskId`, and `timing` when the run enters its starting or resumed state, before the queue accepts messages. The run's commit follower (`followCommittedState`) publishes it again when a commit changes the decision. The run view folds the event into `RunView.messageReader`. At rest, `settleRunView` derives the field from the saved state and the review setting. The composer, feedback line, and byline read that field.

Every fix cycle publishes `review_fix_started` with the count a no-progress halt names (`publishFixCycleStarted`): `startFixCycle` also for one with only verify work and no fix brief, and Apply for the integration re-review it starts. REVIEW reads the message at its verdict call.

A message that REVIEW read also goes to the next fix brief's BUILD call. Its reviewer delivery record prevents another REVIEW drain. Its implementer delivery record remains absent until BUILD absorbs it as a correction.

`commitQueueMessagesDrained` and `drainQueue` accept optional `seat` and `taskId` fields and include them in `queue_drained`. Older events without these fields still render during replay.

**Native injection.** `dispatchNativeInjection()` runs only while PLAN owns the phase. A Claude Code planner can receive pending messages through `planner.injectUserTurn()` in its native session. The queue handler attempts native injection when no matching call is attached or the offer is `deferred`. An `uncertain` offer skips native injection and keeps the message for the next planner prompt. An injection that changes project files halts the run and reports the paths. Other injection failures keep the message queued, show the `SPLITBRIEF` row `Your message stays queued for the next call.`, and record the cause as a `debug` event.

Messages stay in the queue history. Only confirmed native delivery marks `deliveredViaNative`. A session that is not ready leaves the message pending, regardless of usage counters. Prompt acknowledgement drains only the supplied message IDs. Messages that arrive during a call stay pending until their delivery.

### Queued count

The byline and `/queue` count a message until its first delivery to any seat. BUILD and REVIEW drains, PLAN native delivery, and confirmed mid-call delivery each end that count for the message. Delivery to another seat does not lower the count again. A message that REVIEW read can therefore await BUILD while its queued count is already zero.

The lifecycle store derives `queueDepth` from `queuedMessageIds`. `message_queued` adds its id. The first delivery event removes that id; a repeated id changes nothing and cannot remove another queued message. Older drain events without ids retain count-based replay compatibility.

Hydration restores ids through `isQueuedMessagePendingFirstDelivery`. It includes messages during native injection until confirmation. It excludes messages with an implementer, reviewer, native, or mid-call delivery record. `/queue clear` removes only messages awaiting first delivery, including unconfirmed native injection. After first delivery, a message is history and `/queue clear` preserves it.

### Delivery to a running call

The orchestrator creates one `SteeringPort` per run through `createSteeringPort({ onChange })`. It creates the port when `run/body.ts` installs the queue handler through `session-lifecycle/install-queue.ts`. `WorkflowContext.steering` holds this port. A port with no attached call keeps the queue delivery path.

BUILD implementation, retry, and correction calls receive the port. The planning session calls and the final-review verdict call receive it too. Helper calls receive no port. These include consults, hints, compaction, summaries, and probes.

`onChange(call)` publishes `steerable_call` when a runner attaches or detaches a call. The event has optional `seat: CrewSeatId` and `taskId: string` fields. `seatForRunningCall` uses the existing `PICKER_ROLE_SEAT_IDS` mapping. The call roles `implementer`, `planner`, and `review` map to BUILD, PLAN, and REVIEW. Both fields are absent when no call is attached.

`createQueueHandler` captures `steering.current()` synchronously before enqueue work. It offers the message only when that call's seat equals `phaseStage(phase)`. After persistence, it calls `deliverToRunningCall(call, { id, text, images, attachedInputs })` outside the write sequencer. The captured handle cannot redirect the message to a later call. Queue messages retain their image attachments and resolved file records. Every delivery path carries these records. Text files travel in the resolved message text.

`message_queued` has optional `steerable: boolean`. The handler sets it to `true` when it captures a matching call. Transcript rows use this saved value to select delivery timing.

| Outcome | Queue behavior |
|---|---|
| `delivered` | SPLITBRIEF records delivery to the receiving seat and skips native injection. |
| `deferred` | SPLITBRIEF leaves the message pending for the queue delivery path. In plan phases, it can attempt native injection. |
| `uncertain` | SPLITBRIEF leaves the message pending, sets `possibleDuplicate: true`, and skips native injection. |

For `delivered`, BUILD drains exactly that message id to the implementer through `DRAIN_QUEUE`. It also records the formatted text once through `RECORD_CORRECTION`, so retries carry the correction. PLAN uses `MARK_DELIVERED_NATIVE` because the message entered its live session. REVIEW drains the message to the reviewer. Each seat publishes `queue_drained` with its `seat`, any `taskId`, and `via: 'mid-call'`.

`QueuedMessage` has optional `deliveredMidCall: true` and `possibleDuplicate: boolean` fields. Older saved states without them still load. `queue_drained.via` is optional, so older events still render.

An uncertain message remains eligible for the queue delivery path. Its next message block starts with `You may have seen this message already during your last call:`. The seat can identify a possible duplicate.

`queue/mid-call.ts` owns the in-flight registry. `trackMidCallDelivery(ref, id, promise)` tracks both delivery and persistence of its outcome. `settleMidCallDeliveries(ref): Promise<void>` waits for every tracked promise, including outcome persistence. `runWithCorrectionPasses`, the planner queue drain, and the review drain await it before reading the queue. This prevents the queue delivery path from repeating a confirmed delivery to the same seat. REVIEW messages still go to BUILD as described above. An uncertain delivery can repeat with the warning above.

See [Mid-call steering](./PLANNERS-AND-IMPLEMENTERS.md#mid-call-steering) for tool support, transports, and acknowledgement meanings. Runtime support depends on an attached call.

---

## Summary shape


Source: `SummarySchema`. `saveFinalSession()` saves it to `summary.json` at the end of every run pass, inside the session row (`SessionSchema`: `id`, `feature`, `status`, `phase`, `stop`, `apply` and `summary`).

```typescript
type Summary = {
  feature: string
  totalTasks: number
  completedByLocal: number
  escalatedToPlanner: number
  skipped: number
  failed: number
  totalTime: number                       // ms, wall time from the first start
  activeTime?: number                     // ms the run ran, from its log; absent on older records
  escalationRate: number

  // Runner identity
  plannerTool?: string
  plannerModel?: string
  implementerTool?: string
  implementerModel?: string
  reviewerTool?: string
  reviewerModel?: string
  mode?: WorkflowMode                     // older summaries only; a new run writes none

  // Per-task breakdown
  taskBreakdown?: BriefExecution[]
  phaseTimings?: Record<string, number>   // planning / implementing / review → ms, read from session.jsonl

  // Quality signals
  briefQuality?: { score: number; passed: boolean; errorCount: number; warningCount: number }
  driftSummary?: { passed: boolean; errorCount: number; warningCount: number }
  evidenceSummary?: { path: string; totalTasks: number; escalatedTasks: number; ... }
  reviewPacket?: Summary['reviewPacket']
  checkpointSummary?: CheckpointSummaryRollup
}
```

The summary is the final artifact. It carries enough data to render a closed run’s summary and compute cumulative project stats without re-reading the JSONL log.

---

## Key event shapes

From `EngineEventSchema`. Every event carries `ts: number` (epoch ms); workflow-phase events also carry `phase: Phase`.

```ts
// Task lifecycle
{ type: 'task_started'; taskId: TaskId; title: string; index: number; total: number;
  lineageAttempt?: number; attemptAllowance?: number; briefKept?: number;
  file: string; files?: string[]; action: 'create' | 'modify'; tool?: string; model?: string;
  axes?: readonly string[]; backendKind?: 'cli' | 'api' | 'shell' | 'agent';
  implementerProfile?: string; contextFit?: TaskContextFit;
  contextLength?: number; currentCodeTruncated?: boolean;
  currentCodeContextMode?: CurrentCodeContextMode;
  routingReason?: string }
// `lineageAttempt` is the attempt the brief's lineage is on; older logs omit it. Older logs
// also carry `attemptAllowance`, which nothing reads. `briefKept` counts the brief's files that
// stay when nothing is put back: 0 on a fresh brief; on any other brief, what its earlier attempts,
// the attempt the run holds for it and the attempts a rewrite or a split of its lineage replaced
// left. It is absent when the files cannot be counted, and on older logs.

{ type: 'task_attempt_started'; taskId: TaskId; keptAtStart?: number }
// Row-less. The run isolation publishes it each time an attempt of the brief takes the workspace.
// `keptAtStart` counts the brief's files that a put-back of the attempt leaves, compared by content
// with the brief's starts; `implementer_generate_running` carries the same count when the call
// starts. It is absent when the files cannot be counted. Older logs have no such event.

{ type: 'task_writes_recorded'; taskId: TaskId; briefKept?: number }
// Row-less. Each restore scope of a brief publishes it once its step ended and the step's writes
// were recorded: each BUILD call (the first call and each retry), the formatter, the
// `pre_validation` hook and each check command, also when the step wrote nothing. `briefKept`
// counts the brief's files that stay when nothing is put back, as `task_started` counts them. It is
// absent when the files cannot be counted. Older logs have no such event.

{ type: 'consult_started'; taskId: TaskId; briefKept?: number }
// Row-less. The ladder publishes it before each consult of the brief asks the planner. `briefKept`
// counts the brief's files that stay when nothing is put back, as `task_started` counts them: the
// BUILD call before the consult can have written. It is absent when the files cannot be counted.
// Older logs have no such event.

{ type: 'task_completed'; taskId: TaskId; title: string;
  method: TaskCompletionMethod; retries: number; duration: number;
  tool?: string; model?: string; implementerProfile?: string }
// `duration` is the brief's working time, read once from the session log at completion
// (`readBriefWorkedMs` in `validateCommitAndAdvance`): every stretch from the brief's
// `task_started` to the stop, halt or end that closed it. A stop that cut the brief mid-call and
// that the same process continued (a steer, `/resume`, a watchdog park) opens a stretch again at
// the brief's next `runner_call_started`. The time the run sat stopped, parked or halted is not
// counted. The ledger entry's `durationMs`, and a failed brief's, come from the same read.

// Review lifecycle
{ type: 'review_started'; scope: 'final' | 'task'; afterTaskId?: string;
  tool: string; model?: string; axes?: string[] }

{ type: 'review_completed'; scope: 'final' | 'task'; afterTaskId?: string;
  tool: string; model?: string; axes?: string[];
  verdict: 'pass' | 'pass-with-notes' | 'fail' | 'no-verdict' | 'stopped';
  findings?: { blocking: number; minor: number; outOfScope?: number;
               unverifiedCriteria?: number };
  setAside?: { id: string; reason: string }[]; duration: number }
// New findings carry outOfScope. Older logs may omit it.
// unverifiedCriteria is the count of criteria no check verified; each one fails the review.
// Positive and optional: a review with none unverified omits it, so old events read as before.
// setAside: each red input the reviewer rejected with a reason; it no longer blocks the review.
// The transcript review row counts notes as minor + (outOfScope ?? 0).

// Review fix cycle — the review answer appended fix tasks and START_FIX_CYCLE sent the run back
{ type: 'review_fix_started'; cycle: number; taskIds: TaskId[] }

// Validation
{ type: 'validate'; taskId: TaskId; status: 'running' | 'done' | 'stopped';
  passed: boolean; stages: ValidationStages; error?: string; duration?: number }
// No live run publishes it on the bus; sessions saved before the reviewer checks keep it.
// The pre_validation hook payload takes this shape without `stages`.
// `stopped` is never published: the events store settles a running row that a stop cut.

{ type: 'review_checks'; status: 'off' | 'none' }
// Why no reviewer check runs before a final review. `off` means validation.end_checks
// is false; `none` means the plan names no project gate. Plan and task checks still ran.
// A final review that runs the gate publishes none: each gate command (ids V1, V2, …)
// gets its own `full_suite` rows. Rows of a session saved before the plan named the
// gate (`planned`, `skipped`) drop on replay.

{ type: 'full_suite'; status: 'running' | 'done' | 'not-run' | 'refused' | 'stopped';
  id?: string; taskId?: TaskId; stage?: 'typecheck' | 'lint' | 'test'; command: string;
  moment: 'pre-review' | 'base' | 'brief' | 'plan'; scenario?: string; waitsOnBase?: true;
  passed?: boolean; detail?: string; duration?: number;
  newFailures?: number; preExisting?: number; notVerified?: number;
  newKeys?: string[]; preExistingKeys?: string[];
  own?: number; ownLeft?: number; deferred?: number; deferredTo?: string[];
  others?: number }
// One reviewer command run, or a judged plan or task check in a fix brief.
// `id` names the check (V1, K1, …); an event
// without `id` comes from an older session and carries its full-suite `stage`.
// `passed` is set on the done event. Reviewer checks also set `duration`.
// `detail` says why a command
// did not run (`V1 failed`) or was refused. `moment: 'base'` is the run of a gate
// command at the run base with the same command text, before the first brief. The done
// event of a red reviewer check (`moment: 'pre-review'`) counts the failures that
// are new, pre-existing and not verified at the run base, and its `detail` says why
// a failure is not verified; an older run carried them on its base done event.
// In older runs a red check could publish a running update with `waitsOnBase: true`.
// `moment: 'brief'` is a fix brief's check, run once per brief gate with no base re-run. `moment: 'plan'`
// is a plan or task check run before the review, or by a brief's own checks during
// the build, which carry the brief's `taskId`; a render check also carries its
// `scenario`. Only a base command publishes `stopped`, when the end of the run loop
// cuts it; the events store settles every other running command that a stop cut.
// A reviewer check uses the command the finding carries, under the reviewer
// command policy. A fix check
// done event counts `own` carried failures, `ownLeft` failures still present
// that no unfinished sibling fix task carries, `deferred` the present ones such
// a sibling carries (named in `deferredTo`) and `others` every unmatched re-run
// key. A red settles when `ownLeft` is 0. Diagnostics pair by exact key, then
// message identity. Test keys match exactly. Keys come from the full capture.
// An incomplete capture is a placeholder and requires a passing command.
// Green re-runs show the verdict too. An older session's `proven` is ignored.
// Plan and task checks a fix finding carries also get a done row when judged. They get no running row or duration.

// Recovery
{ type: 'recovery_prompted'; issueId: string; reason: RecoveryReason;
  taskId?: TaskId; files: string[]; affectedTaskIds: TaskId[];
  availableActions: RecoveryAction[]; recommendedAction: RecoveryAction;
  headline: string; headlineSpans?: { text: string; seat?: 'plan' | 'build' | 'review' }[];
  resumeCommand: string }
// The one event that fires the `on_halt` hook. `headline` is the operator-facing sentence
// (the projection of `formatRecoveryHeadlineSpans`). The session log and hook receive the same
// resumeCommand. It selects the run and project. Headless actions keep the invocation mode
// or use --json for a run-screen event. A terminal decision omits both action and mode.

// Tiered approval
{ type: 'approval_prompted'; tier: ApprovalTier;
  actionClass: ActionClass; taskId?: TaskId }

// Cost

// Planner heartbeat (emitted while the planner is running)
{ type: 'planner_heartbeat'; phase: Phase; elapsedMs: number; callId?: string }

// Workflow config (emitted at the start of each run pass). `skills` names the resolved selection.
// A CLI seat can use its workspace file for the selected root instructions. Each seat's kind and axis words name the seat the pass runs on, which the header
// and the sidebar show until that seat's change point; older logs have neither.
{ type: 'workflow_config'; mode?: WorkflowMode;   // older logs only; a new run writes none
  plannerTool: string; plannerModel?: string; plannerKind?: RunnerKind; plannerAxes?: string[];
  implementerTool: string; implementerModel?: string;
  implementerKind?: RunnerKind; implementerAxes?: string[];
  reviewerTool?: string; reviewerModel?: string; reviewerKind?: RunnerKind; reviewerAxes?: string[];
  skills?: string[] }

// A resumable stop parked the run
{ type: 'turn_interrupted'; source?: 'user' | 'watchdog';
  at?: StepCut; step?: StepRef; cause?: 'seat-change'; kept?: string[] }
// `at` says where the stop landed: inside the call, or on a boundary (between two briefs,
// before a review, or at a gate). `step` is the step the stop parked. `cause` marks a
// boundary park that only changes a seat, where the run stops so the next brief or review starts
// on the new seat. `kept` lists the files a brief cut mid-step wrote that are still changed, its
// declared files first; it is absent when the stop kept none.
// Older logs omit `at`, `step`, `cause` and `kept`.

// The error that stopped the run, as `state.lastFailure` records it for the step it retries
{ type: 'run_failed'; step: StepRef; message: string }

// The questions of a planner round, published before the run waits for the answer
{ type: 'planner_questions_asked'; questions: ClarificationQuestion[] }

// The plan card opened and waits for the operator
{ type: 'plan_card_opened' }

// Apply began to write the reviewed result to the checkout, and Apply ended (no `phase`)
{ type: 'apply_started' }
{ type: 'apply_finished' }

// The planner's or the reviewer's first typed answer broke its contract, and the seat is asked
// again with these reasons. It paints no row and `--plain` prints nothing for it; the reviewer's
// next call reads `answering again`. Older logs carry a `warning` with code `seat_answer_refused`.
{ type: 'seat_answer_refused'; seat: 'planner' | 'reviewer'; reasons: string[] }

// Operational message — `debug`, `info` and `warning` have the same shape without `resetAt`;
// `resetAt` is the ISO instant a usage-limit halt's quota comes back. `info` is a status
// line, such as the planning session's `The revised plan passes its checks.` `debug` is a
// state that the run handled by itself: it paints no row and `--plain` prints nothing for it.
{ type: 'error'; message: string; category?: string; code?: string; resetAt?: string }
```

**Where an `error` comes from.** The generic `error` event carries an optional `category`/`code` pair naming the halt that produced it. The codes under `category: 'recovery'` include `retry_exhausted` (the ladder halted a task: an unanswered question, a `cannot` answer or a pre_escalation deny), `review_failed` (the review failed with no fix work, or a fix cycle left the same blockers, or its call failed, `review/loop/halts.ts` and `review/failure.ts`) and `required_checks_unrunnable` (`review/checks/gate.ts`); a `category: 'recovery'` search of the orchestrator lists every code. An approval gate denial (`approval-denied`) raises its recovery issue without an `error` event. A task-start snapshot that could not be captured (`snapshot-failed`) publishes a plain `error` with no `category`/`code` (`task/start.ts`). Both reach consumers as `recovery_prompted`, which is also what fires the `on_halt` hook. Re-entering the task loop over an unresolved recovery publishes the matching `warning` (`recovery_pending_unresolved`) instead.

`routingReason` on `task_started` is the router's sentence, for example `Selected profile default (fits)`. The run log and the review packet keep it. The task-start row does not print it. The row names the BUILD seat from `tool`, `model` and `axes` (`Ollama · Qwen2.5 Coder 7B`) and does not print `implementerProfile`; a `tight` fit adds the estimate against the window (`~24,310 of 32K context tokens (tight)`), a `tight` fit on an assumed window adds the estimate alone (`~7,000 context tokens (tight)`), and an `overflow` fit adds the estimate alone (`~31,012 context tokens`). Fuller context-fit and per-task routing metadata is also retained in the run record; the engine emits it as plain event data and does not import UI code.
