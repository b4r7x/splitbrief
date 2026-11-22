import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { CliExecutableIdentity } from '../../../core/discovery/detection/executable.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import { error, matches } from '../../../utils/error.js';
import { isWithinRoot } from '../../../utils/path/within.js';
import { customExecutableNames } from '../../../lib/process/command-path.js';
import { canonicalProjectDir } from './custom.js';
import {
  executableIdentity,
  diagnosticCommand,
  assertTrustedIdentity,
  executableChangedMessage,
  executableToolName,
  diagnosticIdentity,
} from './identity.js';
import type {
  CliExecutableTrust,
  ResolveCliExecutableAliasesOptions,
  ResolvedCliExecutable,
} from './types.js';

async function firstCliOnPath<T extends { path: string }>(
  input: Readonly<{ command: string; projectPath: string; realProjectPath: string }>,
  read: (candidate: string) => Promise<T | null>,
): Promise<{ candidate: T; requiresExactTrust: boolean } | null> {
  const { command, projectPath, realProjectPath } = input;
  const names = customExecutableNames(command, process.env.PATHEXT);
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const unsafeEntry = !isAbsolute(entry);
    const directory = unsafeEntry ? resolve(projectPath, entry) : resolve(entry);
    for (const name of names) {
      const candidate = await read(join(directory, name));
      if (candidate === null) continue;
      return {
        candidate,
        requiresExactTrust:
          unsafeEntry ||
          isWithinRoot(projectPath, directory) ||
          isWithinRoot(realProjectPath, candidate.path),
      };
    }
  }
  return null;
}

async function readInstalledExecutable(candidate: string): Promise<{ path: string } | null> {
  try {
    await access(candidate, constants.R_OK | constants.X_OK);
    const path = await realpath(candidate);
    return (await stat(path)).isFile() ? { path } : null;
  } catch {
    return null;
  }
}

/** Finds manual choices without reading executable contents or running CLI checks. */
export async function findExternalCliTools(
  projectDir: string,
  tools: readonly CliToolId[],
): Promise<CliToolId[]> {
  const projectPath = resolve(projectDir);
  const realProjectPath = await canonicalProjectDir(projectDir);
  const found = await Promise.all(
    tools.map(async (tool) => {
      for (const command of CLI_TOOL_CATALOG[tool].executableAliases) {
        const match = await firstCliOnPath(
          { command, projectPath, realProjectPath },
          readInstalledExecutable,
        );
        if (match !== null) return match.requiresExactTrust ? undefined : tool;
      }
      return undefined;
    }),
  );
  return found.filter((tool) => tool !== undefined);
}

export async function sanitizedRuntimePath(projectDir: string): Promise<string> {
  const projectPath = resolve(projectDir);
  const realProjectPath = await canonicalProjectDir(projectDir);
  const directories: string[] = [];
  const seen = new Set<string>();

  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (entry.length === 0 || !isAbsolute(entry) || isWithinRoot(projectPath, resolve(entry)))
      continue;
    try {
      const path = await realpath(entry);
      const info = await stat(path);
      if (!info.isDirectory() || isWithinRoot(realProjectPath, path) || seen.has(path)) continue;
      seen.add(path);
      directories.push(path);
    } catch {
      // An unreadable or missing PATH entry is not a usable runtime directory.
    }
  }

  const nodeDirectory = await realpath(dirname(process.execPath));
  if (!isWithinRoot(realProjectPath, nodeDirectory) && !seen.has(nodeDirectory)) {
    directories.push(nodeDirectory);
  }
  return directories.join(delimiter);
}

export async function resolveCliExecutable(
  options: Readonly<{ command: string; projectDir: string; trust?: CliExecutableTrust }>,
): Promise<CliExecutableIdentity> {
  const { command, projectDir, trust } = options;
  if (command.length === 0 || command.trim() !== command) {
    throw error('cli-executable-unavailable', 'CLI executable command must be non-empty.', {
      command: diagnosticCommand(command),
    });
  }

  const projectPath = resolve(projectDir);
  const realProjectPath = await canonicalProjectDir(projectDir);
  const pathLike = isAbsolute(command) || command.includes('/') || command.includes('\\');

  if (pathLike) {
    const candidate = isAbsolute(command) ? command : resolve(projectDir, command);
    const identity = await executableIdentity(candidate);
    if (!identity) {
      throw error(
        'cli-executable-unavailable',
        `CLI executable not found: ${diagnosticCommand(command)}`,
        { command: diagnosticCommand(command) },
      );
    }
    const requiresExactTrust =
      !isAbsolute(command) ||
      isWithinRoot(projectPath, resolve(candidate)) ||
      isWithinRoot(realProjectPath, identity.path);
    assertTrustedIdentity({ command, identity, trust, requiresExactTrust });
    return identity;
  }

  const match = await firstCliOnPath({ command, projectPath, realProjectPath }, executableIdentity);
  if (match !== null) {
    assertTrustedIdentity({
      command,
      identity: match.candidate,
      trust,
      requiresExactTrust: match.requiresExactTrust,
    });
    return match.candidate;
  }

  if (trust !== null && trust !== undefined) {
    throw error(
      'cli-executable-identity-drift',
      executableChangedMessage(executableToolName(command)),
      {
        command: diagnosticCommand(command),
        expectedIdentity: diagnosticIdentity(trust),
      },
    );
  }

  throw error(
    'cli-executable-unavailable',
    `CLI executable not found on trusted PATH: ${diagnosticCommand(command)}`,
    {
      command: diagnosticCommand(command),
    },
  );
}

/**
 * Resolves an ordered command family without treating a broken primary as a
 * reason to run a differently named executable.  A fallback is eligible only
 * when its predecessor is absent; an untrusted, drifted, or otherwise failed
 * primary is deliberately terminal.
 *
 * Trusted calls first establish whether each candidate exists without the
 * receipt. `resolveCliExecutable` reports a missing trusted primary as
 * identity drift, which is correct for a single command but would otherwise
 * hide an admitted legacy alias that is actually present.
 */
export async function resolveCliExecutableAliases(
  options: ResolveCliExecutableAliasesOptions,
): Promise<ResolvedCliExecutable> {
  const commands = options.commands;
  const primary = commands[0];
  if (primary === undefined) {
    throw error('cli-executable-unavailable', 'CLI executable command list must be non-empty.');
  }

  const resolveExecutable = options.resolveExecutable ?? resolveCliExecutable;
  const hasTrust = options.trust !== undefined && options.trust !== null;
  let lastUnavailable: unknown;

  for (const [index, command] of commands.entries()) {
    if (hasTrust) {
      try {
        await resolveExecutable({ command, projectDir: options.projectDir });
      } catch (cause) {
        if (matches('cli-executable-unavailable')(cause)) {
          lastUnavailable = cause;
          continue;
        }
        throw cause;
      }
    }

    try {
      const executable = await resolveExecutable({
        command,
        projectDir: options.projectDir,
        trust: options.trust,
      });
      return { command, executable, usedFallback: index > 0 };
    } catch (cause) {
      // With no receipt, this is the one safe condition that admits the next
      // catalog alias. Any other resolver failure proves the primary is not a
      // cleanly absent candidate and must not silently change binaries.
      if (!hasTrust && matches('cli-executable-unavailable')(cause)) {
        lastUnavailable = cause;
        continue;
      }
      throw cause;
    }
  }

  // All candidates were cleanly absent. Preserve the resolver's redacted
  // unavailable diagnostic rather than misreporting an identity mismatch.
  if (lastUnavailable !== undefined) throw lastUnavailable;
  throw error(
    'cli-executable-unavailable',
    'CLI executable command resolution unexpectedly returned.',
  );
}
