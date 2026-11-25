import { describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { CliReadinessStateSchema } from '../../../src/core/discovery/detection/tool.js';
import { getShortcutKey } from '../../../src/core/keybindings/registry.js';
import { KNOWN_MODELS } from '../../../src/core/providers/known-models.js';
import {
  formatPickerStatusLabel,
  type PickerStatusState,
} from '../../../src/core/readiness/cli-remediation.js';
import { terminalOutputStore } from '../../../src/stores/ui/terminal-output.js';
import type { ScenarioDefinition } from '../contracts/catalog.js';
import { listVisualScenarios } from '../catalog.js';
import { mountGalleryScenario } from '../gallery/mount.js';
import { SCENARIO_LOCATOR_SHARDS, scenarioLocatorShard } from '../locators/scenario-locators.js';

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const CLAUDE_CLI_NAMES = (KNOWN_MODELS['claude-code'] ?? []).flatMap(
  (model) => model.displayName ?? [],
);
const CLAUDE_FAMILIES = [
  ...new Set(CLAUDE_CLI_NAMES.flatMap((name) => /^(\p{Lu}\p{Ll}+) \d/u.exec(name)?.[1] ?? [])),
];
const BRANDLESS_MODEL = new RegExp(
  `(?<!Claude )\\b((?:${CLAUDE_FAMILIES.join('|')}) \\d+(?:\\.\\d+)*)(?![\\d.])`,
  'gu',
);
const BRAND_AT_WRAP = /\bClaude\s*(?:│|$)/u;

/**
 * A Claude model name the Claude Code catalog does not hold, shown without its brand. A name
 * that wraps after `Claude` keeps its brand on the line above, so it is not rewritten.
 */
function rewrittenModelNames(line: string, lineAbove: string): string[] {
  return [...line.matchAll(BRANDLESS_MODEL)].flatMap((match) => {
    const name = match[1] ?? '';
    const cell = line.slice(line.lastIndexOf('│', match.index) + 1, match.index);
    if (cell.trim() === '' && BRAND_AT_WRAP.test(lineAbove)) return [];
    return CLAUDE_CLI_NAMES.some((known) => known === name || known.startsWith(`${name} `))
      ? []
      : [name];
  });
}

const PICKER_STATES: readonly PickerStatusState[] = [
  ...CliReadinessStateSchema.options,
  'checking',
  'unchecked',
];
const RAW_STATE_WORDS = PICKER_STATES.filter(
  (state) => formatPickerStatusLabel({ state }) !== undefined,
);
const OTHER_STATE_WORDS = [
  'not checked yet',
  'Not checked yet',
  'not checked',
  'not ready',
  'not installed',
  'needs sign-in',
];
const STATUS_WORD = new RegExp(
  `(?<=^|· |\\(|  |│ )(${[...RAW_STATE_WORDS, ...OTHER_STATE_WORDS].map(escapeRegExp).join('|')})(?=  |\\s*[│▐█)]|\\s*$| ·| ✓| \\()`,
  'gu',
);

const KEY_NOTATION = [
  /\b(?:Ctrl|CTRL|Alt|ALT|Shift|SHIFT|Cmd|CMD|Option|Meta)\+\S/gu,
  /\b(?:Esc|ESC|PgUp|PgDn|PageUp|PageDown)\b/gu,
  /⌃/gu,
  /\b(?:Tab|Enter|Esc|Space|Backspace)(?= (?:to|back|again)\b)/gu,
  /\bPress \p{Lu}\p{Ll}+\b/gu,
  /\b(?:ctrl|alt|shift)\+[⏎↵]/gu,
];

const protocolKey = (id: string): RegExp => {
  const key = getShortcutKey(id);
  if (key === null) throw new Error(`Missing shortcut ${id}`);
  return new RegExp(escapeRegExp(key).replace(/enter$/u, '(?:enter|⏎)'), 'gu');
};
/** Keys a terminal without the keyboard protocol cannot send: Help already hides `ctrl+,` there. */
const PROTOCOL_KEYS = [protocolKey('settings'), protocolKey('send-now')];

/**
 * One value, one label: a model reads by its catalog name, a readiness state by its picker
 * label, a key by its lowercase registry token, and a key shows only where pressing it works.
 */
export function oneLabelViolations(frame: string, keyboardActive: boolean): string[] {
  const violations: string[] = [];
  const lines = frame.split('\n');
  for (const [index, line] of lines.entries()) {
    const row = line.trim();
    for (const name of rewrittenModelNames(line, lines[index - 1] ?? '')) {
      violations.push(`model name rewritten: "${name}" | ${row}`);
    }
    for (const match of line.matchAll(STATUS_WORD)) {
      violations.push(`readiness word not the picker label: "${match[1]}" | ${row}`);
    }
    for (const pattern of KEY_NOTATION) {
      for (const match of line.matchAll(pattern)) {
        violations.push(`key not in registry notation: "${match[0]}" | ${row}`);
      }
    }
    if (!keyboardActive) {
      for (const pattern of PROTOCOL_KEYS) {
        for (const match of line.matchAll(pattern)) {
          violations.push(`key shown where it cannot work: "${match[0]}" | ${row}`);
        }
      }
    }
  }
  return violations;
}

async function scenarioViolations(scenario: ScenarioDefinition): Promise<string[]> {
  const violations: string[] = [];
  for (const checkpoint of scenario.checkpoints) {
    for (const viewport of scenario.viewports) {
      const at = `${checkpoint.id}@${viewport.cols}x${viewport.rows}`;
      const handle = await mountGalleryScenario({ scenario, checkpoint, viewport });
      let frame: string;
      let keyboardActive: boolean;
      try {
        try {
          frame = stripAnsiStyles(await handle.waitForCheckpoint());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'checkpoint wait failed';
          throw new Error(`${at}: ${message}\nLast frame:\n${handle.lastFrame() ?? '<empty>'}`);
        }
        keyboardActive = terminalOutputStore.get()?.keyboardActive === true;
      } finally {
        await handle.unmount();
      }
      for (const violation of oneLabelViolations(frame, keyboardActive)) {
        violations.push(`${at} ${violation}`);
      }
    }
  }
  return [...new Set(violations)];
}

export function describeOneLabel(shard: number): void {
  const scenarios = listVisualScenarios().filter(
    (_, index) => scenarioLocatorShard(index) === shard,
  );
  describe(`one value, one label · shard ${shard} of ${SCENARIO_LOCATOR_SHARDS}`, {
    timeout: 120_000,
  }, () => {
    it('owns at least one scenario', () => {
      expect(scenarios.length).toBeGreaterThan(0);
    });

    for (const scenario of scenarios) {
      it(`${scenario.id} names every value with its one label`, async () => {
        expect(await scenarioViolations(scenario), scenario.id).toEqual([]);
      });
    }
  });
}
