import { createElement, Fragment } from 'react';
import { renderToString } from 'ink';
import { ConversationRowView } from '../../../src/features/workflow/components/conversation-flow/row-view.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { loadEvents } from '../../../src/stores/workflow/actions/load.js';
import { resetWorkflow } from '../../../src/stores/workflow/actions/reset.js';
import { readWorkflowSections } from '#testing/helpers/workflow-sections.js';
import { buildConversationRows } from '#testing/helpers/event-rows.js';

/** The transcript a replayed run paints, as plain text at `cols` columns. */
export function transcriptText(events: Parameters<typeof addEvent>[0][], cols = 120): string {
  resetWorkflow();
  for (const event of events) addEvent(event);
  return renderTranscript(cols);
}

/** The transcript a reopened run paints: its whole log loaded in one fold, as plain text. */
export function reopenedTranscriptText(
  events: Parameters<typeof loadEvents>[0],
  cols = 120,
): string {
  resetWorkflow();
  loadEvents(events);
  return renderTranscript(cols);
}

function renderTranscript(cols: number): string {
  const { rows } = buildConversationRows({
    sections: readWorkflowSections(),
    cols,
    viewportHeight: 200,
    expandedDiffs: new Set(),
    expandedActivityBatches: new Set(),
    streaming: { taskId: null, lines: [], active: false },
  });
  return renderToString(
    createElement(
      Fragment,
      null,
      ...rows.map((row) => createElement(ConversationRowView, { key: row.key, row })),
    ),
  );
}
