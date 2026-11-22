import { configStore } from '../../../stores/project/config.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { useCrewDisplayNames } from '../../../hooks/use-crew-display-names.js';
import { useRunningSeats } from './use-running-seats.js';
import { useHaltRanOn } from './use-halt-ran-on.js';
import { displayedCrewRecord } from '../at-rest.js';
import {
  displayedSeatLines,
  headerSeats,
  type HeaderSeatLines,
} from '../display/header-seat-lines.js';

/** The crew lines on display, for the screen and the header to choose their rail beside. */
export function useHeaderSeatLines(): HeaderSeatLines {
  const config = configStore.use((s) => s.config);
  const running = useRunningSeats();
  const displayNames = useCrewDisplayNames(config);
  const resolvedModels = runViewStore.use((s) => s.resolvedModels);
  const halt = runViewStore.use((s) => s.halt);
  const phase = runViewStore.use((s) => s.phase);
  const ranOn = useHaltRanOn();
  const route = routerStore.use((s) => s);
  return displayedSeatLines(
    displayedCrewRecord(route, phase),
    headerSeats({ config, running, displayNames, resolvedModels, halt, ranOn }),
  );
}
