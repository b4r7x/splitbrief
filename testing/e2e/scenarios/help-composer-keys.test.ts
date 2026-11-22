import { expect, it } from 'vitest';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { saveState } from '../../../src/core/state/persistence.js';
import { withHelpTerminal } from '../helpers/help-terminal.js';

const viewport = { cols: 80, rows: 24 };
const wait = { timeout: 10_000 };

it('reads composer actions from Help and uses a listed newline', async () => {
  await withHelpTerminal(
    { name: 'help-composer-keys', viewport, requirement: 'required' },
    async (child, screen) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain('Describe your feature');
      child.write('\x1f');
      await expect.poll(screen, wait).toContain('Help · commands & shortcuts');
      child.write('\x1b[F');
      await expect.poll(screen, wait).toMatch(/ctrl\+j, alt\+enter\s+Insert a newline/);
      const help = acrossNoticeEdges(screen().replace(/█/gu, ''));

      child.write('\x1b');
      await expect.poll(screen, wait).toContain('Describe your feature');
      child.write('Keep the tests.');
      await expect.poll(screen, wait).toContain('Keep the tests.');
      child.write('\x01');
      await expect.poll(screen, wait).toContain('  Keep the tests.');
      child.write('Add a helper.');
      await expect.poll(screen, wait).toMatch(/Add a helper\. *Keep the tests\./u);
      child.write('\x0a');
      await expect.poll(screen, wait).toMatch(/Add a helper\.[^\n]*\n[^\n]*Keep the tests\./u);

      expect(help).toContain(
        'ctrl+j, alt+enter Insert a newline while editing a draft or an existing /command. Use \\ then Enter, or Shift+Enter if supported.',
      );
      expect(help).toContain(
        'ctrl+v Paste an image on macOS in a writable draft if the PLAN seat supports images.',
      );
      expect(help).toContain(
        '@ Type @ at the start of a word in a writable draft to find project files.',
      );
    },
  );
});

it('explains Ctrl+Enter in parked run Help for highlighted and fuzzy suggestions', async () => {
  const feature = 'Keep the parked run';
  await withHelpTerminal(
    {
      name: 'help-send-now',
      viewport,
      requirement: 'required',
      prepareProject: (projectDir) => {
        saveState(
          { projectDir, sessionId: 'parked-help' },
          makeWorkflowState({
            feature,
            interruptedStep: {
              step: { kind: 'planner', call: 'plan' },
              source: 'user',
              cut: 'mid-step',
              at: '2026-11-20T12:00:00.000Z',
            },
          }),
        );
      },
    },
    async (child, screen) => {
      await expect.poll(screen, { timeout: 30_000 }).toContain(feature);
      child.write('\x12');
      await expect.poll(screen, wait).toMatch(/▌.*Keep the parked run/u);
      child.write('\r');
      await expect.poll(screen, wait).toContain('Stopped at the plan');

      child.write('\x1f');
      await expect.poll(screen, wait).toContain('Help · commands & shortcuts');
      child.write('\x1b[F');
      const readHelp = () => acrossNoticeEdges(screen().replace(/█/gu, ''));
      await expect.poll(readHelp, wait).toContain('Requires extended keys.');
      const help = readHelp();

      child.write('\x1b');
      await expect.poll(screen, wait).toContain('Stopped at the plan');
      child.write('/set');
      await expect.poll(screen, wait).toMatch(/▌\s*\/settings/u);
      child.write('\x1b[13;5u');
      await expect.poll(screen, wait).toMatch(/│\s+Settings\s+│/u);

      child.write('\x1b');
      await expect.poll(screen, wait).toContain('Stopped at the plan');
      child.write('/hlp');
      await expect.poll(screen, wait).toMatch(/\/help[^\n]*\(fuzzy\)/u);
      expect(screen()).not.toMatch(/▌[^\n]*\/help/u);
      child.write('\x1b[13;5u');
      await expect
        .poll(() => acrossNoticeEdges(screen()), wait)
        .toContain('Unknown command: /hlp. Did you mean /help?');

      expect(help).toContain(
        'ctrl+enter In a live or paused run that takes corrections, accept a highlighted suggestion. With suggestions closed, send the draft. Requires extended keys.',
      );
    },
  );
});
