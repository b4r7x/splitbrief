import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { reviewKeysStore } from '../../stores/ui/review-keys.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../lib/terminal/typeahead-grace.js';
import {
  parseReviewCommand,
  reviewDraftTarget,
} from '../../features/workflow/review-gate/commands.js';
import { ApprovalPrompt } from '../../features/workflow/components/approval-prompt/prompt.js';
import {
  REVIEW_COMMENT_HINTS,
  REVIEW_DOCUMENT_HINTS,
} from '../../features/workflow/prompt-rows/review-document.js';
import { controlsStore } from '../../stores/ui/controls.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { TestComposer } from '#testing/helpers/composer.js';

const PAST_GRACE = PROMPT_TYPEAHEAD_GRACE_MS + 30;

function reviewComposer(submissions: string[]) {
  return (
    <TestComposer
      commands={[]}
      currentScreen="workflow"
      mode="review"
      hint="y approve · e edit · c comment · q reject"
      onSubmit={(submission) => submissions.push(submission.message.displayText)}
      onRuntimeCommand={() => {}}
    />
  );
}

// The workflow screen reads the panel's draft from the text and the flags the composer writes
// (`src/app/screens/workflow.tsx`); mirroring that read is what lets the keystroke and the legend
// be one render apart here as they are on screen.
function ReviewPanel() {
  const commenting = reviewKeysStore.use((s) => s.commenting);
  const requested = reviewKeysStore.use((s) => s.requested);
  const text = composerLiveStore.use((s) => s.text);
  return (
    <ApprovalPrompt
      review={{
        artifact: 'plan',
        confirms: [],
        budgetRows: 40,
        selectedIndex: 1,
        draft: commenting ? reviewDraftTarget(text, requested) : null,
        focused: true,
      }}
    />
  );
}

describe('Composer review action keys', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24 });
  });

  it.each([['y'], ['e'], ['c'], ['q']])(
    'types %s into the draft instead of settling the gate',
    async (typed) => {
      const submissions: string[] = [];
      const ui = renderFeature(reviewComposer(submissions));
      await tick(PAST_GRACE);
      await flushEffects();

      ui.stdin.write(typed);
      await flushEffects();

      expect(submissions).toEqual([]);
      expect(stripAnsiStyles(ui.lastFrame())).toContain(`${typed}`);
      ui.unmount();
    },
  );

  it('submits a sentence that opens with an option letter as typed', async () => {
    const submissions: string[] = [];
    const ui = renderFeature(reviewComposer(submissions));
    await tick(PAST_GRACE);
    await flushEffects();

    for (const char of 'quickly drop T003') {
      ui.stdin.write(char);
      await flushEffects();
    }
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual(['quickly drop T003']);
    ui.unmount();
  });

  it('publishes the comment flag the review panel legend reads, so both change together', async () => {
    const ui = renderFeature(reviewComposer([]));
    await tick(PAST_GRACE);
    await flushEffects();

    // Empty draft: the keys are live and the panel is entitled to advertise them.
    expect(reviewKeysStore.get().commenting).toBe(false);

    ui.stdin.write('x');
    await flushEffects();

    // One keystroke starts a correction, and the panel stops promising its rows in the same
    // render — there is no second computation that could disagree.
    expect(reviewKeysStore.get().commenting).toBe(true);

    ui.unmount();
    expect(reviewKeysStore.get().commenting).toBe(false);
  });

  it('keeps an empty Request changes as a comment until the review ends', async () => {
    const navigate = vi.fn();
    const ui = renderFeature(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="review"
        hint=""
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
        onReviewBoundaryNavigate={navigate}
      />,
    );
    await tick(PAST_GRACE);
    reviewKeysStore.requestComment();
    await flushEffects();

    expect(reviewKeysStore.get().commenting).toBe(true);
    // The rows take no keys while the request is open, also with nothing typed yet.
    ui.stdin.write('\x1b[B');
    await flushEffects();
    expect(navigate).not.toHaveBeenCalled();

    ui.rerender(
      <TestComposer
        commands={[]}
        currentScreen="workflow"
        mode="normal"
        hint=""
        onSubmit={() => {}}
        onRuntimeCommand={() => {}}
      />,
    );
    await flushEffects();
    expect(reviewKeysStore.get()).toEqual({ commenting: false, requested: false });
    ui.unmount();
  });

  it('turns the review panel legend over to the comment keys when a draft starts', async () => {
    controlsStore.setInputMode('review');
    const ui = renderFeature(
      <>
        <ReviewPanel />
        {reviewComposer([])}
      </>,
    );
    await tick(PAST_GRACE);
    await flushEffects();

    expect(stripAnsiStyles(ui.lastFrame())).toContain(REVIEW_DOCUMENT_HINTS);

    ui.stdin.write('split T002');
    await flushEffects();

    // The panel is a mirror of the draft and the flags the composer publishes, so the legend
    // changes in the same render.
    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain(REVIEW_COMMENT_HINTS);
    expect(frame).not.toContain(REVIEW_DOCUMENT_HINTS);
    expect(frame).toContain('split T002');
    ui.unmount();
  });

  // A review gate is settled by sending the command as text, so the typed vocabulary reaches the
  // parser whole.
  it.each([
    ['approve', { kind: 'brief-review-command', command: { action: 'approve' } }],
    ['end-run', { kind: 'brief-review-command', command: { action: 'end-run' } }],
    ['edit-file', { kind: 'open-editor' }],
    ['c', { kind: 'comment-draft' }],
    [
      'comment add more evidence',
      { kind: 'brief-review-command', command: { action: 'revise', comment: 'add more evidence' } },
    ],
  ])('still submits %s as a typed command the review parser accepts', async (typed, parsed) => {
    const submissions: string[] = [];
    const ui = renderFeature(reviewComposer(submissions));
    await tick(PAST_GRACE);
    await flushEffects();

    ui.stdin.write(typed);
    await flushEffects();
    ui.stdin.write('\r');
    await flushEffects();

    expect(submissions).toEqual([typed]);
    expect(parseReviewCommand(submissions[0] ?? '')).toEqual(parsed);
    ui.unmount();
  });
});
