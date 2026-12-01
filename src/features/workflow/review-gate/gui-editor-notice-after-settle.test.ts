import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTestDeadlines } from '#testing/helpers/fake-timers.js';
import { makeInputMode } from '#testing/helpers/review-input-mode.js';
import { setActiveTerminalHandover } from '../../../lib/terminal/editor-handover.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import { lifecycleStore } from '../../../stores/workflow/lifecycle/state.js';
import { reviewStore } from '../../../stores/workflow/review.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import type { SpawnEditor } from '../external-editor/spawn.js';
import { openReviewFileExternally } from './external-edit.js';

describe('the notice of a graphical editor after the plan card settles', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'gui-editor-notice-'));
    feedbackStore.reset();
    reviewStore.reset();
    runViewStore.__testReset({ phase: 'reviewing-plan' });
    lifecycleStore.__testReset({ status: 'running' });
    setActiveTerminalHandover({
      fullscreen: false,
      mouse: false,
      sourceStdin: { isRaw: false, pause: vi.fn(), resume: vi.fn() },
    });
  });

  afterEach(() => {
    setActiveTerminalHandover(undefined);
    feedbackStore.reset();
    reviewStore.reset();
    lifecycleStore.reset();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const notice = 'plan.json open in cursor. Close the file to apply changes.';

  function openPlanInGuiEditor() {
    holdTestDeadlines();
    vi.stubEnv('VISUAL', 'cursor --wait');
    const planMd = join(tempDir, 'plan.md');
    writeFileSync(planMd, 'Greet people by name\n');
    writeFileSync(join(tempDir, 'plan.json'), '{"summary":"Greet people by name"}\n');
    const owner = reviewStore.setReviewFile(planMd);
    const child = new EventEmitter();
    const spawnEditor = vi.fn<SpawnEditor>(() => child);
    const editing = openReviewFileExternally(makeInputMode(), spawnEditor);
    return { planMd, owner, child, spawnEditor, editing };
  }

  // The run loop settles the card with clearReviewIfOwner, and a change request puts up a new card.
  it.each([
    { label: 'an approval', settle: (owner: number) => reviewStore.clearReviewIfOwner(owner) },
    {
      label: 'a change request',
      settle: (_owner: number, planMd: string) => reviewStore.setReviewFile(planMd),
    },
  ])(
    'stops telling the user that closing the file applies changes as soon as $label settles the card',
    async ({ settle }) => {
      const { planMd, owner, child, spawnEditor, editing } = openPlanInGuiEditor();
      try {
        await vi.waitFor(() => expect(spawnEditor).toHaveBeenCalledOnce());
        expect(feedbackStore.get().message).toBe(notice);

        settle(owner, planMd);
        expect(feedbackStore.get().message).toBeNull();

        await vi.advanceTimersByTimeAsync(600_000);
        expect(feedbackStore.get().message).not.toBe(notice);
      } finally {
        child.emit('close', 0, null);
        await editing;
      }
    },
  );

  it('keeps a newer message when the card settles while the editor is open', async () => {
    const { owner, child, spawnEditor, editing } = openPlanInGuiEditor();
    try {
      await vi.waitFor(() => expect(spawnEditor).toHaveBeenCalledOnce());
      expect(feedbackStore.get().message).toBe(notice);
      feedbackStore.setInfo('A newer message');

      reviewStore.clearReviewIfOwner(owner);

      expect(feedbackStore.get().message).toBe('A newer message');
    } finally {
      child.emit('close', 0, null);
      await editing;
    }
  });
});
