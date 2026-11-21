import { Fzf } from 'fzf';
import type { Screen } from '../../navigation/types.js';
import { REMOVED_COMMANDS, type RuntimeCommandDef } from './types.js';

const COMMAND_ALIASES = new Map([
  ['/exit', '/quit'],
  ['/model', '/crew'],
  ['/new', '/home'],
]);

export function isRuntimeCommandLine(text: string): boolean {
  return /^\/[^/\s]*(?:\s|$)/.test(text);
}

export function splitRuntimeCommandLine(raw: string): { name: string; typed: string } {
  const [name = '', ...args] = raw.split(' ');
  return { name: name.toLowerCase(), typed: args.join(' ').trim() };
}

export function findRuntimeCommand(
  commands: RuntimeCommandDef[],
  name: string,
): RuntimeCommandDef | null {
  const lower = name.toLowerCase();
  const canonical = COMMAND_ALIASES.get(lower) ?? lower;
  return commands.find((command) => command.name.toLowerCase() === canonical) ?? null;
}

export function runtimeCommandDescription(command: RuntimeCommandDef, screen: Screen): string {
  return command.descriptionByScreen?.[screen] ?? command.description;
}

export function removedCommandPointer(name: string): string | undefined {
  const key = name.toLowerCase();
  return Object.hasOwn(REMOVED_COMMANDS, key) ? REMOVED_COMMANDS[key] : undefined;
}

export function suggestRuntimeCommand(
  commands: RuntimeCommandDef[],
  query: string,
): RuntimeCommandDef | null {
  const bare = query.startsWith('/') ? query.slice(1) : query;
  if (!bare) return null;
  const fzf = new Fzf(commands, { selector: (c: RuntimeCommandDef) => c.name.slice(1) });
  const results = fzf.find(bare);
  const top = results[0];
  return top !== undefined && top.score > 0 ? top.item : null;
}

interface RankedOption {
  option: string;
  text: string;
}

export function rankClosedOptions(
  options: readonly string[],
  descriptions: Readonly<Record<string, string>> | undefined,
  query: string,
): string[] {
  if (!query) return [...options];
  const entries: RankedOption[] = options.map((option) => ({
    option,
    text: `${option} ${descriptions?.[option] ?? ''}`,
  }));
  const fzf = new Fzf(entries, { selector: (entry: RankedOption) => entry.text });
  const results: { score: number; item: RankedOption }[] = fzf.find(query);
  return results.filter((result) => result.score > 0).map((result) => result.item.option);
}
