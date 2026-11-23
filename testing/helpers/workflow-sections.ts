import { groupEventsIntoSections } from '../../src/core/sections/group.js';
import { eventsStore } from '../../src/stores/workflow/events/state.js';

export function readWorkflowSections() {
  return groupEventsIntoSections(eventsStore.get().events);
}
