import { describe, expect, it } from 'vitest';
import { deriveHomeComposerHint } from './hint.js';

const DEFAULT_HOME_HINT = '/help · /crew · /settings · /skills · ctrl+p commands';
const HOME_HINT = '/help · /crew · /settings · /skills · ctrl+r recent · ctrl+p commands';
const RECENT_SESSIONS_HINT = '↑↓ select · ⏎ open · y copy · esc back';

const AT_REST = {
  interactionBlocked: false,
  canFocus: false,
  sessionsActive: false,
  recentRows: 3,
  hintNotice: false,
  toolCheck: null,
  refreshFrame: '⠋',
} as const;

describe('deriveHomeComposerHint', () => {
  it('leaves the hint line empty while an overlay or the preparation panel takes the keys', () => {
    expect(
      deriveHomeComposerHint({
        ...AT_REST,
        interactionBlocked: true,
        canFocus: true,
        sessionsActive: true,
        hintNotice: true,
        toolCheck: 'failed',
      }),
    ).toEqual({ homeHint: undefined, homeNotice: undefined, standingNotice: undefined });
  });

  it('offers ctrl+r only when the recent sessions can take focus', () => {
    expect(deriveHomeComposerHint(AT_REST).homeHint).toBe(DEFAULT_HOME_HINT);
    expect(deriveHomeComposerHint({ ...AT_REST, canFocus: true }).homeHint).toBe(HOME_HINT);
  });

  it.each([
    ['failed', 'composer', false, HOME_HINT, 'Tool check failed', 'error', '/refresh'],
    ['not-run', 'composer', false, HOME_HINT, 'Tools not checked', 'warning', '/refresh'],
    [
      'failed',
      'recent sessions',
      true,
      RECENT_SESSIONS_HINT,
      'Tool check failed',
      'error',
      'esc back, then /refresh',
    ],
    [
      'not-run',
      'recent sessions',
      true,
      RECENT_SESSIONS_HINT,
      'Tools not checked',
      'warning',
      'esc back, then /refresh',
    ],
  ] as const)(
    'names the route to retry for %s with %s focused',
    (toolCheck, _focus, sessionsActive, homeHint, title, severity, retry) => {
      expect(
        deriveHomeComposerHint({
          ...AT_REST,
          canFocus: true,
          sessionsActive,
          hintNotice: true,
          toolCheck,
        }),
      ).toEqual({
        homeHint,
        homeNotice: undefined,
        standingNotice: { message: `${title} · ${retry} to retry`, severity },
      });
    },
  );

  it.each([
    [3, RECENT_SESSIONS_HINT],
    [2, RECENT_SESSIONS_HINT],
    [1, '⏎ open · y copy · esc back'],
    [0, 'esc back'],
  ] as const)('names only the keys that act on %i recent session rows', (recentRows, homeHint) => {
    expect(
      deriveHomeComposerHint({ ...AT_REST, canFocus: true, sessionsActive: true, recentRows })
        .homeHint,
    ).toBe(homeHint);
  });

  it('keeps a tool check that shows in its box off the hint line', () => {
    expect(deriveHomeComposerHint({ ...AT_REST, toolCheck: 'cold' })).toEqual({
      homeHint: DEFAULT_HOME_HINT,
      homeNotice: undefined,
      standingNotice: undefined,
    });
  });

  it.each([
    ['cold', '⠋', '⠋ Checking your tools…'],
    ['warm', '⠙', '⠙ Refreshing your tools…'],
  ] as const)(
    'spins the frame before the title of a %s check',
    (toolCheck, refreshFrame, homeNotice) => {
      expect(
        deriveHomeComposerHint({
          ...AT_REST,
          canFocus: true,
          hintNotice: true,
          toolCheck,
          refreshFrame,
        }),
      ).toEqual({
        homeHint: HOME_HINT,
        homeNotice,
        standingNotice: undefined,
      });
    },
  );

  it('shows the usual Home hints after a successful check', () => {
    expect(deriveHomeComposerHint({ ...AT_REST, hintNotice: true })).toEqual({
      homeHint: DEFAULT_HOME_HINT,
      homeNotice: undefined,
      standingNotice: undefined,
    });
  });
});
