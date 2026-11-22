# SPLITBRIEF

SPLITBRIEF is an open-source CLI that pairs two AI coding tools. One plans the change and the other builds it. The planner also reviews by default.

> **Maturity.** SPLITBRIEF is pre-1.0. Config keys and CLI commands can change between versions. SPLITBRIEF makes no claim about the quality of the code the tools produce. Read the diff before you apply it.

## Install and run

You'll need Node.js 22 or 24, macOS, Linux or WSL, and a Git repository with at least one commit.

Install SPLITBRIEF from npm.

```bash
npm install -g splitbrief
```

Install and sign in to each coding CLI you want to use. SPLITBRIEF uses each tool's own sign-in. See [Getting started](./docs/GETTING-STARTED.md) for tool choices and sign-in instructions.

From your project, describe a change.

```bash
splitbrief "add a health endpoint"
```

If your project has no SPLITBRIEF configuration, choose your tools in Setup and select **Continue**. Use `splitbrief doctor` to check readiness or `splitbrief init` to set up the crew separately.

## Why use SPLITBRIEF with two tools?

If you're considering Claude Code's `opusplan`, subagents, or the Codex plugin, SPLITBRIEF lets you give the final review to a tool from a different model provider than the one that wrote the code. It saves Task Briefs to disk and runs the checks named in the plan. In an isolated run, choose **Apply** to bring the result into your checkout.

## Choose your crew

You can select the tools in Setup or edit `.splitbrief/config.yaml`. This example uses Claude Code for PLAN and REVIEW, and Codex for BUILD.

<!-- config-example: complete -->
```yaml
version: 3
planner:
  kind: cli
  tool: claude-code
implementer:
  kind: cli
  tool: codex
```

## Documentation

- [Getting started](./docs/GETTING-STARTED.md) walks through your first run.
- [Usage examples](./docs/USAGE-EXAMPLES.md) shows how to choose a crew, control a run and use the CLI in scripts.
- [Configuration](./docs/CONFIGURATION.md), [CLI commands](./docs/CLI-REFERENCE.md) and [slash commands](./docs/SLASH-COMMANDS-REFERENCE.md) cover settings and commands.
- [Troubleshooting](./docs/TROUBLESHOOTING.md) explains how to diagnose a blocked run.
- [Skills](./docs/SKILLS.md) explains how to run the workflow from a coding tool session.

## Contributing

See the [contributor guide](https://github.com/b4r7x/splitbrief/blob/main/CONTRIBUTING.md) and [security policy](https://github.com/b4r7x/splitbrief/blob/main/SECURITY.md).

## License

[MIT](./LICENSE)
