# Releasing

## The release rule

Before publishing, check the exact commit that carries the release version and changelog. Use the same packed tarball for the install smoke and the supervised live runs.

1. Extract a clean archive of the candidate commit into an empty directory with `git archive <commit> | tar -x -C <directory>`. In that directory, run `npm ci` and `npm run release-check`.
2. Run `npm pack`. On macOS with Node 22, run `npm run release:smoke -- <tarball>` against that file. Run `npm run test:e2e:publish` in the candidate directory with the signed-in Claude CLI.
3. Install the same tarball in a fresh prefix with `npm install --prefix <prefix> <absolute-tarball-path>`. Use `<prefix>/node_modules/.bin/splitbrief` for every supervised run.
4. Choose a few runs with the crew the release ships with. Use strong PLAN and REVIEW models and the BUILD seats that users run. Use fresh copies of the eval fixtures in `evals/fixtures/` and one small dogfood task in a separate SPLITBRIEF checkout. Cover both the TUI and headless CLI. Use the `splitbrief-babysit` skill to supervise each run and capture what the user sees.
5. Record each confirmed finding under [Reporting findings in CLAUDE.md](../CLAUDE.md#reporting-findings-binding). Include the raw evidence, the cause at a source line, who hits it and its kind, and what the user sees. Give each PRODUCT finding a class.
6. The gate passes when the commands pass, no run fails because of SPLITBRIEF, no PRODUCT class 1 remains open, and the owner has decided every class 2 finding. After a fix, check the new candidate.

Keep the run list, scenarios and findings in the private release record at `.release-records/<x>/`. Identify the candidate commit and tarball in the record. The changelog and GitHub release notes describe changes users see. Keep the release record out of both. [Contributor text rules](../CONTRIBUTING.md#user-facing-text)

## Pre-publish smoke

`npm run test:e2e:publish` runs one workflow with Claude Opus for planning and review and Claude Sonnet for implementation. It validates one file, applies the change, checks the file in the checkout, and checks the completed session and its review verdict. It saves the available run files under `.test-artifacts/live/publish-smoke-claude-code/`. [Live CLI tests](./TESTING.md#publish-smoke)

## npm release

The maintainer publishes the npm package with `.github/workflows/release.yml`. The workflow runs only on a manual dispatch from `main`. A dispatch from another ref skips the job. It installs the npm version that `packageManager` in `package.json` names. Trusted publishing needs npm 11.5.1 or later. Then it installs dependencies, builds `dist/`, packs one tarball, and runs the packed-install gate on that tarball.

The first dispatch of every release is a dry run. The `dry_run` input defaults to `true`. Every step runs, and the publish step runs `npm publish <tarball> --provenance --access public --dry-run`. With `dry_run=false`, it publishes the same tested tarball without `--dry-run`.

`publishConfig` in `package.json` sets `access: public` and `provenance: true`. npm generates provenance only on a CI provider with an OIDC token, so a `npm publish` from a local machine fails. Publish through the workflow only. Trusted publishing on npmjs.com names the workflow file, so a rename of `release.yml` breaks the publish until the setting changes too.

### Packed-install gate

`npm run release:smoke` (`scripts/pack-install-smoke.mjs`) runs `npm pack`. The `prepare` script rebuilds `dist/` before npm packs. With a tarball path as its argument, the script tests that tarball and does not pack; `release.yml` uses this form. Both forms then do these checks in this order:

1. **Contents.** The script lists the tarball with `tar -tzf` and reads the packed `package.json`. `tarballProblems` (`scripts/pack-contents.mjs`) checks the listing. The tarball must contain `package.json`, `dist/cli.js`, `README.md`, `LICENSE` and `CHANGELOG.md`. Each path in the packed `files` array must be present; a directory such as `dist/` needs at least one file under it. No path may sit under `src/`, `testing/` or `.claude/`, and no file may match `*.test.*`.
2. **Install.** The script installs the tarball into an empty temporary project with `npm install --no-audit --no-fund --engine-strict`. The install fails when the running Node is outside `engines.node` of SPLITBRIEF or of a dependency, for example `better-sqlite3`. The install does not run the `prepare` script of SPLITBRIEF. It runs the install scripts of the dependencies, so `better-sqlite3` gets its native binary.
3. **Native load.** A child `node` resolves `better-sqlite3` from the installed `splitbrief` package, opens an in-memory database, runs `select 1 as x` and closes it.
4. **CLI.** The script runs the installed `splitbrief --version` and `splitbrief --help`. `--version` must print the package version. `--help` must print a `Usage: splitbrief` line.

Any failed check or non-zero exit fails the gate. On success the script prints the Node version and the platform it proved, for example `ok — splitbrief-0.2.0.tgz installs and runs splitbrief 0.2.0 on node v22.22.0 linux-x64 (native better-sqlite3 loads)`.

SPLITBRIEF supports Node 22 or newer on macOS and Linux. The CLI refuses older versions at startup. The maintainer runs the packed-install gate on macOS with Node 22. `release.yml` runs it on Linux with Node 24.

The `files` allowlist in `package.json` includes `dist/`, 12 explicitly named user docs, `README.md`, `CHANGELOG.md`, and `LICENSE`. It excludes developer docs and `docs/design/`. `docs/CONFIGURATION.md` stays because CLI errors name it.

The README entry uses `./README.md` to avoid packing the developer index at `docs/README.md`. npm adds `package.json`. Run `npm pack --dry-run` to see the list.

### Procedure

Do these steps on an up-to-date `main` with a clean working tree. `<x>` is the new version, for example `0.2.0`.

1. Run `npm version <x> --no-git-tag-version`. It writes the version to `package.json` and `package-lock.json`.
2. In `CHANGELOG.md`, move the entries under `## [Unreleased]` into the `## [<x>] - <YYYY-MM-DD>` section, directly below `## [Unreleased]`. Keep the groups: Added, Changed, Fixed and Removed. When a `## [<x>]` heading with no date is there, move the entries into that section and add the date to its heading. Leave the empty `## [Unreleased]` heading at the top for the next changes.
3. Keep the section to a few entries that a user can see. Leave out tests, refactors and small changes.
4. Commit the version and changelog on `main`. Record the commit ID.
5. Follow [the release rule](#the-release-rule) on that commit, including the supervised check on the packed tarball.
6. Save the private release record in `.release-records/<x>/`. Resolve the gate before pushing the candidate.
7. Check that the packed-install smoke printed `ok` with the Node version and platform. The workflow repeats this gate on Linux.
8. Push the checked commit to `main`. Confirm that `main` still points to this commit before each dispatch.
9. Run `gh workflow run release.yml --ref main`. The default is a dry run. Run `gh run watch` until it passes.
10. Run `gh workflow run release.yml --ref main -f dry_run=false`. Run `gh run watch` until the publish passes.
11. Run `npm view splitbrief@<x> version` to confirm the publish. The npmjs.com page shows the provenance.
12. Tag the published commit: `git tag splitbrief@<x>` and `git push origin splitbrief@<x>`.
13. Write the release notes from the changelog: `awk '/^## \[<x>\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md > /tmp/splitbrief-<x>-notes.md`.
14. Run `gh release create splitbrief@<x> --title "splitbrief <x>" --notes-file /tmp/splitbrief-<x>-notes.md`. The release carries the notes only.

A failed workflow run publishes nothing when it fails before the publish step. Fix the cause on `main` and dispatch again. npm refuses a second publish of the same version, so a fix after a successful publish needs a new version.

### First publish (bootstrap)

The first published version is `0.2.0`. Version `0.1.0` was never published, and the changelog has no entry for it. `package.json` already has version `0.1.0`, so `npm version 0.1.0` fails with "Version not changed". Bump the version only at procedure step 1. The changelog already has the `## [0.2.0]` heading; at procedure step 2, move the `[Unreleased]` entries into it and add its date.

The name `splitbrief` has no package on the npm registry yet (`npm view splitbrief` returned 404 on 2026-10-11). npm configures a trusted publisher in the settings of an existing package, so the first publish uses a token.

1. On npmjs.com, create a granular access token with read and write permission for all packages and a short expiry. The package does not exist yet, so the token cannot select it. If the account requires two-factor authentication for writes, let the token bypass it, because CI cannot enter a one-time password.
2. Store the token as the repository secret `NPM_TOKEN`: `gh secret set NPM_TOKEN`.
3. Do the procedure above with version `0.2.0`. The publish step reads `NPM_TOKEN` and exports `NODE_AUTH_TOKEN` only when the secret is non-empty. The provenance still comes from the GitHub OIDC token (`id-token: write`).
4. On npmjs.com, open the `splitbrief` package settings and add a trusted publisher: GitHub Actions, owner `b4r7x`, repository `splitbrief`, workflow `release.yml`, no environment.
5. Delete the secret with `gh secret delete NPM_TOKEN`. Revoke the token on npmjs.com. No workflow edit is needed.
6. Optional: in the package settings, require two-factor authentication and disallow tokens for publishing.

After bootstrap, npm authenticates each workflow publish through OIDC. With an empty `NPM_TOKEN`, the publish step leaves `NODE_AUTH_TOKEN` as `actions/setup-node` sets it.

The first dispatch shows:

- The packed-install gate proves the tarball contents, the `--engine-strict` install and the native `better-sqlite3` load on Node 24 on Linux, including during a dry run.
- The workflow selects a tarball publish with provenance. Confirm that npm accepts provenance during the real publish. If npm refuses, publish from the checkout in CI. This fallback gives up publishing the exact tested tarball.
- After you delete the secret, the publish step leaves `NODE_AUTH_TOKEN` unchanged. Confirm that npm chooses OIDC on the first real publish after deletion.

A dry run does not prove registry authentication or a provenance upload.
