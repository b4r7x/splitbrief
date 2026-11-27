# Hook Architecture

> **This document is about React hooks.** It is not the same as the workflow lifecycle hook system (user-declared `pre_task` / `post_task` / `on_complete` / etc. commands fired on engine events). For that, see [`docs/HOOKS-CONFIG.md`](./HOOKS-CONFIG.md). The two concepts share the word "hook" and nothing else.

SPLITBRIEF organizes React hooks by the **scope of consumption**, not by "what kind of hook it is". The same principle that shapes [`docs/STORES-AND-UI.md`](./STORES-AND-UI.md) and [`docs/NO-BARRELS.md`](./NO-BARRELS.md) applies here: put code where its consumers live, avoid flat dumping grounds, avoid fake hooks.

## Principle

> **If a hook is consumed by a single feature → it lives in that feature. If it is consumed across features or is a UI primitive → it lives in `src/hooks/`.**

This is the same rule [bulletproof-react](https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md) applies, and it is a direct consequence of the colocation principle: code that changes together lives together.

## Placement decision

| Situation | Location |
|---|---|
| Hook used by one feature only | `src/features/{feature}/hooks/` |
| Hook used by 2+ features | `src/hooks/` (shared) |
| Hook that is a UI primitive (filterable list, async highlight, fixed-item selector) | `src/hooks/` (shared) |
| Module named `use-*` that has no React dependency (pure function disguised as a hook) | Not a hook. Move to `src/utils/`, `src/core/`, or the feature that owns it. |
| State that needs to cross multiple components or survive unmounts | Not a hook. Use a store (`src/stores/`). See [`STORES-AND-UI.md`](./STORES-AND-UI.md). |

**Single-consumer hooks colocated with their component are acceptable** when the hook's sole job is to decompose that component's internals (e.g. the nav-state hook of the two-column runner picker). They are private implementation details of the component, not part of any public surface.

## Shallow-hook policy

A module deserves the `use-` prefix only when it has at least one of:

- **Real React lifecycle** — uses `useState`, `useEffect`, `useRef`, `useContext`, `useReducer`, `useEffectEvent`, or the equivalent.
- **Multi-consumer abstraction** sharing a non-trivial pattern (e.g. a cancellation contract, a promise-based resolver, a keyboard handler).

Modules that only rename fields, flatten other hooks' return shapes, or carry no React-ness at all are **not hooks**. Convert them to plain functions and put them next to the domain they serve (usually the feature root, `src/utils/`, or `src/core/`).

The single-consumer gate matters too: a hook used by exactly one caller with no React state has zero abstraction power — inline it. Dissolved examples: `use-workflow.ts` (facade flattening three hook returns), `use-workflow-review-input.ts` (75 LOC with zero React lifecycle, replaced by `createReviewInputHandler`).

## Inventory

### Shared (`src/hooks/`)

Cross-feature primitives only. Flat directory — no subfolders, no barrels.

| Hook | Purpose |
|---|---|
| `use-filterable-list.ts` | Filterable, searchable picker state (arrow-nav, filter, selection). Used by every feature-level picker. |
| `use-static-selector.ts` | Fixed-list keyboard selector (no filter). Peer of `use-filterable-list` for simpler cases. |
| `use-key-state.ts` | `useKeyState(initial)` — `[value, set, latest]`: state that every key of one stdin read sees. Ink delivers the keys of one read before React re-renders, so a key handler reads `latest()`, which `set` writes first. Used by the static selector, the confirm approval prompt, the two-column picker columns and the plan card selection. |
| `use-spinner-frame.ts` | `useSpinnerFrame(active)` — the spinner glyph frame, slowed under reduced motion. Used by home, setup, the runner picker and the workflow screen. |
| `use-crew-display-names.ts` | `useCrewDisplayNames(config)` — each seat's display name, re-read when the model cache refreshes. Used by home, Settings, crew, the runner picker and the workflow screen. |
| `use-shared-clock.ts` | `useSharedClock({ active })` — one shared ticking `now` for the workflow build progress block, the at-rest byline's seat wait and Apply clock, the running tool checks, and every session row's age on home and `/sessions`, so no two surfaces sample a different second. `active` is a rule of the clock's own sample, `(now) => boolean`: the frame that takes a surface off the clock reads the same sample as the rule, and that sample stays. |
| `use-feedback-details-key.ts` | `useFeedbackDetailsKey(details, isActive)` — the key that opens a cut notice whole in the Notice details overlay: `ctrl+d`, or `alt+d` while a preparation problem holds `ctrl+d`. Used by the workflow keys and the Home composer. |
| `use-slow-probe-text.ts` | `useProbeActivity()` — the running tool checks and the shared clock, which ticks while a check runs. `useSlowProbeText(provider?)` — the check that has run 10 seconds or more, as its tool or API provider and its check (`{ name: 'OpenCode CLI', check: 'sign-in 12s' }`, `{ name: 'Ollama', check: 'model list 12s' }`), or null. With a provider id it reads that provider's checks only; the local-server form passes the provider it checks. `fitCheckingRow` cuts the name first on a short row. Used by home, the workflow footer (in preparation and while a live run checks its API seat), the crew step, the first-run tool list and the local-server form. |

App-wide keyboard dispatch (`useAppKeys`) lives in the `src/app/` shell rather than under `src/hooks/`. App-wide mouse dispatch (`useAppMouse`) lives next to it. These bind to app-shell concerns (`useApp().exit`, the global router, overlay stack, lifecycle abort, and terminal mouse subscription) and are composed once by the composition root, so they sit next to the shell they serve.

### Feature-scoped (`src/features/{feature}/hooks/`)

Hooks whose sole consumer is inside one feature folder. Example from `features/workflow/hooks/`:

| Hook | Purpose |
|---|---|
| `use-run-loop.ts` | Engine lifecycle: starts and aborts the run loop (`runTuiWorkflow` in `run-loop/start.ts`: `runWorkflow` and the recovery loop between turns), hands the run at rest to the screen, and keeps the process-registry stop watcher. |
| `use-run-continue.ts` | How the run is re-entered: the state and steer its next turn starts from, and the `continueRun` call behind `/resume` and a typed correction. |
| `use-input-mode.ts` | Promise-based modal input (normal/review/question). |
| `use-review-content.ts` | Async file read via `AbortController`-cancelled `fs.readFile` + line-count sync to `reviewStore`. |
| `use-mouse-scroll.ts` | Workflow-owned mouse-wheel handlers for conversation/review scroll. App-level dispatch decides when workflow may receive wheel events. |
| `use-mouse-pointer.ts` | Workflow-owned hit testing for rail, brief, and conversation rows. App-level dispatch owns overlays, non-workflow screens, and prompt gating. |
| `use-rail-cells.ts` | The cells the header rail paints, so the header and the screen fit a seat line to the same room. |
| `use-halt-ran-on.ts` | `useHaltRanOn()` — the seat the halted call ran on, read from the run's seat record once per halt, so the header names a reset only beside that seat. |
| `use-keys.ts` | Workflow-only keyboard: conversation/review scroll and diff/activity expansion. Mounted only when `screen === 'workflow'`. |
| `workflow-screen/use-model.ts` | `useWorkflowScreen()` and `WorkflowScreenDeps` — the screen model the page `app/screens/workflow.tsx` reads. |
| `workflow-screen/use-inline-edit.ts` | `useWorkflowInlineEdit()` — the external-edit handoff: consumes the Ctrl+O request and runs the review-parser handoff. |
| `workflow-screen/use-panels.ts` | `usePanelFocus(key, open)` — whether the result menu, the recovery menu, the plan card or the protected-write prompt holds the keys. A panel takes them when it opens, unless the composer holds a draft. `open` says that the panel exists, painted or not, so a plan card below an overlay keeps its focus. `usePanels()` holds the focus of the recovery menu, the result menu and the gate, and the confirm step of the result menu. `usePanelKeys()` decides which panel reads the keys, and what the footer does with a submission, an empty `⏎` and Tab. |
| `workflow-screen/use-review-selection.ts` | `useReviewSelection()` — the plan card: the row it selects, whether it holds the keys, and the row that a draft in the composer points at. |
| `workflow-screen/use-question-answer.ts` | `useQuestionAnswer()` — the planner's round of questions: whether its panel is open, and what its rows send. |
| `workflow-screen/use-at-rest-byline.ts` | `useAtRestByline()` — the label of the rule above the composer, the byline of a run at rest or in Apply with its seat wait and Apply clock, and the key legend. |

## Pure helpers that are not hooks

Some files live under a feature because they are the feature's domain logic, even if they carry no React state. Keep them out of `hooks/` subfolders — they do not deserve the `use-` prefix.

Example, `src/features/workflow/`:

| File | Purpose |
|---|---|
| `run-requests/registry.ts` | Engine↔UI bridge. Module-scoped handler registry and the state of the run requests; the other `run-requests/` files read and write that state through its functions. |
| `keyboard.ts` | Pure keyboard-action dispatchers (workflow-scope). |
| `layout/scroll-window.ts` | Computes the scroll limits and visible rows from the transcript and viewport heights. |

Tests live next to each file, such as `layout/scroll-window.test.ts` and `usage/rows.test.ts`.

## Consumption patterns

### Read stores, don't wrap them

```ts
// ✅ Good — component reads directly from stores
import { configStore } from '../../stores/project/config.js';
const config = configStore.useConfig();
```

```ts
// ❌ Bad — thin wrapper hook adding nothing
export function useConfig() { return configStore.useConfig(); }
```

See [`STORES-AND-UI.md`](./STORES-AND-UI.md#reading-and-writing-stores) for how components read a store with `store.use()`.

### Use `useStores(...)` for multi-store flat reads

```ts
import { useStores } from '../stores/use-many.js';

const [{ screen }, { active }, { cols }] = useStores(routerStore, overlayStore, terminalSizeStore);
```

### Prefer composition over inheritance of behaviors

When a hook would wrap another hook and add only trivial logic, inline instead. `use-settings-list` existed as a wrapper over `use-filterable-list` that added one space-bar toggle — removed during restructure because the wrapper carried more indirection cost than reuse benefit.

## Anti-patterns

| Don't | Why |
|---|---|
| Create `src/hooks/{feature}/` subfolders | That is a feature. Move the hook to `src/features/{feature}/hooks/`. |
| Put pure functions under `src/hooks/` | The `use-` prefix is a promise — if it has no React lifecycle, it is not a hook. |
| Wrap a store's `.use()` in a single-call hook | Consumers should call the store directly. |
| Wrap another hook in a thin hook that adds ≤5 lines | Inline. If the wrapper carries only one transformation, it is not earning its keep. |
| Write tests that assert "hook calls `useState` internally" | Tests should assert observable behavior. Internal hook calls are implementation details. See [`test-behavior-not-implementation`](https://github.com/b4r7x/splitbrief/blob/main/CLAUDE.md). |
| Create a `use-*` hook to hold state that should cross components | Use a store. Hooks for per-component or per-subtree lifecycle; stores for cross-tree shared state. |
| Add a barrel (an `index.ts` in `hooks/`) | Forbidden project-wide. See [`NO-BARRELS.md`](./NO-BARRELS.md). |

## Rules of thumb

1. **Trivial hooks do not need direct tests.** A 20-LOC hook with no branching that wraps an Ink API is covered transitively through its consumer's integration test. Writing a direct test for it asserts implementation.
2. **Behavior lives in the hook, not the pure helper.** If you split a hook into `use-foo.ts` + `foo-helpers.ts`, the hook orchestrates, the helpers stay pure. Test the pure helpers directly; test the hook at the behavior level.
3. **Hooks do not import from other features.** `features/home/hooks/*` must not import from `features/workflow/*`. Cross-feature needs go through a shared hook in `src/hooks/` or a store.
4. **One `useInput` per concern.** Splitting `use-global-keys` into `useAppKeys` (now in the `src/app/` shell) + `use-keys` was a direct application of this: global keybindings stay always-on, workflow keybindings mount conditionally under `screen === 'workflow'`. Mouse follows the same boundary: `useAppMouse` in the app shell owns the terminal subscription and global dispatch, while workflow hit testing stays under `features/workflow/hooks/use-mouse-*`.
5. **Prefer `AbortController` over ad-hoc `cancelled` flags for async cancellation.** When a hook races a promise against unmount, use `new AbortController()` + `controller.signal` and return `() => controller.abort()` from the effect. Node's `fs.readFile`, `fetch`, and most async APIs accept `{ signal }` natively. Closure booleans (`let cancelled = false`) work but signal the wrong intent — `AbortController.abort()` is self-documenting and the Node-native SOTA. Canonical example: `use-review-content.ts`.

## Design decisions

**Why not a deep taxonomy inside `src/hooks/`?**
Once the shared directory only contains hooks used across ≥2 features, it stays small. A taxonomy over so few files is pure ceremony.

**Why keep `use-filterable-list` shared when it powers feature-level pickers?**
It is a keyboard/filter primitive, not a business hook. Every feature picker composes it — the primitive has its own lifecycle independent of any feature.

**Why split `use-global-keys` into `useAppKeys` + `use-keys`?**
Three reasons: (1) `use-keys` reads from workflow-scoped stores (`conversationScrollStore`, `reviewStore`, `lifecycleStore`) and belongs in the workflow feature; (2) mounting the workflow listeners only on the workflow screen eliminates edge cases where a workflow chord fires on the home screen; (3) feature-local keyboard logic is discoverable from the feature folder, not from a 130-LOC shared hook with 9 store dependencies. `useAppKeys` lives in `src/app/`, next to the shell it serves (exit, overlay stack, lifecycle abort).

**Why not put `keyboard.ts` under `features/workflow/hooks/`?**
It is a pure function, not a hook. Hooks imply React lifecycle. Keeping pure helpers at the feature root (`features/workflow/keyboard.ts`) signals "this is feature logic, consumable by both React and non-React code".

## References

- [`STRUCTURE.md`](./STRUCTURE.md) — companion doc on folder organization; defines the feature layout this hook doc lives inside.
- [`STORES-AND-UI.md`](./STORES-AND-UI.md) — companion doc on state architecture; the same colocation principle motivates both.
- [`NO-BARRELS.md`](./NO-BARRELS.md) — no `index.ts` re-exporters anywhere in `src/` except where the file is the real implementation.
- [bulletproof-react — project structure](https://github.com/alan2207/bulletproof-react/blob/master/docs/project-structure.md) — source of the "shared vs feature-scoped" rule.
- [React docs — Reusing Logic with Custom Hooks](https://react.dev/learn/reusing-logic-with-custom-hooks) — official guidance on when to extract.
