import { describe, expect, it } from 'vitest';
import { findDeadRowKeys } from './list-legend.js';

const COMPOSER = ['╭──────────╮', '│ ›  Type a correction…  │', '╰──────────╯'];

function homeFrame(list: string, byline: string): string {
  return ['  Recent sessions', `  ${list}`, ...COMPOSER, `   ${byline}`].join('\n');
}

function overlayFrame(list: string, legend: string): string {
  return ['╭────────╮', '│  Sessions  │', `│  ${list}  │`, `│  ${legend}  │`, '╰────────╯'].join(
    '\n',
  );
}

function slashFrame(list: string, footer: string): string {
  return [...COMPOSER, `│ ${list} │`, `│ ${footer} │`].join('\n');
}

const segments = (text: string) => findDeadRowKeys(text).map((dead) => dead.segment);

describe('the list legend rule', () => {
  it('flags every key that moves to or acts on a row while the list shows none', () => {
    expect(
      segments(homeFrame('No matching sessions', '↑↓ select · ⏎ open · y copy · esc back')),
    ).toEqual(['↑↓ select', '⏎ open', 'y copy']);
    expect(
      segments(overlayFrame('No matching sessions', 'type filter · ⏎ open · esc close')),
    ).toEqual(['⏎ open']);
    expect(
      segments(overlayFrame('No sessions yet — run a task to start one', '⏎ open · esc close')),
    ).toEqual(['⏎ open']);
    expect(
      segments(slashFrame('no matching commands', '↑↓ select · tab fill · ⏎ run · esc close')),
    ).toEqual(['↑↓ select', 'tab fill']);
    expect(segments(overlayFrame('No matching commands', '⏎ run or fill in · esc close'))).toEqual([
      '⏎ run or fill in',
    ]);
    expect(segments(overlayFrame('No matching skills', '↑↓ · space toggle · esc'))).toEqual([
      '↑↓',
      'space toggle',
    ]);
  });

  it('keeps the keys that need no row', () => {
    expect(segments(homeFrame('No matching sessions', 'esc back'))).toEqual([]);
    expect(segments(overlayFrame('No matching sessions', 'type filter · esc close'))).toEqual([]);
    expect(segments(slashFrame('no matching commands', '⏎ run · esc close'))).toEqual([]);
    expect(segments(slashFrame('no matching commands', '⏎ · esc'))).toEqual([]);
  });

  it('checks no legend of a list that shows its rows', () => {
    expect(
      segments(homeFrame('Validate the signup form', '↑↓ select · ⏎ open · y copy · esc back')),
    ).toEqual([]);
  });
});
