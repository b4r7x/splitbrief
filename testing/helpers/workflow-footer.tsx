import type { ComponentProps } from 'react';
import { useComposerEditor } from '../../src/components/composer/use-editor.js';
import { useComposerInputRows } from '../../src/components/composer/use-input-rows.js';
import {
  useWorkflowComposerInput,
  WorkflowFooter,
} from '../../src/features/workflow/components/chrome.js';

/** The run screen's footer as the run screen mounts it: with the screen's editor and input rows. */
export function TestWorkflowFooter({
  reviewEpoch,
  ...props
}: Omit<ComponentProps<typeof WorkflowFooter>, 'editor' | 'inputRows'> & {
  reviewEpoch?: number | undefined;
}) {
  const editor = useComposerEditor({ currentScreen: 'workflow', mode: props.mode, reviewEpoch });
  const composer = useWorkflowComposerInput(props);
  const inputRows = useComposerInputRows(editor, composer.input, composer.maxRows);
  return <WorkflowFooter {...props} editor={editor} inputRows={inputRows} />;
}
