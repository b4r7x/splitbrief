import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const viewport = { cols: 80, rows: 24 };
/** The panel closes with a blank row and its bottom border, so its last content row is above them. */
const LAST_CONTENT_ROW = viewport.rows - 3;
/** The rule row and the three text rows of the detail block. */
const DETAIL_ROWS = 4;
const NAME = 'Brief discipline';
const DESCRIPTION =
  'Use when a Task Brief is drafted or reviewed. Keep every brief to one slice: the files it may touch, the gates it must pass and the evidence it leaves. Split a brief that names two behaviours, and name the tests that prove each one before the build starts.';

/** The text inside the panel's side borders. */
const inner = (line: string): string =>
  line.slice(line.indexOf('│') + 1, line.lastIndexOf('│')).trim();

it('shows a skill with a long description on one row and the start of it in the Skills detail block', async () => {
  await withHelpTerminal(
    {
      name: 'skills-one-row',
      viewport,
      requirement: 'required',
      prepareProject: (projectDir) => {
        const skill = join(projectDir, '.splitbrief', 'skills', 'brief-discipline');
        mkdirSync(skill, { recursive: true });
        writeFileSync(
          join(skill, 'SKILL.md'),
          `---\nname: ${NAME}\ndescription: ${DESCRIPTION}\n---\n\nKeep each brief to one slice.\n`,
        );
      },
    },
    async (child, text) => {
      const shows = (line: RegExp, timeout = 10_000) =>
        vi.waitFor(() => expect(text()).toMatch(line), { timeout });
      await shows(/Describe your feature/, 30_000);
      child.write('/skills');
      await shows(/▌ \/skills/);
      child.write('\r');
      await shows(/Skills for every seat/);
      await shows(new RegExp(`${NAME} ─{3,}`, 'u'));

      const lines = text().split('\n');
      const item = lines.findIndex((line) => inner(line).startsWith(`▌ ${NAME}`));
      const cut = /^▌ \S.*?\S {2,}(\S.*…)$/u.exec(inner(lines[item] ?? ''))?.[1] ?? '';
      expect(cut, lines.join('\n')).not.toBe('');
      expect(DESCRIPTION.startsWith(cut.slice(0, -1).trimEnd())).toBe(true);
      expect(inner(lines[item + 1] ?? '')).toBe('');

      const legend = lines.findIndex((line) => line.includes('esc close'));
      const rule = lines.findIndex((line) => new RegExp(`^${NAME} ─{3,}$`, 'u').test(inner(line)));
      expect(legend).toBe(LAST_CONTENT_ROW);
      expect(legend - rule).toBe(DETAIL_ROWS);
      const detail = lines.slice(rule + 1, legend).map(inner);
      expect(DESCRIPTION.startsWith(detail[0] ?? '…')).toBe(true);
      expect(detail.every((row) => row !== '')).toBe(true);
      expect(detail.at(-1)?.endsWith('…')).toBe(true);
    },
  );
});
