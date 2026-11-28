import { afterEach, describe, expect, it } from 'vitest';
import { render } from 'ink-testing-library';
import { flushEffects, tick } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../../lib/terminal/typeahead-grace.js';
import { ApprovalPrompt } from './prompt.js';
import { approvalPromptStore, openApprovalPrompt } from '../../../../stores/prompts/approval.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';

describe('the reason step of a write approval with no row of it in view', () => {
  afterEach(() => {
    approvalPromptStore.__testReset();
  });

  it('confirms nothing on ⏎, and confirms with the typed reason once the panel is back', async () => {
    approvalPromptStore.__testReset();
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: true });
    let answer: unknown = 'pending';
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'package_change',
      actionDescription: 'write package.json',
      phase: 'implementing',
    }).then((given) => {
      answer = given;
    });
    const ui = render(<ApprovalPrompt clampedBoxRows={6} />);
    await tick(PROMPT_TYPEAHEAD_GRACE_MS + 30);
    ui.stdin.write('r');
    await flushEffects();
    ui.stdin.write('ok');
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('> ok');

    ui.rerender(<ApprovalPrompt clampedBoxRows={0} />);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '').trim()).toBe('');
    ui.stdin.write('\r');
    await tick(30);
    expect(answer, 'no row of the panel is in view, so ⏎ must not confirm').toBe('pending');

    ui.rerender(<ApprovalPrompt clampedBoxRows={6} />);
    await flushEffects();
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain('> ok');
    ui.stdin.write('\r');
    await tick(30);
    expect(answer).toEqual({ decision: 'confirm', phrase: 'I confirm', reason: 'ok' });
    ui.unmount();
  });
});
