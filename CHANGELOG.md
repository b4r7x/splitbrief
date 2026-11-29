# Changelog

## [Unreleased]

### Added

- CI can use `--allow-protected-writes` to approve the exact protected writes listed on the plan. Unconfirmed protected writes still halt the run.

### Changed

- Recovery lists replacement tools found on PATH and shows their last known readiness. The panel and headless output show when a tool still needs a check.
- The quickstart now starts with one command. The guides explain current plan approval, checks and recovery.
- Ctrl+P opens Commands. Ctrl+K deletes from the caret to the end of the current line.
- Use `/queue` to read the queue summary, including when you pick it from the command palette. Type `/queue clear` or select `clear` to remove pending messages.
- Older configs with `approval.allowed_paths` or `approval.allowedPaths` load with a notice to remove the key. Protected writes still require confirmation.
- When a run has a session, JSON output from start, resume and continue gives its ID on the first line and the command outcome on the last line.
- Headless runs use the planner's default answers during planning. JSON output shows each question and its chosen answer.
- Setup, Settings, recovery, local server setup and the tool picker use the same readiness labels, including "Needs sign-in." Setup and recovery agree with the picker on sign-in status when OpenCode or Kilo Code has a saved model list.
- Review packets count validation results for the current plan and list BUILD routes in the order the brief outcomes were recorded. They keep the route for briefs skipped after BUILD ran and explain why a route was refused.
- The transcript shows each plan’s goal, brief count, criteria count and file links together. Older runs show one link for each planning document.
- Menu shortcuts stay visible while you type. Command lists align names and descriptions. Overlays keep their full height as you filter. Lists use the available rows before showing a scroll indicator. Command suggestions and confirmation panels span the full width of the input. Page Up and Page Down reveal the rest of a long confirmation.
- Messages are centered above the input. They now look the same on Home, on the run screen, in Settings, in Setup and in the tool picker: a small box in the colour of the message, with ✗ for a failure and ⚠ for a refusal or a step you need to take. A long message drops the box for coloured edges before it is cut.
- A long path in a message keeps its first folder and its file name instead of breaking in the middle of a folder name.
- "Tool check failed" and "Tools not checked" now show as that message above the input on Home, at every terminal size. While the first check runs, Home shows only "Checking your tools…" in a small box.
- On a small terminal Home shows a one-row `splitbrief` heading where the logo does not fit, and the Recent sessions list uses it when that shows more sessions.
- `start`, `spec`, `resume`, and `continue` show shorter lists of runner options in help.
- Set API call Timeout and Compaction format in your project configuration.
- `/sidebar` no longer shows a "Sidebar shown" or "Sidebar hidden" message, and `/tasks` no longer shows "Brief list shown". The key hints above the input stay in place.

### Fixed

- The skills' `wait-attempt.sh --deadline` now stops the implementer and its child processes on Linux systems where `/bin/sh` is dash.
- In recovery, a replacement tool that is ready now reads "Ready" in the panel and in headless text, also next to the time of an old check. A declared fallback that cannot take over reads "automatic switch blocked" with its reason, such as "(Unavailable)" or "(Needs sign-in)".
- On Home, a message cut to fit above the input names the key that shows all of it and says how many lines it hides, as on the run screen. In Setup, the cut notice of a start that cannot go on keeps `ctrl+d details`, the key that shows all of it.
- The command palette, the slash and `@` lists, Settings and Sessions show `↑↓ select` only when the list holds more than one row. The slash and `@` lists show whole entries: a long description is no longer cut at the edge of the list, and the `↑` and `↓` counts include every entry out of view.
- Recent sessions on Home shows `↑↓ select` only when the list holds more than one row. When the filter leaves no row, Recent sessions, Sessions and the slash list no longer offer `⏎ open`, `y copy` or `tab fill`.
- A framed notice in Settings or Setup now shows the panel colour behind its frame. Before, the terminal colour showed around the frame.
- The custom model input of the crew picker now shows the panel colour behind its frame. Before, a dark ring showed between the frame and the panel.
- In the crew picker, the key hints on the Tools list now say `⏎ models` when Enter moves to the model list, also when both lists show side by side. Before, they said `⏎ confirm`. When Enter does nothing, as on a tool with no model to choose or after a filter that matches no tool, the hints name no Enter key.
- On a short terminal, Home keeps the model names of your crew when a message or a long draft shows above the input and no recent sessions show. Before, the crew line changed to the tool names while empty rows stayed under it.
- While the first tool check runs in a project with no runs, Home keeps the "Checking your tools…" box above a long draft or a message wherever the box fits. Before, the box changed to a line above the input and empty rows stayed in its place.
- After End run closes a running run, the Session options menu stays open until you choose an action or close it. Before, it could flash and close, and the next key went to the composer.
- When a run closes, the "Queued for …" notice of a message it did not read goes away, as the message then reads "Not delivered". The Session options of a closed run say "Changes stay." only when the run summary names kept changes. A stop menu with one action no longer shows the ↑↓ key. When End run stops a brief attempt that is still running, the run summary and the close messages no longer name the files that End run put back, and the End run action in the Stop options no longer promises to keep them.
- Right after a brief starts, before BUILD works on it, the Stop options no longer say "Changes stay." and no longer promise that Stop now and End run keep changes when the run has none yet. They do say so when an earlier attempt left files, also after the planner rewrote or split the brief, or after a continue. End run promises to keep changes only when files stay after it puts the current attempt back. After Stop now, the kept changes also name the files of the attempts before a rewrite or a split.
- While a brief's checks run, its `pre_escalation` hook runs or the brief waits for the consult answer, the Stop options no longer say "Changes stay." when no file of the brief changed. Stop now and End run then no longer promise to keep changes. They still say so when a BUILD call of the brief, the checks after it, the checks that the planner runs again for it or its `pre_validation` hook changed a file that stays.
- Short menus keep the selected action and its full description together. Stop and result menus keep scroll marks in view. The stop menu shows the full pause action at 60 columns.
- A confirmation panel in a short or narrow terminal keeps its warning, such as "Destructive action:", in view whenever a key can confirm, also in the reason step and after Page Up or Page Down. In a panel of one row, a narrow terminal shortens the warning to its first words. A panel with no room for the Confirm row and the whole first word of the warning shows no option row, and neither y nor ⏎ confirms until the terminal grows; Esc, x and n still deny. When the panel cannot show "this cannot be undone", the file name or the other facts, a mark names the Page Up or Page Down key that pages through them, also while you type a reason and while the composer holds the keys. In a panel of one row, each page shows whole beside every option.
- Recovery panels wrap long headlines and keep the question visible while you scroll through actions. Page Up and Page Down reveal the rest of the summary, including while you type a correction. A one-row panel shows the key to read its summary.
- Short recovery panels use the space above the composer for more of the question.
- On a short recovery panel, the halt reason stays whole above the planner's questions, and the `…` mark for the hidden rows sits where the shown rows stop, not in the middle of the questions.
- Recovery paging hints show the directions available on the current page. Short panels keep the paging hint visible and point toward the rest of the actions.
- The seat picker keeps tool names whole when it can switch to one pane. The command palette shows the `/copy` targets once.
- In two panes, the seat picker names only the arrow key that moves to the other column: `→ models` in the tool list and `← tools` in the model list. A model name beside its description is cut between words, not inside a word.
- When you reopen a run, Pending includes unstarted briefs after a stop before the next brief or task review. It also includes briefs that need to run again after a partial rejection.
- An interrupted review shows the time it ran before the interruption, even when you reopen the session later.
- Help shows complete scroll shortcuts on narrow terminals and scrolls on every arrow press until the end.
- Help, notice and tool-check details, the review document, confirmation panels, planner questions and the closed-run legend show only the scroll keys that move the view from where it is. When everything fits, no scroll key shows. The review document names no scroll key while the stop options are open. Help spells the transcript scroll keys `shift+↑↓`, as the legends do.
- Shortcut labels use lowercase key names. Help, command lists, recovery and result menus, and send notices show shortcuts available with the current focus and terminal size.
- Crew rows keep the same model names across screens. Narrow rows can show the tool names.
- Recovery shows OpenCode and Kilo Code fallbacks as ready when the tool serves the configured model's provider.
- `doctor` and `start` accept automatic OpenCode and Kilo Code seats when the tool is signed in or serves its selected model's provider. When the tool lacks both sign-in and a selected model, both commands ask you to choose a model. For a seat without sign-in that uses a model ID such as `llama3`, both commands ask for an ID that includes the provider.
- Setup asks you to choose a model for an automatic OpenCode or Kilo Code seat when the tool has no selected model and no sign-in.
- In a narrow terminal, the reason under the selected ready-made crew in Setup stays on one row and no longer cuts off a word. A long reason keeps what each tool needs and shortens the tool names, for example "Claude Code CLI, +1 more · Needs sign-in".
- Long run notices mark how much text remains and show the shortcut to read it.
- Apply as is wraps findings and checks under their text, with page keys when they exceed the confirmation.
- After you choose to go home while Apply writes, the composer no longer offers ⏎ for home, as another ⏎ changes nothing.
- Shortcuts and run actions stay readable in narrow terminals. The queued count leaves room for the full Enter action.
- First start applies effort flags to detected PLAN and REVIEW tools. When you edit the saved config, reload keeps the command's overrides and compatible settings the command leaves unset. A command can set only a model, effort or Prompt budget for a seat. Then a tool that you pick for that seat in the crew picker, or any change that you make to that seat in the file, stays, and the setting applies to it.
- The crew picker saves another tool for a seat while the command sets a model or effort for that seat. The config file gets the tool and model you picked.
- When the command sets a seat's tool, command or model, you can change the seat's effort or Prompt budget in the crew picker or Settings. The config file then gets only that change, on its own runner for the seat.
- The crew picker's save line names the seat the config file holds after the save. When the command gives the session another tool for that seat, the line also names the tool the session keeps.
- When REVIEW is None in the config file and the command sets a REVIEW tool, an effort or Prompt budget change for REVIEW applies to the session and tells you to pick a tool for REVIEW to save it, instead of failing with a raw error.
- A message sent while a `pre_task` hook holds the next brief, also a brief that the planner rewrote or that Try again or a resume runs again, says in its row and in the composer that BUILD reads it when the brief's call starts. This also holds while Continue prepares a new call after a stop or an unexpected exit during BUILD. With a task review after each brief, the row, the composer, the send notice and the queued count name the same seat: REVIEW from the moment the review is due, BUILD once it passed or was skipped with a note. A seat saved just before the final review passes no longer leaves its "changes at the next review" notice on the closed run.
- Recovery keeps tools marked not ready available for manual selection and recommends another action.
- Seat recovery detects sign-in refusals in long tool output and gives them priority over quota warnings. It records one final error for each failed call and shows the tool's diagnostic in error hints and seat halts.
- Seat recovery uses quota reset times and retry delays from API providers and shell tools. It ignores unrelated errors, prompt examples echoed by a tool, and error text in recorded tool arguments.
- Crew and Settings changes that conflict with the current command leave the config file untouched. Start, continue, and resume report invalid or missing option values as JSON errors in JSON mode.
- Continuing an interrupted fallback keeps the run paused and explains the config change if you remove or disable REVIEW or remove or rename the BUILD profile.
- Sign-in errors quote a short excerpt in the transcript. JSON output keeps the full diagnostic.
- The run log records the exit code and diagnostic when a configured BUILD command exits nonzero with a recognized sign-in refusal or usage limit.
- `continue` honors seat selection flags during fallback recovery. Choosing the halted runner retries it without recording a seat switch. Automatic switches keep the halted runner as the next fallback when it is a CLI runner.
- Base checks finish before briefs start, so checks can reuse the same local port.
- Headless runs continue automatic seat recovery while halt hooks run, then wait for halt and error hooks before exiting.
- Readiness explains when a seat reaches its total time limit before or at the same time as its idle limit. Warnings show sub-second limits in milliseconds, and `doctor --json` and `start --json` include both exact limits in milliseconds.
- The halt panel wraps planner failure and quota headlines, keeps action names readable, and shows the full PLAN and REVIEW failure headline with the attempt count at 80 columns.
- The Skip brief warning takes less space on short terminals, leaving more room for the brief's files below a long question.
- Apply honors reviewed deletions when a Git-ignored file replaces the deleted files' folder.
- Final review includes files deleted when a folder becomes a file. Apply continues if your checkout already holds the same replacement, and Undo Apply lists conflicts under folders you replaced with files or circular symlinks.
- Native CLI seats keep the tool’s final answer. Remove output format settings and flags for these seats. `start --json` reports format refusals as JSON errors.
- The mouse wheel moves one transcript row at a time as new output arrives. Open Help updates when transcript details become available.
- Stopping a configured `stream-json` runner keeps the command or file target in saved activity when the runner has sent its full input.
- PLAN keeps queued instructions and screenshots through clarifications, plan repairs, restarts, and retries, including when you reopen older runs. Clearing a queued screenshot before delivery keeps it out of later calls. If a screenshot goes missing, PLAN names it and continues with the text and any readable images. REVIEW retries keep your instructions and label screenshots and renders in the order the reviewer receives them.
- BUILD and REVIEW keep your message and the screenshots they already read, even if the originals are moved or deleted. They name screenshots that could not be read. The BUILD transcript counts screenshot paths sent to a text-only seat, including after you continue a run. SPLITBRIEF removes unused screenshot copies when it exits cleanly, including in headless mode.
- After you force-quit during a Command Code review, SPLITBRIEF can remove leftover screenshot copies when a later run exits cleanly.
- Hook approval follows the executable found on PATH and stops if SPLITBRIEF cannot verify its path. It names and refuses symlinks into or within the checkout, including paths under folders such as `..tools`.
- Approved external runners can use paths with spaces.
- Continuing an interrupted PLAN, BUILD, or REVIEW call without a new instruction keeps your earlier instruction and its attachments.
- The BUILD byline clears the elapsed time between briefs and starts a new timer for the next brief. Planner consults show their own elapsed time.
- The fallback picker keeps the check mark on the saved choice while you browse another tool's models.
- Unchanged workflow hooks keep their existing approval.
- Open transcript folds stay open when earlier rows leave the log. Streamed input shows at most one activity update per tool use.
- Parallel Claude Code tools keep their own targets. Older runs show the latest tool details among the newest activity rows. Long activity batches use less memory.
- Tool updates stay in the order they arrived when a warning splits the activity into groups.
- Pressing Enter as a planner question opens sends your draft as the answer to that question.
- Pressing Enter as the plan card opens sends your draft as a change request. A draft containing only `approve` approves the plan.
- Prompt history recalls older prompts and backs up the original file before updating it. Clipboard cleanup keeps earlier images while a history backup exists and removes later discards.
- Prompt history saves through symbolic links, preserves synced prompts, and retries failed saves on quit. Clipboard cleanup stops if history changes during cleanup.
- Retrying BUILD after signing in keeps the files BUILD wrote before it stopped.
- Claude Code seat pickers show the account models from `CLAUDE_CONFIG_DIR` when it is set.
- On Home, `/resume` opens Sessions so you can choose a run. Home labels `/skills` for skills and `/crew` for seats. `/exit`, `/model`, and `/new` work as aliases for `/quit`, `/crew`, and `/home`.
- Command seats ignore a usage-limit message on stdout when it repeats a line from their prompt verbatim.
- Retry a cancelled first tool check in Setup. A startup check already in progress can finish after you cancel a refresh.
- Tool pickers show running checks and let you browse remembered models before fresh model lists load. Each tool runs its version and sign-in checks once per refresh.
- A run can switch to a ready fallback without waiting for other tools to finish their checks.
- Command seats pause for sign-in when a sign-in refusal follows a long error log.
- Built-in tools that print a coloured sign-in refusal now pause the affected seat. Headless runs show the tool's sign-in message at the halt and when you reopen it.
- Readiness JSON recognizes HTTP 429 rate limits while keeping CLI versions such as `2.0.429` as ordinary version text.
- `/copy` suggestions and invalid-target feedback list the two supported targets, `message` and `command`.
- The `/quit` reference now explains when SPLITBRIEF exits after a stop and how to retry if cleanup fails.
- The workflow and backend guides describe how failed checks reach a planner consult and how planner backends report availability.
- The planner guide lists the capabilities that vary by backend and explains that every planner can ask questions.
- Click a workflow stage in the header to see its first section, including Apply confirmations and rechecks. Stage clicks also work when a short terminal shows the transcript beneath a plan card.
- A BUILD seat saved during a resumed task review takes effect before the first fix brief.
- Help shows `/settings` on terminals without the Settings keyboard shortcut.
- Help lists shortcuts for newlines, image paste, and file references. It explains when Ctrl+Enter sends a draft or accepts a highlighted suggestion.
- A run stopped between briefs shows where it will continue. Continue sends your correction to the work due next, and `splitbrief status` shows that same target.
- Checkout runs with REVIEW set to None show “Stopped before completion” after the last brief. Boundary stops also account for reviewer changes saved directly to the config file.
- Restoring the original reviewer lets the run continue to review. A malformed config preserves your requested pause and shows what to fix before you continue.
- If you enable a reviewer in the config file while a checkout run pauses before completion, Continue sends your correction to that reviewer.
- The BUILD picker saves your selection when the config omits the implementer. Incomplete implementer settings explain how to choose a CLI tool, set up an API endpoint, or use the default.
- For Claude Code, Codex, OpenCode, Cursor, Command Code, and Antigravity, SPLITBRIEF avoids sending a second copy of `AGENTS.md` when the workspace file matches the selected root instructions. When the file changes or goes missing, full planning prompts include the selected instructions if they fit in the remaining skill budget.
- First-time setup proposes a different tool for REVIEW when a ready alternative to BUILD can review. With one ready tool, REVIEW follows PLAN.
- Quitting frees disk space used by discarded clipboard images while keeping images used by saved drafts, history, and runs.
- History recalls older prompts that start with JSON followed by an instruction. Clipboard cleanup waits when saved history is incomplete or its format is unclear.
- Press Up to recall intact prompts when the history file is missing its closing brace. The original file is backed up before the next save.
- When preparation asks you to choose isolation, press Alt+C to use your checkout or Alt+W to keep the worktree. SPLITBRIEF saves your choice if isolation is still unset and checks the request again with the current runner settings.
- Continuing after a BUILD seat switch uses the selected tool's saved Prompt budget unless you pass an explicit budget.
- A CLI usage-limit reset reported on the next line now lets SPLITBRIEF wait and resume at the reported time when there’s no eligible fallback.
- Editing a project hook executable found on `PATH` requires approval again.
- API review reports when the review text alone exceeds the prompt budget, even when images are attached.
- A fresh plan repair sends each interruption instruction once.
- Prompt limits account for image references.
- Press Ctrl+D on a completed CLI BUILD to see its text changes and line counts, including after you reopen the run.
- Isolated BUILD runs include files that `.gitignore` allows and skip ignored paths, including unreadable directories.
- Staged-copy runs keep ignored untracked files out of review and Apply. Apply reports a conflict if you switch to a branch that deletes a tracked file the run edited.
- Skip brief removes new files beside ignored files and keeps existing files the brief made visible by changing ignore rules.
- A rewritten brief identifies which files to create or modify using the state at the start of the brief.
- The run diff and Apply select the same file changes when BUILD changes an ignore rule.
- BUILD detects symlink edits when you redirect JSON output into the checkout.
- Git change detection reports new and edited dependency files after an ignore rule is removed and continues if a directory disappears during capture.
- Skills picker changes take effect when you resume, answer a saved planner question, or continue automatically on a new seat. Planner retries also respect a cleared selection.
- Answering a PLAN question keeps the run's selected instructions as long as the same skills are selected, even if you detach and reattach them before answering.
- Confirmed skills keep their order as discovery updates the picker. SPLITBRIEF names unavailable skills and leaves them out.
- In the skills picker, Ctrl+A clears every selected skill when the filter is empty and all listed skills are selected.
- When a proposed rewrite or split breaks the brief's requirements, SPLITBRIEF shows why and offers two ways to keep working on the original brief. Press Enter for the default, choose the other option, or write your own reply. Headless runs use the same default.
- The run screen shows “Repairing the plan…” throughout a plan repair and keeps elapsed planning time when you answer a question.
- Final review of an isolated run sees changes in its workspace and excludes later edits in your checkout.
- Seat flags report unknown tool names and suggest a known tool when the spelling is close.
- `spec` accepts runner overrides and honours `--allow-unverified-auth` on the first run in CI. In a terminal, it reports an unknown or timed-out sign-in check before planning, including after a retry.
- Unexpected Claude Code file changes during planning, including queued messages and conversation summaries, halt the run. Recovery keeps the changed paths and offers another ready PLAN tool when available.
- For automatic CLI seats, the tool chooses the model. Seat details show the model reported by the latest call.
- BUILD profile routing uses the configured model's window or an automatic estimate.
- OpenCode 2 warns when an automatic seat can't send a variant and points to the model setting for that seat or BUILD profile.
- Readiness shows the Antigravity host model and its settings path when the model appears in the catalog.
- The workflow shows the reported model's display name across the crew, byline, progress, and transcript when there is room. Named BUILD profiles and compaction calls show the models they use. The crew and byline follow the call that is still running. Activity keeps its model name after a long gap.
- The compact Home crew line and run header show the reviewer's own model when there is room.
- Opening a different saved run shows the end of its transcript with diffs collapsed and no false new-event count.
- Codex receives screenshots attached to planning replies, queued messages, and corrections when you continue a run.
- Ctrl+C clears your focused draft on Home or in a run at rest. With the prompt empty, press Ctrl+C twice to quit. A paste cancels the quit confirmation even if the clipboard takes a moment to respond.
- Custom API seats find models at the configured base URL, including Gemini's OpenAI-compatible endpoint.
- While Claude Code is planning, messages it cannot accept stay queued for the next call, and `/steer` interrupts a waiting planning call immediately.
- Press Ctrl+O to open or close the last folded row on the run screen. Ctrl+A moves the cursor to the start of the draft line.
- `start --skills` preselects skills in the interactive picker and attaches them from the first planner call. An unknown skill ID stops the start and lists the folders searched.
- Cursor, Command Code and Antigravity can open attached images.
- When a reviewer receives screenshots as file paths, each visual check stays unverified until the reviewer opens every screenshot selected for it.
- Queued images follow the receiving PLAN seat's image support.
- Cursor call records show whether a file read succeeded or failed.
- Attachment examples in user text keep their original wording.
- Headless JSON commands stop even when stdout is blocked.
- Commands suggested in JSON output and recovery messages remain usable after credential redaction.
- Continue checks the replacement before switching seats and explains any refusal. Recovery stays pending if the replacement cannot run, you stop before the save, or another edit changes the seat during the save.
- An interactive seat switch stops on `SIGTERM` while waiting for runner trust, leaving the switch available to retry.
- After a seat switch saves the new seat, Ctrl+C lets SPLITBRIEF finish recording the switch before it stops.
- Stop messages keep credentials out of the run label and continue command.
- On Linux, SPLITBRIEF warns when Claude Code's sandbox packages are missing and shows how to install them. The run can still start.
- A standalone `review` exits `2` after saving and printing a blocking verdict and exits `1` if it cannot complete. A failed `doctor --probe-seat` exits `1`.
- Insert a line break in a draft or planner answer with Ctrl+J, Alt+Enter, or a backslash followed by Enter.
- Denying a protected write on a retry keeps earlier edits. Continue remembers completed decisions and asks about pending protected writes.
- BUILD retries ask before applying protected writes returned by a tool.
- Recovery for a BUILD sign-out or usage limit during a retry names the BUILD tool.
- Corrections sent during passing checks reach BUILD without adding a failed attempt to the consult history. Follow-up corrections keep the planner’s guidance and the context from earlier edits.
- The planner can include source edits in a test repair and asks once if your instructions require permission. When you continue a stopped review, its pending question keeps its choices and default.
- The planner keeps instructions from text files you attach to the original request or to an answer during a consult or stuck review.
- Follow-up consult questions show file references for earlier attachments and include the rest of your queued instructions after you continue a run.
- When `/steer` is refused during a stop, the warning appears with the command ready to retry.
- The command palette finds abbreviations across words in command descriptions and hides custom actions that name unknown commands.
- Skip brief explains that it undoes the brief's file changes. If skipping the last brief would leave every brief skipped, it warns that the run will end without a final review.
- Recovery shows the field that needs attention, names the checkout when a tool writes outside it, and keeps the original reason when you skip a brief.
- The run screen shows which work stopped and which briefs belong to an earlier plan. Command suggestions cover the action panel, and a run with no changed files offers **Close run**.
- A blocked start keeps your draft and attachments on Home. Press Enter to retry with the current draft or Ctrl+D to read the diagnostic. A blocked Continue keeps the conversation visible.
- Completion shows how many entries are above and below the visible list. It highlights the selected entry. Each Help shortcut starts on its own row.
- Setup keeps crew presets reachable on small terminals and lets you choose a remembered crew after a failed refresh. Continue checks the selected seats.
- The runner picker keeps tool names and sign-in status readable at narrow widths. A refused config edit names the field to remove.
- Clear Context length, Prompt budget or Test command in Settings and press Enter to restore `auto`.
- The closed run summary shows the findings that blocked review. Queued messages show whether they reached a seat, and the brief count appears during Build.
- If Skip brief finds a moved project, the run screen shows where the run started and offers End run.
- Paused runs show the Enter key to continue. The consult status tells you when the planner starts answering.
- Delivered messages keep a label, and narrow summary folds put blocking findings ahead of files and notes.
- Terminal editors get the terminal when you edit a plan or show a diff. Graphical editors keep the workflow visible and show what happens when you close the file or quit the app.
- The transcript and plain output use the same fix-check results. Closed runs show a short summary for older reviewer check failures.
- Questions about dropped checks show each check's command or file. Settings and readiness both call the checks before final review End-of-run checks.
- Home keeps room for PLAN, BUILD and REVIEW above recent sessions. Narrow run screens use short tool names and wrap the crew when needed. Closed summaries keep the recorded crew visible.
- Plan approval keeps the plan text visible when a command is refused. Refused commands and duplicate fallback choices show a warning.
- Home keeps tool-check failures visible while you browse recent sessions. Draft errors appear above the input, with a link to the file when its path is shortened.
- Home shows `/refresh` to retry a tool check that failed or did not run, including while you browse Recent sessions.
- Older review findings keep the reason SPLITBRIEF could not verify a failure at the run base.
- Short closed summaries keep the Session row when the header already names the tools. Compact crew lines use consistent tool names.
- The run screen gives old draft removal a short notice and keeps the details in the transcript. Long file notices keep more of the message.
- List scrollbars in Help, Settings, Skills and other lists start below the "↑ more" mark and reach the last row at the end of the list.
- The run screen no longer says "Waiting for the consult answer" while BUILD works on a brief after a consult. When you continue a brief that a stop interrupted, the screen shows that BUILD works on it again, also when the stop came during its checks.
- On the plan card and in the transcript, every file path that fits on one line is a link, also when it starts a wrapped line. A path that wraps across lines is plain text, also in a table cell or an indented code line. Before, a part of it could link to a file that does not exist.
- After you press Esc while Apply writes to your checkout, the key legend no longer offers `esc home`. The screen goes home when Apply finishes, and another Esc changes nothing.

### Removed

- The usage screen and cost copying are gone. JSON output and hook events omit token counts and cost fields.
- Older seat configurations can still load with temperature settings, which SPLITBRIEF ignores.
- Moved the workflow, concepts, approval and recovery, and task contract guides to the contributor docs.
- SPLITBRIEF no longer sends a repository map to planners. API planners receive project instructions, attachments, and the contents of files named in the request.

## [0.2.0]

The first release on npm: `npm install -g splitbrief`. It runs on macOS, Linux and inside WSL, with Node.js 22 or 24.

### Added

- One tool plans and reviews, another one builds. The planner reads your repo and writes Task Briefs, the implementer builds them one at a time in a fresh context, and the reviewer reads the diff. Each of these three seats can be Claude Code, Codex, OpenCode, Kilo Code, Cursor, Command Code, Antigravity, any OpenAI-compatible API or a command of your own. If you don't want a review, set REVIEW to None.
- Every run starts with one planning session. The planner can ask up to two rounds of questions, each with a default, and then hands back a plan. You approve it, ask for changes or edit `plan.json` before anything gets built. `splitbrief spec` stops after the plan.
- Run several workflows in one project. Each run starts planning in its own worktree or staged copy. Apply merges the reviewed result into your checkout and saves a backup. Set `workflow.isolation: none` to let a run work directly in your checkout.
- The plan names the checks your project already runs, like `npm test`, `mvn test` or `make check`, and SPLITBRIEF runs them. A test that was already failing before the run is reported as pre-existing and isn't blamed on the new code. The run ends with a short summary, and you can open the full record.
- When a brief fails, the planner looks at it and retries with guidance, rewrites the brief, splits it or asks you. Pick Decide for me and the run won't ask you anything until it ends. You can also type to the working seat at any time, and it reads your message at its next break.
- Runs are saved as they go. Stop one from the `esc` menu, close the terminal, and continue later with `splitbrief continue`, `/resume` or Enter, or from a script with `--plain` or `--json`. Use `splitbrief resume <session-id>` in another terminal to watch a run without taking control. A seat that hits its usage limit moves to the fallback you set in Settings, or waits for the reset when the tool names one.
- The same pipeline ships as agent skills (`npx skills add b4r7x/splitbrief`), so Claude Code, Codex, Cursor and the other tools can run it from inside a session.

### Removed

- The workflow modes (`quick`, `standard`, `speckit` and `instant`) and the escalation ladder. One way to plan turned out to be enough, and a failed brief now goes straight to the planner instead of climbing rungs to get there.
- Cost predictions, budget gates and savings figures, because a guess is not a bill. When prices are known, the run shows what it spent.
- Sticky approvals and `--yolo`. Only the plan and a write to a protected path ask now, so there is little left to skip.
- Detached runs, the RPC and MCP servers, the `explain`, `handoff`, `export` and `stats` commands, the `aider` tool and the `agent-sdk` runner. They were more code than use.
