import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const viewport = { cols: 60, rows: 18 };
const NAME = 'Brief discipline';
const DESCRIPTION =
  'Use when a Task Brief is drafted or reviewed. Keep every brief to one slice: the files it may touch, the gates it must pass and the evidence it leaves. Split a brief that names two behaviours, and name the tests that prove each one before the build starts.';

/** The text inside the panel's side borders. */
const inner = (line: string): string =>
  line.slice(line.indexOf('│') + 1, line.lastIndexOf('│')).trim();

it('shows the start of a long skill description in the Skills detail block on a 60x18 terminal', async () => {
  await withHelpTerminal(
    {
      name: 'skills-detail-small-terminal',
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
      await shows(new RegExp(`▌ ${NAME} .*…`, 'u'));
      await shows(new RegExp(`${NAME} ─{3,}`, 'u'));

      const lines = text().split('\n').map(inner);
      const rule = lines.findIndex((line) => new RegExp(`^${NAME} ─{3,}$`, 'u').test(line));
      const legend = lines.findIndex((line) => line.includes('esc close'));
      const detail = lines.slice(rule + 1, legend);
      expect(detail.length).toBeGreaterThan(0);
      expect(DESCRIPTION.startsWith(detail[0] ?? '…')).toBe(true);
      expect(detail.every((row) => row !== '')).toBe(true);
      expect(detail.at(-1)?.endsWith('…')).toBe(true);
    },
  );
});
