# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-08

The first release on npm: `npm install -g splitbrief`. It runs on macOS, Linux and inside WSL, with Node.js 22 or newer.

### Added

- One tool plans and reviews, another one builds. The planner reads your repo and writes Task Briefs, the implementer builds them one at a time in a fresh context, and the reviewer reads the diff. Each of these three seats can be Claude Code, Codex, OpenCode, Kilo Code, Cursor, Command Code, Antigravity, any OpenAI-compatible API or a command of your own. If you don't want a review, set REVIEW to None.
- First-time setup checks your tools and proposes a crew. It proposes a different tool for REVIEW when a ready alternative to BUILD can review. With one ready tool, REVIEW follows PLAN. Setup, Settings, recovery and the tool picker use the same readiness labels, such as "Needs sign-in". On Linux, SPLITBRIEF warns when Claude Code's sandbox packages are missing and shows how to install them.
- Every run starts with one planning session. The planner can ask up to two rounds of questions, each with a default, and then hands back a plan. You approve it, ask for changes or edit `plan.json` before anything gets built. `splitbrief spec` stops after the plan. Headless runs use the planner's default answers, and JSON output shows each question and its chosen answer.
- Run several workflows in one project. Each run starts planning in its own worktree or staged copy. Apply merges the reviewed result into your checkout and saves a backup. Set `workflow.isolation: none` to let a run work directly in your checkout.
- The plan names the checks your project already runs, like `npm test`, `mvn test` or `make check`, and SPLITBRIEF runs them. A test that was already failing before the run is reported as pre-existing and isn't blamed on the new code. The run ends with a short summary, and you can open the full record.
- When a brief fails, the planner looks at it and retries with guidance, rewrites the brief, splits it or asks you. Pick Decide for me and the run won't ask you anything until it ends. You can also type to the working seat at any time, and it reads your message at its next break.
- When review finds problems, BUILD gets fix briefs. After three fix rounds, you can approve one more round, keep fixing until review passes, accept eligible changes, or end the run. When you accept the result, the run records your acceptance and keeps the open findings.
- Runs are saved as they go. Stop one from the `esc` menu, close the terminal, and continue later with `splitbrief continue`, `/resume` or Enter, or from a script with `--plain` or `--json`. Use `splitbrief resume <session-id>` in another terminal to watch a run without taking control. `splitbrief status` shows where a stopped run continues. With `--json`, `start`, `resume` and `continue` give the session ID on the first line and the command outcome on the last line.
- A seat that hits its usage limit moves to the fallback you set in Settings, or waits for the reset when the tool names one. A seat that needs sign-in pauses the run. Recovery lists replacement tools found on PATH with their readiness, and Continue checks the replacement before it switches seats.
- Writes to protected paths ask for your confirmation, also on a BUILD retry. In CI, `--allow-protected-writes` approves the exact protected writes listed on the plan. Unconfirmed protected writes still halt the run.
- Attach screenshots and text files to your request, to an answer or to a message for the working seat. `/queue` shows the messages that wait for a seat, and `/queue clear` removes them.
- Pick skills in the skills picker or with `start --skills`, and the planner gets them from its first call. For Claude Code, Codex, OpenCode, Cursor, Command Code, and Antigravity, SPLITBRIEF avoids sending a second copy of `AGENTS.md` when the workspace file matches the selected root instructions. When the file changes or goes missing, full planning prompts include the selected instructions if they fit in the remaining skill budget.
- The transcript masks credentials, including private keys, and stop messages mask them in the run label. Commands printed in JSON output and recovery messages stay usable after masking.
- Press Ctrl+P to open Commands. Insert a line break with Ctrl+J, Alt+Enter, or a backslash followed by Enter. Ctrl+C clears your draft; with the prompt empty, press Ctrl+C twice to quit. `/exit`, `/model` and `/new` work as aliases for `/quit`, `/crew` and `/home`.
- The same pipeline ships as agent skills (`npx skills add b4r7x/splitbrief`), so Claude Code, Codex, Cursor and the other tools can run it from inside a session.

### Changed

- Set API call Timeout and Compaction format in your project configuration. Settings no longer lists them.

### Removed

- The workflow modes (`quick`, `standard`, `speckit` and `instant`) and the escalation ladder. One way to plan turned out to be enough, and a failed brief now goes straight to the planner instead of climbing rungs to get there.
- Cost predictions, budget gates, savings figures, the usage screen and cost copying. JSON output and hook events omit token counts and cost fields.
- Sticky approvals and `--yolo`. Only the plan and a write to a protected path ask now, so there is little left to skip. Older configs with `approval.allowed_paths` or `approval.allowedPaths` load with a notice to remove the key.
- Detached runs, the RPC and MCP servers, the `explain`, `handoff`, `export` and `stats` commands, the `aider` tool and the `agent-sdk` runner. They were more code than use.
- Output format settings and flags for native CLI seats. These seats use the tool's own output format; remove `output_format` or `outputFormat` from a `kind: cli` seat or profile.
- The temperature setting. Older seat configurations still load with it, and SPLITBRIEF ignores it.
- The repository map for planners. API planners receive project instructions, attachments, and the contents of files named in the request.
