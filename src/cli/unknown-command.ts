import { cliError } from './errors.js';
import { stripTerminalControls } from '../utils/display-text/sanitize.js';
import { nearestName } from '../utils/nearest-name.js';
import { SPLITBRIEF_IDENTITY } from '../core/identity.js';

/**
 * Commands that were removed. `start` is the default command, so without this
 * table `splitbrief attach <id>` would be parsed as a feature description and
 * buy a planner call on the first keystroke of muscle memory.
 */
const RETIRED_COMMANDS: Readonly<Record<string, string>> = {
  attach: 'sessions now run in the foreground. General syntax: `splitbrief continue <id>`',
  detach: 'sessions now run in the foreground. General syntax: `splitbrief continue <id>`',
  ps: '`splitbrief status` shows the active session; there is no session list',
  last: '`splitbrief status` shows the active session; there is no session list',
  mcp: 'the MCP server was removed',
  explain: 'read the session artifacts under .splitbrief/sessions/<id>/',
  handoff: 'read the session artifacts under .splitbrief/sessions/<id>/',
  export: 'read the session artifacts under .splitbrief/sessions/<id>/',
  stats: 'the stats command was removed',
  snapshot: 'use the `/run accept` and `/run reject` runtime commands',
  worktree: 'runs isolate themselves; there is no worktree command',
  approval: 'a protected write asks once per run; there are no grants to list or clear',
};

/** Flags that were removed, with where their job went. */
const RETIRED_FLAGS: Readonly<Record<string, string>> = {
  '--mode': 'every run plans in one session',
  '--approve': 'set workflow.approve (plan or none) in the config',
  '--yolo': 'only a write to a protected path asks',
};

/**
 * `start` is the default command, so any bare token becomes a feature
 * description and a mistyped subcommand silently buys a planner call. The
 * near-miss guard skips file references and fires only on the unambiguous shape —
 * one operand, no whitespace, close enough to a registered command that nothing
 * else explains it — so the documented `splitbrief "fix the typo"` shorthand keeps working.
 * A retired name is rejected on the first operand alone, leading flags and
 * trailing arguments included.
 */
export function assertNotMistypedCommand(
  argv: readonly string[],
  commandNames: readonly string[],
  valueFlags: ReadonlySet<string>,
): void {
  assertNoRetiredFlag(argv, valueFlags);
  const operands = leadingOperands(argv, valueFlags);
  assertNotRetiredCommand(operands, commandNames);

  const token = soleOperand(operands);
  if (token === undefined || token.startsWith('@') || commandNames.includes(token)) return;

  const suggestion = nearestName(token, commandNames);
  if (suggestion === undefined) return;

  const shown = stripTerminalControls(token);
  throw cliError(
    `unknown command '${shown}' — did you mean '${suggestion}'?\n${startEscapeHatch(shown)}`,
    1,
  );
}

function startEscapeHatch(shown: string): string {
  return `If '${shown}' is the feature you meant, run: ${SPLITBRIEF_IDENTITY.executable} start "${shown}"`;
}

function assertNotRetiredCommand(
  operands: readonly string[],
  commandNames: readonly string[],
): void {
  const first = operands[0];
  if (first === undefined) return;
  if (commandNames.includes(first)) return;
  const replacement = Object.hasOwn(RETIRED_COMMANDS, first) ? RETIRED_COMMANDS[first] : undefined;
  if (replacement === undefined) return;
  const shown = stripTerminalControls(first);
  throw cliError(`unknown command '${shown}' — ${replacement}\n${startEscapeHatch(shown)}`, 1);
}

/**
 * A flag's value is skipped, so `--planner-args --mode` still reaches the planner's own CLI, and
 * nothing after `--` is a flag.
 */
function assertNoRetiredFlag(argv: readonly string[], valueFlags: ReadonlySet<string>): void {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') return;
    if (arg === undefined || !arg.startsWith('-')) continue;
    const name = arg.split('=', 1)[0] ?? arg;
    const replacement = Object.hasOwn(RETIRED_FLAGS, name) ? RETIRED_FLAGS[name] : undefined;
    if (replacement !== undefined) throw cliError(`${name} was removed: ${replacement}`, 1);
    if (!arg.includes('=') && valueFlags.has(arg)) index++;
  }
}

/**
 * The operands of the default `start` command, with every flag and every flag
 * argument dropped. A flag spelled with `=` carries its own value, so only a
 * separate-token value consumes the next entry.
 */
function leadingOperands(argv: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const operands: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (!arg.startsWith('-')) {
      operands.push(arg);
      continue;
    }
    if (!arg.includes('=') && valueFlags.has(arg)) index++;
  }
  return operands;
}

function soleOperand(operands: readonly string[]): string | undefined {
  if (operands.length !== 1) return undefined;
  const only = operands[0];
  if (only === undefined || /\s/.test(only)) return undefined;
  return only;
}
