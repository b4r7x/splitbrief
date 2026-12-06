# Getting started with SPLITBRIEF

Install SPLITBRIEF, choose your coding tools and run a small change in your project.

> **Maturity.** SPLITBRIEF is pre-1.0. Config keys and CLI commands can change between versions. SPLITBRIEF makes no claim about the quality of the code the tools produce. Read the diff before you apply it.

## 1. Install SPLITBRIEF

Use Node 22 or newer on macOS, Linux or WSL. Work in a Git repository with at least one commit.

```bash
npm install -g splitbrief
```

To run without a global install, use `npx splitbrief "your change"`. For a local build, see the [contributor guide](https://github.com/b4r7x/splitbrief/blob/main/CONTRIBUTING.md#development-setup).

## 2. Sign in to your coding tools

Install a coding CLI and sign in using that tool's own instructions. SPLITBRIEF can use Claude Code, Codex, OpenCode, Kilo Code, Cursor Agent, Command Code and Antigravity. You can use the same CLI with different models or choose different tools for PLAN, BUILD and REVIEW.

On Linux and WSL, install `bubblewrap` and `socat` for the Claude Code BUILD sandbox. On Debian and Ubuntu, run `sudo apt-get install bubblewrap socat`. SPLITBRIEF warns if either package is missing and lets the run start.

For credential setup and custom API endpoints, see [API keys](./API-KEYS.md) and [Configuration](./CONFIGURATION.md#kind-api).

## 3. Start a change

Run the command from your project.

```bash
splitbrief "fix the typo in src/auth.ts"
```

Without a project config, SPLITBRIEF opens Setup. Select a preset or choose a tool and model on each seat row. If Setup asks for a model, choose one on the seat row. If a tool needs sign-in, sign in to that tool, then open its picker and press `Ctrl+R` to check again. Select **Continue** to save the crew and start planning.

You can run `splitbrief doctor` to check readiness or `splitbrief init` to save a crew separately. Use `--project <dir>` to select another project.

## 4. Approve the plan

Answer any questions the planner asks. The plan card shows the planned changes, Task Briefs and checks. Select **Approve plan and start the build** when they match your request. To ask for a revision, enter a comment on the card.

With end-of-run checks on, the project gate finishes on a copy of the run base before the first brief starts. The implementer then works through the briefs in order. SPLITBRIEF consults the planner as soon as a brief fails its checks, including a fix brief written by the reviewer. The planner can guide a retry, rewrite or split a brief, re-run checks, or ask you a question.

## 5. Review and apply

When the build finishes, the review seat checks the result against the plan. Read the diff and the review. In an isolated run, select **Apply** to merge the result into your checkout. Review your working tree before you commit.

Press `Ctrl+Q` to save and exit. Open the saved run with `splitbrief resume`. Press `Ctrl+P` inside the app for commands and shortcuts.

## Change your crew

Use `/crew` in the app or edit `.splitbrief/config.yaml`. For example, this config uses Codex to plan, OpenCode to build and the planner to review.

<!-- config-example: complete -->
```yaml
version: 3
planner:
  kind: cli
  tool: codex
implementer:
  kind: cli
  tool: opencode
```

## Next steps

- [Mental model](./MENTAL-MODEL.md) explains planning, validation and recovery.
- [Configuration](./CONFIGURATION.md) lists config keys for seats, isolation and checks.
- [Usage examples](./USAGE-EXAMPLES.md) covers common workflows.
- [CLI reference](./CLI-REFERENCE.md) lists commands and flags.
- [Troubleshooting](./TROUBLESHOOTING.md) helps you diagnose sign-in and run failures.
