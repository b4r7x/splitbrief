import { Divider } from '../../src/components/divider.js';
import { ConversationFlow } from '../../src/features/workflow/components/conversation-flow/flow.js';
import { useConversationViewport } from '../../src/features/workflow/hooks/workflow-screen/use-conversation-viewport.js';
import { getWorkflowSidebarWidth } from '../../src/features/workflow/layout/rect.js';
import { controlsStore } from '../../src/stores/ui/controls.js';
import { terminalSizeStore } from '../../src/stores/ui/terminal-size.js';

export function WorkflowConversation({
  height,
  width,
  scrollLabel,
}: {
  height: number;
  width: number;
  scrollLabel?: 'above' | 'below';
}) {
  const cols = terminalSizeStore.use((terminal) => terminal.cols);
  const sidebarVisible = controlsStore.use((controls) => controls.sidebarVisible);
  const conversation = useConversationViewport({
    height,
    conversationWidth: width,
    sidebarShowsTasks: getWorkflowSidebarWidth({ cols, sidebarVisible }) > 0,
  });
  if (conversation === null) return null;
  const { view } = conversation;
  return (
    <>
      {scrollLabel === 'above' && <Divider width={width} label={view.above} />}
      <ConversationFlow height={height} width={width} view={view} />
      {scrollLabel === 'below' && <Divider width={width} label={view.below} />}
    </>
  );
}
