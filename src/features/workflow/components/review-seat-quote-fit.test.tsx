import { expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { renderFeature } from '#testing/helpers/ink.js';
import corpus from '../../../../testing/fixtures/seat-failure/classifier-corpus.json' with {
  type: 'json',
};
import { buildSeatDownIssue } from '../../../engine/orchestrator/recovery/builders/seat-down.js';
import { RecoveryMenu } from './recovery-menu.js';

it('re-review F2: a wrapped sign-in diagnostic stays visible in the halt panel', () => {
  const issue = buildSeatDownIssue({
    phase: 'planning',
    seat: 'plan',
    runner: { kind: 'shell', command: 'provider' },
    classification: { class: 'account', cause: 'auth' },
    words: corpus.samples['rev-c10-f7-long-scopes'].message,
    createdAt: '2026-11-21T10:00:00Z',
  });
  const screen = renderFeature(
    <RecoveryMenu
      issue={issue}
      width={78}
      clampedBoxRows={14}
      focused
      onFocusChange={() => {}}
      onResolve={() => {}}
    />,
  );
  try {
    expect(stripAnsiStyles(screen.lastFrame())).toContain('HTTP 401 Unauthorized');
  } finally {
    screen.unmount();
  }
});
