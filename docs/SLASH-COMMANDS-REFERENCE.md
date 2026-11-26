# Slash Commands Reference

Use these commands in the SPLITBRIEF app.

## Commands

Type `/` to show commands you can use. Press Tab to complete a command or Enter to run it. If you enter an unknown name, SPLITBRIEF suggests a similar one.

| Command | Screens | Purpose | Example |
|---|---|---|---|
| `/activity` | Workflow | Expand or collapse the last activity group. | `/activity` |
| `/copy` | Workflow | Copy the latest assistant message or the planner command. | `/copy message` |
| `/crew` | All | Choose a tool and model for a seat. | `/crew build` |
| `/end` | Workflow | Close the run and keep unapplied work. If BUILD is still working on a brief, the changes of its current attempt go back. | `/end` |
| `/help` | All | Show commands and shortcuts for this screen. | `/help` |
| `/home` | Workflow | Go home. If this terminal drives the run, it stops the run first. | `/home` |
| `/image` | Home, Workflow | Attach, list or remove images. | `/image ./screenshots/bug.png` |
| `/palette` | All | Search available commands and actions. | `/palette` |
| [`/queue`](#queue-clear) | Workflow | Show or clear undelivered messages. | `/queue clear` |
| `/quit` | All | Stop active work, save the run and exit. | `/quit` |
| `/refresh` | All | Check for installed tools and models again. | `/refresh` |
| `/resume` | Home, Workflow | Open Sessions from Home, or continue a saved run. | `/resume` |
| `/run` | Workflow | Apply, discard, accept or undo run changes. | `/run accept` |
| `/scroll` | Workflow | Scroll the conversation. | `/scroll bottom` |
| `/sessions` | All | Browse saved runs. | `/sessions` |
| `/settings` | All | Edit crew and workflow settings. | `/settings` |
| `/sidebar` | Workflow | Show or hide the workflow sidebar. | `/sidebar` |
| `/skills` | All | Select skills for the run. | `/skills testing-standards` |
| `/steer` | Workflow | Send a correction now. If a call is active, SPLITBRIEF stops it first. | `/steer Add the missing check.` |
| `/stop` | Workflow | Open Stop options. | `/stop` |
| `/tasks` | Workflow | Open the brief list. | `/tasks` |

## Command details

### `/crew [plan|build|review]`

Use `/crew` to open Crew. Add `plan`, `build` or `review` to open the picker for that seat. A saved seat takes over at the next safe point described in the picker. To set a fallback, open Settings › Fallback.

### `/skills`

Use `/skills` to open the picker. Add one or more skill IDs to toggle them. A new run saves its skill selection when it starts. When you continue, the run uses the saved selection unless you pass `--skills`.

For Claude Code, Codex, OpenCode, Cursor, Command Code, and Antigravity, SPLITBRIEF points the seat to `AGENTS.md` when a readable workspace copy matches the selected root instructions. Other seats receive the selected instructions if they fit in the remaining skill budget. The same applies when the workspace file is unavailable or differs.

### `/queue [clear]`

`/queue` shows the byline summary of undelivered messages. `/queue clear` reports the number removed. Messages a seat already received remain in the run history.

### `/run accept|reject`

Use `/run accept` when a run is ready to apply. Use `/run accept confirm` to apply an isolated run you accepted as is. Use `/run reject confirm` to discard an isolated result or undo a completed Apply when the backup is available. See [Apply, discard and undo](./FEATURES.md#apply-discard-and-undo).

### `/quit`

Press `Ctrl+Q` or run `/quit` to stop, save and exit. If a stop is in progress, the byline keeps the current stop message. It shows `Waiting for processes to exit`, then `Finishing cleanup and saving`. SPLITBRIEF exits when the run is parked or ended. If cleanup fails, SPLITBRIEF stays open and shows `/stop to retry`.

### `/copy [message|command]`

Use `/copy` or `/copy message` to copy the latest assistant message. Use `/copy command` to copy the configured planner command.

### `/image <path>|list|remove`

Use `/image ./screenshots/bug.png` to attach an image. Use `/image list` to see attachments. Run `/image remove 1` to remove the first attachment, or pass its ID. See [Image attachments](./FEATURES.md#image-attachments) for input support.

### `/steer <text>`

Use `/steer Add the missing check.` to send a correction. During a call, SPLITBRIEF stops the call and resumes it with your correction. At the plan card or a question, the text goes to the existing prompt.

<a id="activity"></a>

<a id="end"></a>

<a id="help"></a>

<a id="home"></a>

<a id="palette"></a>

<a id="refresh"></a>

<a id="resume"></a>

<a id="scroll"></a>

<a id="sessions"></a>

<a id="settings"></a>

<a id="sidebar"></a>

<a id="stop"></a>

<a id="tasks"></a>

<a id="scroll-topbottompage-uppage-down"></a>

## Keyboard shortcuts

Most slash commands have no dedicated keybinding — open the command palette with `Ctrl+P` and type. The keys below are bound directly in the input handlers and run without going through the slash dispatcher.

### Global (any screen)

| Key | Action |
|---|---|
| `Ctrl+P` | Open command palette |
| `Ctrl+/` | Open help overlay (sent as control character `\x1f`) |
| `Ctrl+,` | Open settings overlay |
| `Ctrl+Q` | Stop the run safely, save the session, exit |
| `Ctrl+C` | Stop live work, clear the focused draft on Home or in a run at rest, or confirm quit. During stopping or Apply, press once to quit when it finishes |
| `Esc` | Open the stop menu (live workflow); on an open planner question, close the question panel first; a second Escape stops now; once the run is stopping or parked, the next Escape goes home; go home on a run at rest; while this window's Apply writes, go home once Apply finishes; otherwise close the topmost overlay |

In a focused text field, `Ctrl+K` deletes from the caret to the end of the current line. It keeps the line break and the next line.

On Home or in a run at rest, the first `Ctrl+C` clears your draft when the composer has the keys. This includes text, attached images, and folded pastes. A first press on an empty composer shows `Press ctrl+c again to quit`. The first press also arms quit in Setup or while a panel has the keys. Press again within two seconds to quit after cleanup and saving. Typing or completing a paste cancels the confirmation.

On a live run, the first press performs **Stop now** and shows the same quit confirmation. It aborts the active call, including a retry, consult, or per-task review. It starts no new brief and parks the run with any partial changes. A press during stopping requests quit after cleanup and saving. While this window applies changes, the first press requests quit after Apply finishes.

`Esc` during a live workflow opens the **Stop options** menu immediately above the composer, with or without a draft. The transcript stays visible and updates. `↑↓` selects, `Enter` executes, a second `Esc` performs resumable **Stop now**, and `Tab` dismisses. Once the run is stopping or parked, the next `Esc` goes home after cleanup and saving, so a fast `esc esc esc` stops the run and leaves it. **End run** stays an explicit selection. The pause row appears while a brief is running and becomes **Keep running** when a pause is pending. The title line names only what stays: `Changes and draft stay.` while the run has changes and the composer holds a draft, `Changes stay.` with changes only, `Draft stays.` with a draft only, and nothing when the run keeps nothing; every row shows its consequence in full. Without a draft, the way home reads `return home; keep the run` and Resume reads `continue this run`. `Ctrl+C` remains immediate Stop now. Completion, editor and permission dialogs retain their own Escape handling, and so does a comment typed on the plan card: the first `Esc` clears it and returns the keys to the card rows. An open planner question panel takes the first `Esc` too: the panel closes, and the composer takes your reply as the answer to the round. The next `Esc` opens the menu. On an inactive run, Escape goes home, draft or no draft. While this window's Apply writes to your checkout, live or at rest, Escape opens no menu and stops nothing: it goes home once Apply finishes, and the byline reads `Returns home when Apply finishes`. `Ctrl+C` then queues the quit behind Apply in the same way.

### Home screen only

| Key | Action |
|---|---|
| `Ctrl+S` | Rescan skill sources and open the skills overlay |
| `Ctrl+R` | Focus the recent sessions list |
| `Enter` | Retry when preparation blocks or fails |
| `Ctrl+D` | Open details when preparation blocks or fails |
| `Esc` | Dismiss a preparation notice |

### Workflow screen

Conversation keys take effect only when no overlay is open and the input mode is `normal`.

macOS terminals do not always forward physical `PageUp`, `PageDown`, `Home`, or `End` without an `Fn` layer. In normal workflow input, the composer owns text-editing chords such as `Ctrl+B`, `Ctrl+E`, and `Ctrl+F`, so `/scroll` is the reliable command path for conversation paging.

| Key | Action |
|---|---|
| `Enter` with text | Queue a message for the active stage's seat while the run is live |
| `ctrl+enter` with text (extended keys) | The same as `/steer <text>`: stop now and continue with the text; over a waiting plan card, request changes with the text (also with `approve`, which `Enter` takes as the approval), over a waiting planner question, answer the round with the text, and over a waiting recovery panel, send the text as the typed correction, as `Enter` does; a refusal shows its reason and keeps the text in the composer |
| `Ctrl+D` | Open preparation details when Continue blocks or fails. Otherwise, show or hide the details of the latest conversation row that has them |
| `Enter` | Retry when Continue blocks or fails |
| `Esc` | Open the stop menu while a run is live; go home once the run is stopping or parked, and on a run at rest |
| `Shift+↑` | Scroll conversation up by one line |
| `Shift+↓` | Scroll conversation down by one line |
| `PageUp` | Scroll conversation up by one page |
| `PageDown` | Scroll conversation down by one page |
| `Home` | Jump to top of conversation |
| `End` | Jump to bottom of conversation |
| `/scroll top` | Command path to jump to top of conversation |
| `/scroll bottom` | Jump to the newest rows and follow new output |
| `/scroll page-up` | Move up one screenful, with one row of overlap where possible |
| `/scroll page-down` | Move down one screenful, with one row of overlap where possible |
| `Ctrl+O` | Expand or collapse the last folded rows |
| `/activity` | Expand or collapse the last folded rows |

### Review pane (workflow screen, when a file is open)

When the review pane has a `filePath` set (the plan card's `plan.md`), these keys scroll the review content instead of the conversation. They are handled before the conversation-scroll path:

| Key | Action |
|---|---|
| `Shift+↑` | Scroll review pane up one line |
| `Shift+↓` | Scroll review pane down one line |
| `PageUp` | Scroll review pane up by one page |
| `PageDown` | Scroll review pane down by one page |
| `Ctrl+B` | Fallback scroll review pane up by one page |
| `Ctrl+F` | Fallback scroll review pane down by one page |
| `Home` | Jump to top of review pane |
| `End` | Jump to bottom of review pane |

### The plan card

While the plan card waits, `↑`/`↓` move the cursor over its rows and a bare `⏎` takes the highlighted row. The rows carry no letter keys, because the composer holds the keyboard: a letter is text, and a word settles the card only when it is sent with `⏎`. While you type, the highlight moves to the row that ⏎ takes for the text, and the legend reads `⏎ confirm · esc back`: `e` highlights **Edit plan.json**, `approve` highlights **Approve plan and start the build**, and `q` highlights **End run**. Any other text highlights **Request changes**, and the legend reads `⏎ send · esc back`. Any typed text that is not one of the words below is a correction, so a sentence that opens with `q` or `y` never ends or approves the run.

| Typed | Action |
|---|---|
| `approve` / `y` / `yes` / `ok` / `lgtm` / `continue` | Approve the plan |
| `c` / `comment` | Open an empty change request: the next text you send is the correction, whatever word it starts with |
| any other text, `comment <text>` / `revise <text>` | Request changes: the planning session answers the correction with a new plan, and the card shows again |
| `Ctrl+E` / `e` / `edit` / `edit-file` | Open `plan.json` in the in-app editor |
| `end-run` / `end` / `q` / `quit` / `reject` / `no` | End the run |

### Inline editor (`plan.json`)

Press `Ctrl+E` at the plan card to open `plan.json`. Use these shortcuts while the editor is open.

| Key | Action |
|---|---|
| `Enter` / `Ctrl+J` | Insert a newline (Enter never commits) |
| `Ctrl+S` | Save |
| `Esc` | Cancel (discard, close the editor) |
| `Ctrl+O` | Open `plan.json` in the external editor (pre-saves the buffer, CAS-guarded); saving there settles the plan card with the edit |
| `Alt+C` / `Ctrl+Y` | Copy selection |
| `Alt+X` / `Ctrl+X` | Cut selection |
| `Alt+A` | Select all |
| `Ctrl+Z` / `Ctrl+Shift+Z` | Undo / redo |
| `←` / `→` | Move caret one grapheme (collapses selection) |
| `Shift+←` / `Shift+→` | Extend selection by one grapheme |
| `Alt+←/→` or `Ctrl+←/→` | Move by word (add `Shift` to select) |
| `↑` / `↓` | Move caret by visual row |
| `Home` / `End` | Move to start / end of the current visual row |
| `Ctrl+Home` / `Ctrl+End` | Move to start / end of the document |
| `PageUp` / `PageDown` | Move by one viewport page |
| `Backspace` / `Delete` | Delete one grapheme (add `Ctrl`/`Alt` to delete a word) |

`Shift` combined with any motion (`←/→`, word, `Home`/`End`, `Ctrl+Home`/`Ctrl+End`, `PageUp`/`PageDown`) extends the selection; the same motion without `Shift` collapses it. `Ctrl+C` is **never** mapped to copy, cut, or select-all — it keeps its stop / exit semantics (copy is `Alt+C` or `Ctrl+Y`), so the editor cannot swallow the stop chord. `Home`, `End`, `PageUp`, and `PageDown` are recaptured as editor motions while the exclusive overlay is open rather than being surrendered to the conversation transcript.

When you press `Ctrl+O` to open the external editor, SPLITBRIEF checks `VISUAL` before `EDITOR`.

### A run at rest

The workflow screen is also the run's home at rest. An open run takes a correction; bare Enter continues it. A ready run uses [the result menu](./FEATURES.md#run-result-menu), with Tab switching focus. Its composer takes slash commands; a `/` typed while the menu holds the keys moves to the composer. The same holds for a halt menu, the stop menu and a planner question. A closed run also takes slash commands; bare Enter goes home. Escape leaves a run at rest for home without opening the stop menu.

---

## Stop and quit with Ctrl+C

| Key | Description | Screen |
|---|---|---|
| `ctrl+c` | Stop live work. At rest, clear the draft before pressing twice to quit. | workflow |
| `ctrl+c` | Clear the draft. Press twice on an empty prompt to quit. | home |
| `ctrl+c` | Press twice to quit | setup |

## See also

- [`FEATURES.md`](./FEATURES.md#slash-commands-palette) — the shorter overview document, useful as a quick refresher.
- [Run guide](./FEATURES.md) — workflow phases, the planning session, and the plan card.
- [Mental model](./MENTAL-MODEL.md#glossary) — shared vocabulary (phase, queue, run status, stop reason, step, etc.).
