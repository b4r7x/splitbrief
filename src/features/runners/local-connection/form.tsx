import { Box } from 'ink';
import { PanelRow } from '../../../components/overlays/row.js';
import { ListEntry, planListEntries } from '../../../components/list-row/rows.js';
import { OverlayPanel } from '../../../components/overlays/panel.js';
import { windowSlice } from '../../../components/pickers/scroll-offset.js';
import { CREW_SEAT_LABELS } from '../../../core/crew/identity.js';
import { overlayInnerRowCapacity, overlayRect } from '../../../core/navigation/overlay-rect.js';
import {
  type ApiProviderDescriptor,
  API_PROVIDER_CATALOG,
} from '../../../core/providers/api-catalog.js';
import { formatPickerStatusLabel } from '../../../core/readiness/cli-remediation.js';
import { localProviderStartup } from '../../../core/readiness/checks/availability.js';
import { PICKER_ROLE_SEAT_IDS } from '../../../core/runners/seat-roles.js';
import { SOFT_SEP } from '../../../core/separators.js';
import { CANCEL_HINT, formatKeyHints, SELECT_HINT } from '../../../components/key-legend.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';
import { useStores } from '../../../stores/use-many.js';
import { LABEL_WIDTH, DimLine, FieldRow } from './field-row.js';
import { defaultAddress, tokenReference } from './model.js';
import type { LocalConnectionFormProps } from './types.js';
import { useLocalConnectionForm } from './use-form.js';

/** Rows above the model list: the profile, both fields, Check, the status, the detail, air. */
const FIXED_BODY_ROWS = 8;
/** `OverlayPanel` spends two rows on its title and two on its hint. */
const OVERLAY_CHROME_ROWS = 4;

export function LocalConnectionForm(props: LocalConnectionFormProps) {
  const { role, provider, seat } = props;
  const [{ cols, rows }] = useStores(terminalSizeStore);
  const descriptor: ApiProviderDescriptor = API_PROVIDER_CATALOG[provider];
  const {
    apiBase,
    token,
    row,
    modelRows,
    modelIndex,
    status,
    checked,
    verb,
    move,
    runCheck,
    editAddress,
    editToken,
  } = useLocalConnectionForm(props);
  const innerWidth = overlayRect({ cols, rows, density: 'roomy' }).innerWidth;
  const fieldColumns = Math.max(1, innerWidth - LABEL_WIDTH);
  // The operator starts the server, so the instruction stands until this connection has
  // answered — and then it has nothing left to say, and the row it held goes to the
  // catalog that now exists.
  const startup = status.answered
    ? undefined
    : (localProviderStartup(provider) ?? `Start ${descriptor.service}`);
  const slice = windowSlice({
    items: modelRows,
    selectedIndex: Math.max(0, modelIndex),
    windowSize: Math.max(
      1,
      overlayInnerRowCapacity({ rows, outerChromeRows: OVERLAY_CHROME_ROWS }) -
        FIXED_BODY_ROWS -
        (startup === undefined ? 0 : 1),
    ),
  });

  const entryLines = planListEntries(
    [
      { name: `${checked ? 'Retry' : 'Check'} this connection` },
      ...modelRows.map((model) => ({
        name: model.label,
        metadata: model.label === model.id ? undefined : model.id,
        trailing:
          model.state === 'unchecked'
            ? formatPickerStatusLabel({ state: model.state })
            : model.state,
        checked: model.id === seat.model,
        trailingParts:
          model.state === 'not in this catalog'
            ? [{ text: model.state, tone: 'warning' as const }]
            : undefined,
      })),
    ],
    { width: innerWidth },
  );
  return (
    <OverlayPanel
      density="roomy"
      title={`Local server${SOFT_SEP}${CREW_SEAT_LABELS[PICKER_ROLE_SEAT_IDS[role]]}`}
      hint={formatKeyHints([
        SELECT_HINT,
        { key: '⏎', verb },
        { key: 'tab', verb: 'field' },
        CANCEL_HINT,
      ])}
    >
      <DimLine
        text={
          descriptor.compatibility === 'verified'
            ? descriptor.displayName
            : `${descriptor.displayName}${SOFT_SEP}${descriptor.compatibility} profile`
        }
      />
      {startup === undefined ? null : <DimLine text={startup} />}
      <Box height={1} />
      <FieldRow
        label="Address"
        value={apiBase}
        placeholder={defaultAddress(descriptor)}
        focused={row === 0}
        columns={fieldColumns}
        onChange={editAddress}
        onSubmit={runCheck}
        onLeave={(direction) => move(direction === 'up' ? -1 : 1)}
      />
      <FieldRow
        label="Token"
        value={token}
        placeholder={`${tokenReference(provider)}${SOFT_SEP}optional`}
        focused={row === 1}
        columns={fieldColumns}
        onChange={editToken}
        onSubmit={runCheck}
        onLeave={(direction) => move(direction === 'up' ? -1 : 1)}
      />
      <Box height={1} />
      <PanelRow active={row === 2}>
        <ListEntry lines={entryLines.get(0) ?? []} selected={row === 2} width={innerWidth} />
      </PanelRow>
      <DimLine text={status.line} />
      {status.detail === undefined ? (
        <Box height={1} />
      ) : (
        <DimLine text={status.detail} tone="warning" />
      )}
      {slice.visibleSlice.map((model, i) => {
        const active = modelRows[modelIndex]?.id === model.id;
        return (
          <PanelRow key={model.id} active={active}>
            <ListEntry
              lines={entryLines.get(slice.scrollOffset + i + 1) ?? []}
              selected={active}
              width={innerWidth}
            />
          </PanelRow>
        );
      })}
    </OverlayPanel>
  );
}
