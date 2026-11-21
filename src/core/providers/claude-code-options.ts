/** Claude Code exposes no model-listing command, so we read its undocumented, per-account,
 * delta-only `.claude.json` option cache best-effort — any absence or drift yields no options. */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { claudeConfigPath } from './cli-tool-home.js';

export interface ClaudeCodeModelOption {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseClaudeCodeModelOptions(parsed: unknown): readonly ClaudeCodeModelOption[] {
  if (!isRecord(parsed)) return [];

  const cache = parsed.additionalModelOptionsCache;
  const entries = Array.isArray(cache) ? cache : isRecord(cache) ? Object.values(cache) : undefined;
  if (!entries) return [];

  const options: ClaudeCodeModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = nonEmptyString(entry.value);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const label = nonEmptyString(entry.label);
    const description = nonEmptyString(entry.description);
    options.push({
      id,
      ...(label === undefined ? {} : { displayName: label }),
      ...(description === undefined ? {} : { description }),
    });
  }
  return options;
}

const NO_OPTIONS: readonly ClaudeCodeModelOption[] = [];
let cached:
  | Readonly<{ path: string; revision: string; options: readonly ClaudeCodeModelOption[] }>
  | undefined;

export function readClaudeCodeModelOptions(): readonly ClaudeCodeModelOption[] {
  try {
    const path = resolve(claudeConfigPath(process.env, '.claude.json'));
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    const revision = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    if (cached?.path === path && cached.revision === revision) return cached.options;

    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const options = parseClaudeCodeModelOptions(parsed);
    cached = { path, revision, options };
    return options;
  } catch {
    cached = undefined;
    return NO_OPTIONS;
  }
}
