import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOFT_SEP } from '../../src/core/separators.js';
import { findCutHintSegments, type HintFrame } from './hint-rows.js';
import { SCENARIO_LOCATOR_SHARDS } from './locators/scenario-locators.js';

const WIDE = { cols: 120, rows: 40 };
const NARROW = { cols: 60, rows: 18 };
const COMPOSER = ['╭──────────╮', '│ ›  Type a correction…  │', '╰──────────╯'];

function homeFrame(viewport: HintFrame['viewport'], hint: string): HintFrame {
  return {
    viewport,
    text: ['  PLAN claude · BUILD claude', '', `  ${hint}  `, ...COMPOSER].join('\n'),
  };
}

function bylineFrame(viewport: HintFrame['viewport'], byline: string): HintFrame {
  return {
    viewport,
    text: [' » esc home · ctrl+p commands', ...COMPOSER, `   ${byline}`].join('\n'),
  };
}

// Whole rows as the 120x40 captures show them.
const HOME_HINT =
  '/help · /crew · /settings · /skills · ctrl+r recent · ctrl+p commands · drop an image';
const LEGEND = '» esc home · shift+↑↓ scroll · ctrl+p commands · /sessions · /help';
const QUEUED_BYLINE =
  'Stopped at T003 · type a correction or ⏎ to continue · 1 queued for BUILD on T003';
const REPAIR_BYLINE =
  'Alt+C use your checkout · Alt+W keep the worktree · ⏎ try again · ctrl+d details · esc dismiss';

// What Ink's `wrap="truncate-end"` paints when the row has `width` cells.
function truncateEnd(text: string, width: number): string {
  return `${[...text].slice(0, width - 1).join('')}…`;
}

// The rule's own fit: whole segments from the tail go until the row fits.
function dropTail(text: string, width: number): string {
  const kept = text.split(SOFT_SEP);
  while (kept.length > 0 && [...kept.join(SOFT_SEP)].length > width) kept.pop();
  return kept.join(SOFT_SEP);
}

describe('the hint row rule', () => {
  it('flags the cut rows of the Home hint and the at-rest byline', () => {
    expect(
      findCutHintSegments([
        homeFrame(WIDE, HOME_HINT),
        homeFrame(NARROW, '/help · /crew · /settings · /skills · ctrl+r recent · c…'),
        homeFrame({ cols: 40, rows: 18 }, '/help · /crew · /settings · /skills…'),
        homeFrame({ cols: 41, rows: 18 }, '/help · /crew · /settings · /skills …'),
      ]).map((cut) => `${cut.viewport} ${cut.segment}`),
    ).toEqual(['60x18 c…', '40x18 /skills…', '41x18 /skills …']);
    expect(
      findCutHintSegments([
        bylineFrame(WIDE, QUEUED_BYLINE),
        bylineFrame(NARROW, 'Stopped at T003 · type a correction or ⏎ to … · 1 queued'),
      ]).map((cut) => `${cut.role} ${cut.segment}`),
    ).toEqual(['byline type a correction or ⏎ to …']);
  });

  it.each([
    { name: 'Home hint', row: HOME_HINT, frame: homeFrame },
    { name: 'key legend', row: LEGEND, frame: homeFrame },
    { name: 'queued byline', row: QUEUED_BYLINE, frame: bylineFrame },
    { name: 'repair byline', row: REPAIR_BYLINE, frame: bylineFrame },
  ])('flags every width that cuts the $name inside a segment', ({ row, frame }) => {
    const missed: number[] = [];
    for (let width = 3; width < [...row].length; width += 1) {
      const cuts = findCutHintSegments([frame(WIDE, row), frame(NARROW, truncateEnd(row, width))]);
      if (cuts.length === 0) missed.push(width);
    }
    expect(missed).toEqual([]);
  });

  it('flags every width that cuts an at-rest lead in front of its queued count', () => {
    const lead = 'Stopped at T003 · type a correction or ⏎ to continue';
    const missed: number[] = [];
    for (let width = 3; width < [...lead].length; width += 1) {
      const cut = `${truncateEnd(lead, width)}${SOFT_SEP}1 queued`;
      const cuts = findCutHintSegments([
        bylineFrame(WIDE, `${lead}${SOFT_SEP}1 queued for BUILD on T003`),
        bylineFrame(NARROW, cut),
      ]);
      if (cuts.length === 0) missed.push(width);
    }
    expect(missed).toEqual([]);
  });

  it.each([
    { name: 'Home hint', row: HOME_HINT, frame: homeFrame },
    { name: 'key legend', row: LEGEND, frame: homeFrame },
    { name: 'queued byline', row: QUEUED_BYLINE, frame: bylineFrame },
  ])('passes the $name when it drops whole segments at every width', ({ row, frame }) => {
    for (let width = 1; width <= [...row].length; width += 1) {
      const fitted = dropTail(row, width);
      expect(findCutHintSegments([frame(WIDE, row), frame(NARROW, fitted)]), fitted).toEqual([]);
    }
  });

  it('passes an ongoing state and a message cut in front of its key', () => {
    expect(
      findCutHintSegments([
        bylineFrame(WIDE, '⠋ Implementing…'),
        bylineFrame(NARROW, '⠙ Implementing…'),
        homeFrame(NARROW, 'http://127.0.0.1:49374 did not… · ctrl+r to retry'),
        homeFrame(NARROW, 'skills  none (/skills) · detecting tools… · seats  /crew'),
      ]),
    ).toEqual([]);
  });

  it('has one catalog shard file per locator shard', () => {
    for (let shard = 1; shard <= SCENARIO_LOCATOR_SHARDS; shard += 1) {
      expect(existsSync(join(import.meta.dirname, `hint-rows-scenarios-${shard}.test.ts`))).toBe(
        true,
      );
    }
  });
});
