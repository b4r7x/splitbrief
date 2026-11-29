import type { NoticeMessage } from '../../components/notice.js';
import {
  BOOT_MANIFEST_TITLE,
  REFRESHING_TOOLS_TITLE,
  TOOL_CHECK_FAILED_TITLE,
  TOOLS_NOT_CHECKED_TITLE,
} from '../../core/discovery/copy.js';
import { SOFT_SEP } from '../../core/separators.js';
import { COMMAND_PALETTE_CHORD } from '../../core/keybindings/registry.js';
import {
  BACK_HINT,
  formatKeyHints,
  rowActionHint,
  selectHint,
} from '../../components/key-legend.js';
import type { HomeToolCheck } from './tool-check.js';

const HOME_ACTIONS = `/help${SOFT_SEP}/crew${SOFT_SEP}/settings${SOFT_SEP}/skills`;
const DEFAULT_HOME_HINT = `${HOME_ACTIONS}${SOFT_SEP}${COMMAND_PALETTE_CHORD} commands`;
const HOME_HINT = `${HOME_ACTIONS}${SOFT_SEP}ctrl+r recent${SOFT_SEP}${COMMAND_PALETTE_CHORD} commands`;

interface HomeComposerHintInput {
  interactionBlocked: boolean;
  canFocus: boolean;
  sessionsActive: boolean;
  /** The rows the focused recent sessions list shows after its filter. */
  recentRows: number;
  /** The tool check shows on the hint line, not in its box. */
  hintNotice: boolean;
  toolCheck: HomeToolCheck;
  refreshFrame: string;
}

interface HomeComposerHint {
  homeHint: string | undefined;
  /** The running check, in the hint line's dim words. */
  homeNotice: string | undefined;
  /** A first check that settled without a result stands in the notice slot until it changes. */
  standingNotice: NoticeMessage | undefined;
}

export function deriveHomeComposerHint({
  interactionBlocked,
  canFocus,
  sessionsActive,
  recentRows,
  hintNotice,
  toolCheck,
  refreshFrame,
}: HomeComposerHintInput): HomeComposerHint {
  if (interactionBlocked) {
    return { homeHint: undefined, homeNotice: undefined, standingNotice: undefined };
  }
  const retry = `${SOFT_SEP}${sessionsActive ? 'esc back, then ' : ''}/refresh to retry`;
  const standingNotice: NoticeMessage | undefined =
    toolCheck === 'failed'
      ? { message: `${TOOL_CHECK_FAILED_TITLE}${retry}`, severity: 'error' }
      : toolCheck === 'not-run'
        ? { message: `${TOOLS_NOT_CHECKED_TITLE}${retry}`, severity: 'warning' }
        : undefined;
  if (sessionsActive) {
    const homeHint = formatKeyHints([
      selectHint(recentRows),
      rowActionHint(recentRows > 0, { key: '⏎', verb: 'open' }),
      rowActionHint(recentRows > 0, { key: 'y', verb: 'copy' }),
      BACK_HINT,
    ]);
    return { homeHint, homeNotice: undefined, standingNotice };
  }
  const homeHint = canFocus ? HOME_HINT : DEFAULT_HOME_HINT;
  const running =
    toolCheck === 'cold'
      ? BOOT_MANIFEST_TITLE
      : toolCheck === 'warm'
        ? REFRESHING_TOOLS_TITLE
        : undefined;
  // A running check borrows the reserved hint line instead of adding a row.
  const homeNotice = hintNotice && running !== undefined ? `${refreshFrame} ${running}` : undefined;
  return { homeHint, homeNotice, standingNotice };
}
