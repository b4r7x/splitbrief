import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushEffects, tick } from '#testing/helpers/ink.js';
import { waitPastGrace } from '#testing/helpers/typeahead-grace.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { mountWorkflowScreen } from '#testing/helpers/workflow-screen.js';
import type { Summary } from '../../../src/core/schemas/summary.js';
import type { RunWorkflowOptions } from '../../../src/engine/orchestrator/run/init/options.js';
import { CONFIRM_PHRASE } from '../../../src/core/approval/types.js';
import { CONFIRM_QUESTION } from '../../../src/features/workflow/prompt-rows/approval.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';

const runWorkflow = vi.fn<(opts: RunWorkflowOptions) => Promise<Summary>>();
let projectDir = '';

const { routerStore } = await import('../../../src/stores/navigation/router.js');
const { openApprovalPrompt } = await import('../../../src/stores/prompts/approval.js');

describe('the reason step of a write approval on the workflow screen', () => {
  beforeEach(() => {
    resetAllStores();
    routerStore.init({ screen: 'home' });
    runWorkflow.mockReset();
    runWorkflow.mockReturnValue(new Promise<never>(() => {}));
    projectDir = createTempDir('workflow-screen-reason-row-out-of-view');
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAllStores();
    routerStore.init({ screen: 'home' });
    cleanupTempDir(projectDir);
    projectDir = '';
  });

  it('confirms no write on ⏎ after the terminal shrinks to show no row of the panel, and confirms with the typed reason once it grows back', async () => {
    const ui = mountWorkflowScreen({ deps: { runWorkflow }, projectDir, rows: 24 });
    const frame = () => stripAnsiStyles(ui.lastFrame() ?? '');
    await tick(20);
    let answer: unknown = 'pending';
    void openApprovalPrompt({
      tier: 'confirm',
      actionClass: 'package_change',
      actionDescription: 'write package.json',
      phase: 'implementing',
    }).then((given) => {
      answer = given;
    });
    await waitPastGrace(ui, 'Confirm with a reason');
    ui.stdin.write('r');
    await flushEffects();
    ui.stdin.write('ok');
    await flushEffects();
    expect(frame()).toContain(CONFIRM_QUESTION);
    expect(frame()).toContain('> ok');

    terminalSizeStore.__testReset({ cols: 120, rows: 6, isSmall: false });
    await flushEffects();
    expect(frame()).not.toContain(CONFIRM_QUESTION);
    expect(frame()).not.toContain('> ok');
    expect(frame()).not.toContain('Change a package manifest:');
    ui.stdin.write('\r');
    await tick(30);
    expect(answer, 'no row of the panel is in view, so ⏎ must not confirm').toBe('pending');

    terminalSizeStore.__testReset({ cols: 120, rows: 24, isSmall: false });
    await flushEffects();
    expect(frame()).toContain('> ok');
    ui.stdin.write('\r');
    await tick(30);
    expect(answer).toEqual({ decision: 'confirm', phrase: CONFIRM_PHRASE, reason: 'ok' });
    ui.unmount();
  });
});
