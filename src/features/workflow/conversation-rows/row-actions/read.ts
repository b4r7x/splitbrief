import { readWorkflowConversationFrame } from '../../layout/frame.js';
import type { ConversationRowAction } from './build.js';

const noActions: ReadonlyMap<string, ConversationRowAction> = new Map();

export function readConversationRowActions(): ReadonlyMap<string, ConversationRowAction> {
  return readWorkflowConversationFrame()?.rowActions() ?? noActions;
}
