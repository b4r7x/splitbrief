import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../lib/terminal/typeahead-grace.js';
import { approvalPromptStore, openApprovalPrompt } from '../../stores/prompts/approval.js';
import { ApprovalPrompt } from '../workflow/components/approval-prompt/prompt.js';
import { formatCustomRunnerDisclosure } from '../../engine/runners/custom/disclosure.js';
import { escapeTrustLiteral } from '../../core/trust/literal.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { StartPreparationPanel } from './panel.js';

const TRUST_DISCLOSURE = formatCustomRunnerDisclosure({
  executable: '"tools/review-bot"',
  argv: ['"--diff"'],
  contract: 'direct',
  cwd: 'Project directory',
  stage: 'None',
  environment: ['"REVIEW_BOT_TOKEN"'],
  environmentAccess: 'Declared environment references only',
  filesystem: 'Not an OS sandbox; the process can access files available to the current user',
  network: 'Network access is not restricted',
  result: 'Reviewed workspace diff; it writes directly into the project directory',
});
const TRUST_RECEIPT = 'Exact confirmation stores an owner-only reusable receipt.';
const WARNING = 'Trust and run a configured runner:';
const PAGE_UP = '\x1b[5~';
const disclosures = {
  'a project runner': TRUST_DISCLOSURE,
  'a runner in the home folder': TRUST_DISCLOSURE.replace(
    '"tools/review-bot"',
    escapeTrustLiteral('/Users/someone/.local/bin/review-bot'),
  ),
} as const;

describe('the runner trust question on the tool preparation screen', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  it.each([
    { name: 'a project runner', cols: 40, rows: 20 },
    { name: 'a runner in the home folder', cols: 41, rows: 22 },
  ] as const)(
    'keeps its warning on screen above Confirm after pgup turns to the first page of $name at $cols x $rows',
    async ({ name, cols, rows }) => {
      resetAllStores();
      void openApprovalPrompt({
        tier: 'confirm',
        actionClass: 'runner_trust',
        actionDescription: `${disclosures[name]}\n\n${TRUST_RECEIPT}`,
        phase: 'planning',
      });
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
      const ui = renderFeature(
        <StartPreparationPanel
          onBack={vi.fn()}
          state={{ kind: 'preparing' }}
          approvalPrompt={(given) => <ApprovalPrompt card={given} />}
        />,
        { cols, rows },
      );
      await flushEffects();
      expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(WARNING);
      await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
      ui.stdin.write(PAGE_UP);
      await flushEffects();
      const frame = stripAnsiStyles(ui.lastFrame() ?? '');
      expect(frame).toMatch(/y {2}Confirm/u);
      expect(frame, 'y confirms here, so the warning must be on screen').toContain(WARNING);
      ui.unmount();
    },
  );
});
