import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CliToolId } from '../runners/cli-tool/types.js';

/** The variable each tool reads its config folder from before the default under HOME. */
export const CLI_TOOL_HOME_ENV = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  copilot: 'COPILOT_HOME',
} as const satisfies Partial<Record<CliToolId, string>>;

export type CliToolWithHome = keyof typeof CLI_TOOL_HOME_ENV;

const CLI_TOOL_HOME_DIRS: Readonly<Record<CliToolWithHome, string>> = {
  'claude-code': '.claude',
  codex: '.codex',
  copilot: '.copilot',
};

export function hasCliToolHome(tool: CliToolId): tool is CliToolWithHome {
  return Object.hasOwn(CLI_TOOL_HOME_ENV, tool);
}

/**
 * A tool's config folder resolved the way the tool resolves it: its variable
 * when set, else its folder under `home`. Claude Code and Copilot take a set
 * variable even when it is empty; Codex treats an empty `CODEX_HOME` as unset.
 */
export function cliToolHome(tool: CliToolWithHome, env: NodeJS.ProcessEnv, home: string): string;
export function cliToolHome(
  tool: CliToolWithHome,
  env: NodeJS.ProcessEnv,
  home: string | undefined,
): string | undefined;
export function cliToolHome(
  tool: CliToolWithHome,
  env: NodeJS.ProcessEnv,
  home: string | undefined,
): string | undefined {
  const value = env[CLI_TOOL_HOME_ENV[tool]];
  const configured = tool === 'codex' && value === '' ? undefined : value;
  return configured ?? (home === undefined ? undefined : join(home, CLI_TOOL_HOME_DIRS[tool]));
}

export function claudeConfigPath(
  env: NodeJS.ProcessEnv,
  file: 'settings.json' | '.claude.json',
): string {
  const configured = cliToolHome('claude-code', env, undefined);
  if (configured !== undefined) return join(configured, file);
  const home = env.HOME ?? homedir();
  const directory = file === '.claude.json' ? home : cliToolHome('claude-code', env, home);
  return join(directory, file);
}
