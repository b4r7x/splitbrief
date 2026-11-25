import { PanelSurface } from '../../../components/overlays/surface.js';
import { borderStyleFor } from '../../../lib/glyphs.js';
import { useTheme } from '../../../components/theme.js';
import { QuestionPromptBody } from './prompt-body.js';
import { QUESTION_PROMPT_HORIZONTAL_CHROME } from '../prompt-rows/question.js';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import type { ClarificationQuestion } from '../../../core/schemas/question.js';
import { PlannerQuestion } from './planner-question.js';
import { inlineMenuChrome } from '../inline-menu/layout.js';
import { RecoveryMenu } from './recovery-menu.js';

export function QuestionPrompt({
  hint,
  width,
  clampedBoxRows,
  recoveryIssue,
  recoveryMenuFocused,
  recoveryPagingDisabled,
  onRecoveryFocusChange,
  onRecoveryResolve,
  questions,
  planner,
}: {
  planner?:
    | {
        disabled: boolean;
        onAnswer: (answer: string) => void;
        onCompose: () => void;
        onDecide: () => void;
        onPrevious: () => void;
      }
    | undefined;
  hint: string;
  width: number;
  clampedBoxRows: number;
  recoveryIssue?: RecoveryIssue | null | undefined;
  recoveryMenuFocused?: boolean | undefined;
  recoveryPagingDisabled?: boolean | undefined;
  onRecoveryFocusChange?: ((menuFocused: boolean) => void) | undefined;
  onRecoveryResolve?: ((answer: string) => void) | undefined;
  questions?: readonly ClarificationQuestion[] | undefined;
}) {
  const t = useTheme();
  if (
    recoveryIssue !== null &&
    recoveryIssue !== undefined &&
    onRecoveryFocusChange !== undefined &&
    onRecoveryResolve !== undefined
  ) {
    return (
      <RecoveryMenu
        issue={recoveryIssue}
        width={width}
        clampedBoxRows={clampedBoxRows}
        focused={recoveryMenuFocused === true}
        pagingDisabled={recoveryPagingDisabled}
        onFocusChange={onRecoveryFocusChange}
        onResolve={onRecoveryResolve}
      />
    );
  }
  if (questions?.length === 0) return null;
  if (questions && questions.length > 0 && planner)
    return <PlannerQuestion width={width} height={clampedBoxRows} {...planner} />;
  const innerWidth = Math.max(1, width - QUESTION_PROMPT_HORIZONTAL_CHROME);
  const { framed } = inlineMenuChrome(clampedBoxRows, 1);
  const innerHeight = clampedBoxRows - (framed ? 2 : 0);
  return (
    <PanelSurface
      flexDirection="column"
      width={width}
      {...(framed && {
        borderStyle: borderStyleFor('single'),
        borderColor: t.border,
        borderDimColor: true,
      })}
      paddingX={framed ? 1 : 2}
      overflow="hidden"
      flexShrink={0}
    >
      <QuestionPromptBody prompt={hint} height={innerHeight} width={innerWidth} />
    </PanelSurface>
  );
}
