import { detectionPresentation, seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { LOCAL_API_DESCRIPTORS, pickerCatalog } from '#testing/helpers/runner-picker.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { PINNED_CLAUDE_CODE_OPTIONS } from '#testing/helpers/factories/model-cache.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { createTempDir, withTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor, cliDetectionsFor } from '#testing/helpers/factories/detection.js';
import { writeConfigYaml, writeConfigYamlText } from '#testing/helpers/config-io.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { _resetMouseZones } from '../../../src/lib/terminal/mouse-zones.js';
import { listRowLead } from '../../../src/components/list-row/lead.js';
import { configStore } from '../../../src/stores/project/config.js';
import { detectionStore } from '../../../src/stores/discovery/detection.js';
import { modelCacheStore } from '../../../src/stores/discovery/model-cache/state.js';
import { overlayStore } from '../../../src/stores/ui/overlay.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { feedbackStore } from '../../../src/stores/ui/feedback.js';
import { CREW_SEAT_LABELS } from '../../../src/core/crew/identity.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { formatModelName } from '../../../src/core/providers/model-display.js';
import {
  CLI_READINESS_STATES,
  type CliToolDetection,
  type ProviderDetection,
} from '../../../src/core/discovery/detection/tool.js';
import { IMPLEMENTER_API_PROVIDER_IDS } from '../../../src/core/providers/api-catalog.js';
import { getProviderDisplayName } from '../../../src/core/providers/catalog.js';
import {
  CLI_TOOL_CATALOG,
  CLI_TOOL_IDS,
  isListedCliTool,
  PLANNER_CLI_TOOL_IDS,
} from '../../../src/core/runners/cli-tool/catalog.js';
import {
  buildRightModels,
  countModelOptions,
} from '../../../src/features/runners/model-catalog/catalog.js';
import {
  assemblePickerDescriptors,
  buildPickerOptions,
  type PickerOption,
} from '../../../src/features/runners/model-catalog/options.js';
import { deriveModelCatalogCapability } from '../../../src/features/runners/model-catalog/posture.js';
import type { ModelOption } from '../../../src/features/runners/model-catalog/recency.js';
import { formatPickerStatusLabel } from '../../../src/core/readiness/cli-remediation.js';
import { PickerView } from '../../../src/features/runners/picker/view.js';
import type { PickerActions } from '../../../src/features/runners/picker/use-actions.js';
import type { PickerCatalog } from '../../../src/features/runners/picker/use-catalog.js';
import { ToolModelPicker } from '../../../src/app/overlays/runners.js';
import { SettingsOverlay } from '../../../src/app/overlays/settings.js';

const ENTER = '\r';
const BACKSPACE = '\u007f';
const ARROW_DOWN = '\u001b[B';
type Viewport = Readonly<{ cols: number; rows: number }>;
const VIEWPORT: Viewport = { cols: 140, rows: 40 };
const WIDE_VIEWPORT: Viewport = { cols: 200, rows: 40 };

function pickerItem(
  item: Omit<PickerOption, 'modelCapability'> & { modelPolicy: PickerOption['modelPolicy'] },
  automatic = false,
): PickerOption {
  return {
    ...item,
    modelCapability: deriveModelCatalogCapability(item.modelPolicy, automatic),
  };
}

function makeActions(overrides: Partial<PickerActions> = {}): PickerActions {
  return {
    confirm: async () => {},
    confirmProviderSelection: async () => {},
    leftChange: () => {},
    deleteRight: async () => {},
    chooseContract: () => {},
    customCommand: async () => {},
    customModel: async () => {},
    openCustomModel: () => {},
    browseCatalog: () => {},
    closeOverlay: () => {},
    ...overrides,
  };
}

function readyCliDetections(): CliToolDetection[] {
  return cliDetectionsFor('ready', CLI_TOOL_IDS);
}

function readyImplementerDetections(): ProviderDetection[] {
  return IMPLEMENTER_API_PROVIDER_IDS.map((provider) => ({
    provider,
    available: true,
    isLocal: provider === 'ollama' || provider === 'lm-studio',
    hasKey: true,
    models: [{ id: `${provider}-fixture-model`, contextLength: 8192 }],
  }));
}

function seedReadyDetection(): void {
  detectionStore.setDetection({
    cliTools: readyCliDetections(),
    providers: readyImplementerDetections(),
  });
  for (const provider of IMPLEMENTER_API_PROVIDER_IDS) {
    modelCacheStore.setProviderModels(provider, [
      { id: `${provider}-fixture-model`, contextLength: 8192 },
    ]);
  }
}

function leftToolZoneIds(viewport: Viewport = VIEWPORT): string[] {
  return [...collectClickableZones(viewport).keys()]
    .filter((id) => id.startsWith('runner-left:'))
    .map((id) => id.slice('runner-left:'.length));
}

/** The row keys of the right column zones, without the tool key that each zone id holds. */
function rightModelZoneIds(viewport: Viewport = VIEWPORT): string[] {
  return [...collectClickableZones(viewport).keys()]
    .filter((id) => id.startsWith('runner-right:'))
    .map((id) => id.slice('runner-right:'.length).replace(/^[^:]*:/, ''));
}

function catalogForItem(
  role: 'planner' | 'implementer',
  items: PickerOption[],
  item: PickerOption,
  rightModels: ModelOption[] = [],
  focusModels = false,
): PickerCatalog {
  return pickerCatalog({
    items,
    rightModels,
    currentItem: item,
    selectedItemId: item.id,
    initialLeftIdx: items.findIndex((candidate) => candidate.id === item.id),
    focusModels,
    roleLabel: role === 'planner' ? 'Planner' : 'Implementer',
    currentModel: item.isCurrent ? rightModels[0]?.id : undefined,
    persistedModel: rightModels[0]?.id,
    modelCounts: countModelOptions(rightModels),
    catalogDiagnostic: undefined,
    currentCommand: undefined,
    currentCommandKind: undefined,
    customModels: [],
    discovery: { cold: false, refreshing: false },
    setCurrentItem: () => {},
  });
}

// A failing expect skips the unmount in a test body, and the leaked Ink tree keeps
// re-registering its row zones over later tests' click targets. The afterEach backstop
// unmounts whether or not the body reached its own unmount, which Ink makes idempotent.
const mounted: Array<() => void> = [];

function mount(element: ReactElement, viewport?: Viewport) {
  const ui = renderFeature(element, viewport);
  mounted.push(ui.unmount);
  return ui;
}

async function renderPicker(role: 'planner' | 'implementer', viewport: Viewport = VIEWPORT) {
  overlayStore.open(role === 'planner' ? 'planner-picker' : 'implementer-picker');
  const ui = mount(<ToolModelPicker slot="seat" role={role} />, viewport);
  await flushEffects();
  return ui;
}

function frameText(ui: ReturnType<typeof renderFeature>): string {
  return stripAnsiStyles(ui.lastFrame() ?? '');
}

const RAPID_TOOL_MODEL = {
  cursor: 'cursor-only-model',
  codex: 'codex-only-model',
} as const;

type RapidTool = keyof typeof RAPID_TOOL_MODEL;

function otherRapidTool(tool: RapidTool): RapidTool {
  return tool === 'cursor' ? 'codex' : 'cursor';
}

function rapidToolModelLabel(tool: RapidTool): string {
  return formatModelName(RAPID_TOOL_MODEL[tool]);
}

function activeLeftTool(frame: string): RapidTool | undefined {
  const marker = listRowLead('active');
  for (const line of stripAnsiStyles(frame).split('\n')) {
    if (line.includes(`${marker}${CLI_TOOL_CATALOG.cursor.displayName}`)) return 'cursor';
    if (line.includes(`${marker}${CLI_TOOL_CATALOG.codex.displayName}`)) return 'codex';
  }
  return undefined;
}

describe('runner picker semantics integration', () => {
  beforeEach(() => {
    resetAllStores();
    // A picker render must never read the operator's `~/.claude.json`; the reader memoises, so
    // the pin goes on right after the reset that dropped the previous one.
    modelCacheStore.__testSetClaudeCodeModelOptions(PINNED_CLAUDE_CODE_OPTIONS);
    _resetMouseZones();
    terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
    // The picker reloads the config from disk when it opens, so the project folder must exist.
    configStore.__testReset({
      projectDir: createTempDir('picker-semantics'),
      config: makeConfig(),
    });
  });

  afterEach(() => {
    while (mounted.length > 0) mounted.pop()?.();
    vi.restoreAllMocks();
  });

  it.each([undefined, 'seat:plan'])(
    'returns Escape from the fallback picker to the BUILD fallback row from focus %s',
    async (focus) => {
      seedReadyDetection();
      overlayStore.open('settings', focus);
      const settings = mount(<SettingsOverlay />, VIEWPORT);
      await flushEffects();
      for (let index = 0; index < 4; index += 1) {
        settings.stdin.write(ARROW_DOWN);
        await flushEffects();
      }
      expect(frameText(settings)).toContain('BUILD fallback');
      settings.stdin.write(ENTER);
      await flushEffects();
      expect(overlayStore.get().active).toBe('implementer-fallback-picker');
      settings.unmount();

      const picker = mount(<ToolModelPicker slot="fallback" role="implementer" />, VIEWPORT);
      await flushEffects();
      picker.stdin.write('\u001b');
      await flushEffects();
      expect(overlayStore.get()).toMatchObject({ active: 'settings', focus: 'fallback:build' });
      picker.unmount();

      const returned = mount(<SettingsOverlay />, VIEWPORT);
      await flushEffects();
      expect(frameText(returned)).toContain('BUILD fallback');
      expect(frameText(returned)).toContain('⏎ change fallback');
    },
  );

  describe('role membership and catalog parity', () => {
    it('projects planner and implementer catalogs independently with matching row counts', async () => {
      seedReadyDetection();
      const snapshot = {
        cliTools: detectionStore.get().cliTools,
        providers: detectionStore.get().providers,
        hasApiKeyOverride: () => true,
      };
      const descriptors = assemblePickerDescriptors();
      const plannerCatalog = buildPickerOptions('planner', descriptors, snapshot, undefined);
      const implementerCatalog = buildPickerOptions(
        'implementer',
        descriptors,
        snapshot,
        undefined,
      );

      const plannerUi = await renderPicker('planner');
      const plannerZones = leftToolZoneIds();
      expect(plannerZones).toHaveLength(plannerCatalog.length);
      expect(plannerZones).toEqual(expect.arrayContaining(plannerCatalog.map((item) => item.id)));
      expect(plannerZones).toContain('cursor');
      expect(plannerZones).toContain('antigravity');
      expect(plannerCatalog.map((item) => item.id).toSorted()).toEqual(
        PLANNER_CLI_TOOL_IDS.filter(isListedCliTool).toSorted(),
      );
      plannerUi.unmount();

      const implementerUi = await renderPicker('implementer');
      const implementerZones = leftToolZoneIds();
      expect(implementerZones).toHaveLength(implementerCatalog.length);
      expect(implementerZones).toEqual(
        expect.arrayContaining(implementerCatalog.map((item) => item.id)),
      );
      expect(implementerZones).toContain('cursor');
      expect(implementerZones).toContain('antigravity');
      // The local services run when a config names them, but no seat lane offers a row for one.
      for (const id of IMPLEMENTER_API_PROVIDER_IDS) {
        expect(implementerZones).not.toContain(id);
        expect(plannerZones).not.toContain(id);
      }
      implementerUi.unmount();
    });
  });

  describe('status projection and ink labels', () => {
    for (const state of CLI_READINESS_STATES) {
      it(`maps CLI ${state} to one semantic status label in the picker frame`, async () => {
        const descriptors = assemblePickerDescriptors();
        const options = buildPickerOptions(
          'implementer',
          descriptors,
          { cliTools: [cliDetectionFor(state, 'codex')], providers: [] },
          undefined,
        );
        const codex = options.find((item) => item.id === 'codex');
        expect(codex).toBeDefined();
        if (!codex) return;

        const label = formatPickerStatusLabel(codex.status);
        const ui = mount(
          <PickerView
            slot="seat"
            role="implementer"
            catalog={catalogForItem('implementer', options, codex, [], true)}
            actions={makeActions()}
          />,
        );
        await flushEffects();
        const frame = frameText(ui);
        if (label) {
          expect(frame).toContain(label);
          expect(codex.status.remediation).toBeTruthy();
        } else {
          expect(codex.status.state).toBe('ready');
          expect(codex.available).toBe(true);
          expect(frame).toContain('OpenAI Codex CLI');
        }
        ui.unmount();
      });
    }

    it('renders API offline semantics from detection-backed picker state', async () => {
      // No picker row offers a local service, so the view renders the projected options directly.
      const options = buildPickerOptions(
        'implementer',
        LOCAL_API_DESCRIPTORS,
        {
          cliTools: [],
          providers: [
            {
              provider: 'lm-studio',
              available: false,
              isLocal: true,
              hasKey: false,
            },
            {
              provider: 'ollama',
              available: false,
              isLocal: true,
              error: 'Ollama is not running',
            },
          ],
        },
        undefined,
      );
      const cursorOnto = async (id: string): Promise<string> => {
        const item = options.find((option) => option.id === id);
        if (!item) throw new Error(`no implementer option for "${id}"`);
        const ui = mount(
          <PickerView
            slot="seat"
            role="implementer"
            catalog={catalogForItem('implementer', options, item)}
            actions={makeActions()}
          />,
        );
        await flushEffects();
        const frame = frameText(ui);
        ui.unmount();
        return frame;
      };

      const lmStudioFrame = await cursorOnto('lm-studio');
      expect(lmStudioFrame).toContain('Unavailable');
      // A local server's row now opens its connection form, so its remedy is on that
      // row's card: the instruction for starting the server, broken on words to the
      // card's own width. The probe's own diagnostic waits in the form, under a check.
      expect(lmStudioFrame).toContain('Start the LM Studio');
      expect(lmStudioFrame).toContain('local server');
      const ollamaFrame = await cursorOnto('ollama');
      expect(ollamaFrame).toContain('Unavailable');
      expect(ollamaFrame).toContain('Run `ollama serve`');
    });

    it('shows a configured server check without offline advice for the pending connection', async () => {
      const connection = {
        role: 'implementer',
        provider: 'lm-studio',
        contextKey: 'test-lm-studio',
      } as const;
      detectionStore.beginRefresh({
        contexts: {
          readiness: 'readiness',
          cliModels: 'cli-models',
          modelsDev: 'models-dev',
          configuredProviders: [connection],
        },
      });
      const { refresh } = detectionStore.get();
      const options = buildPickerOptions(
        'implementer',
        LOCAL_API_DESCRIPTORS,
        { cliTools: [], providers: [], ...refresh },
        undefined,
      );
      const item = options.find(({ id }) => id === 'lm-studio');
      if (item === undefined) throw new Error('Missing LM Studio option');
      const ui = mount(
        <PickerView
          slot="seat"
          role="implementer"
          catalog={catalogForItem('implementer', options, item)}
          actions={makeActions()}
        />,
      );
      try {
        await flushEffects();
        const frame = frameText(ui);
        expect(frame).toContain('Checking the server…');
        expect(frame).not.toContain('Start the LM Studio');
      } finally {
        ui.unmount();
      }
    });
  });

  describe('broken current recovery', () => {
    it('keeps the configured runner visible with remediation and allows replacement', async () => {
      await withTempDir('picker-broken-current', async (projectDir) => {
        configStore.load(projectDir);
        configStore.__testReset({
          projectDir,
          config: makeConfig({
            planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
          }),
        });
        const broken = cliDetectionFor('incompatible', 'claude-code');
        detectionStore.setDetection({
          cliTools: [broken, cliDetectionFor('ready', 'codex')],
          providers: [],
        });

        const ui = await renderPicker('planner');
        const frame = frameText(ui);
        expect(frame).toContain('Claude Code CLI');
        expect(frame).toContain('Incompatible');
        // The byline truncates to the viewport, so match the opening of the
        // producer's own remediation rather than a hand-written copy of it.
        expect(frame).toContain(
          (detectionPresentation(broken).diagnostic.remediation ?? '').slice(0, 20),
        );
        expect(detectionPresentation(broken).diagnostic.remediation).toBeTruthy();

        await flushEffects();
        ui.stdin.write('codex');
        await flushEffects();
        ui.stdin.write(ENTER);
        await flushEffects();
        ui.stdin.write(ENTER);
        await flushEffects();

        // The file lands before the save settles: the write still reads it back, syncs the
        // directory and drops its lock, and only then does the commit announce the seat.
        await vi.waitFor(() => {
          expect(feedbackStore.get().message).toContain(
            `Saved ${CREW_SEAT_LABELS.plan} · OpenAI Codex CLI`,
          );
          expect(loadConfig(projectDir).config.planner).toMatchObject({
            kind: 'cli',
            tool: 'codex',
          });
        });
        ui.unmount();
      });
    });
  });

  describe('model policy semantics', () => {
    it('reflects auto-only and backend-default guidance, and pins policy:none falling through to the detection-fallback copy', async () => {
      const readyPermissions = {
        directWrite: false,
        network: true,
        shell: false,
        automaticApproval: false,
        sandbox: 'none' as const,
      };

      const policies: Array<{
        item: PickerOption;
        headline: string;
        detail?: string;
        allowsCustom: boolean;
      }> = [
        {
          item: pickerItem({
            id: 'codex',
            displayName: 'OpenAI Codex CLI',
            kind: 'cli',
            roles: ['planner', 'implementer'],
            modelPolicy: 'auto-only',

            permissions: readyPermissions,
            status: { state: 'ready', remediation: null },
            available: true,
          }),
          headline: 'Model chosen by the tool',
          allowsCustom: false,
        },
        {
          item: pickerItem({
            id: 'kilo-code',
            displayName: 'Kilo Code CLI',
            kind: 'cli',
            roles: ['planner', 'implementer'],
            modelPolicy: 'backend-default',

            permissions: readyPermissions,
            status: { state: 'ready', remediation: null },
            available: true,
          }),
          headline: 'Model chosen by the tool',
          allowsCustom: false,
        },
        {
          item: pickerItem({
            id: 'copilot',
            displayName: 'GitHub Copilot CLI',
            kind: 'cli',
            roles: ['planner', 'implementer'],
            modelPolicy: 'none',

            permissions: readyPermissions,
            status: { state: 'ready', remediation: null },
            available: true,
          }),
          headline: 'No models detected',
          detail: 'Press ctrl+r to refresh detection',
          allowsCustom: false,
        },
        {
          item: pickerItem({
            id: 'opencode',
            displayName: 'OpenCode CLI',
            kind: 'cli',
            roles: ['planner', 'implementer'],
            modelPolicy: 'per-call',

            permissions: readyPermissions,
            status: { state: 'ready', remediation: null },
            available: true,
          }),
          headline: 'No models detected',
          detail: 'Press ctrl+r to refresh detection',
          allowsCustom: true,
        },
      ];

      for (const { item, headline, detail, allowsCustom } of policies) {
        const ui = mount(
          <PickerView
            slot="seat"
            role="implementer"
            catalog={catalogForItem('implementer', [item], item, [], true)}
            actions={makeActions()}
          />,
        );
        await flushEffects();
        const frame = frameText(ui);
        expect(frame).toContain(headline);
        if (detail) expect(frame).toContain(detail);
        if (allowsCustom) {
          expect(frame).toContain('Add custom model');
        } else {
          expect(frame).not.toContain('Add custom model');
        }
        ui.unmount();
      }
    });

    it('leads a cli BUILD column with the price-routing row above the Auto row', async () => {
      const item = pickerItem(
        {
          id: 'codex',
          displayName: 'OpenAI Codex CLI',
          kind: 'cli',
          roles: ['planner', 'implementer'],
          modelPolicy: 'auto-only',

          permissions: {
            directWrite: false,
            network: true,
            shell: false,
            automaticApproval: false,
            sandbox: 'none',
          },
          status: { state: 'ready', remediation: null },
          available: true,
        },
        true,
      );
      const rightModels = buildRightModels({
        role: 'implementer',
        customModels: [],
        currentItem: item,
      });
      // `auto` hands the choice to the tool itself (F-001).
      expect(rightModels).toEqual([{ id: 'auto' }]);

      const ui = mount(
        <PickerView
          slot="seat"
          role="implementer"
          catalog={catalogForItem('implementer', [item], item, rightModels, true)}
          actions={makeActions()}
        />,
      );
      await flushEffects();
      const frame = frameText(ui);
      // The Auto row in the Models column, named as what it does.
      expect(frame).toContain('auto');
      expect(frame).not.toContain('Add custom model');
      ui.unmount();

      // With the tool column focused the Auto row still names itself.
      const guidanceUi = mount(
        <PickerView
          slot="seat"
          role="implementer"
          catalog={catalogForItem('implementer', [item], item, rightModels, false)}
          actions={makeActions()}
        />,
      );
      await flushEffects();
      const guidanceFrame = frameText(guidanceUi);
      expect(guidanceFrame).toContain('auto');
      expect(guidanceFrame).not.toContain('Default');
      guidanceUi.unmount();
    });

    it('shows custom-capable empty guidance and discovered model counts independently', async () => {
      const customEndpoint = pickerItem({
        id: 'custom-endpoint',
        displayName: 'Custom endpoint',
        kind: 'api',
        roles: ['planner', 'implementer'],
        modelPolicy: 'per-call',

        permissions: {
          directWrite: false,
          network: true,
          shell: false,
          automaticApproval: false,
          sandbox: 'none',
        },
        status: { state: 'ready', remediation: null },
        available: true,
      });
      const emptyUi = mount(
        <PickerView
          slot="seat"
          role="planner"
          catalog={catalogForItem('planner', [customEndpoint], customEndpoint, [], true)}
          actions={makeActions()}
        />,
      );
      await flushEffects();
      const emptyFrame = frameText(emptyUi);
      expect(emptyFrame).toContain('No models detected');
      expect(emptyFrame).toContain('refresh detection');
      expect(emptyFrame).toContain('Add custom model');
      emptyUi.unmount();

      const discovered = [
        {
          id: 'gpt-4o',
          contextLength: 128_000,
          isDetected: true,
          membership: 'confirmed' as const,
        },
      ];
      const discoveredUi = mount(
        <PickerView
          slot="seat"
          role="planner"
          catalog={catalogForItem('planner', [customEndpoint], customEndpoint, discovered, false)}
          actions={makeActions()}
        />,
      );
      await flushEffects();
      const discoveredFrame = frameText(discoveredUi);
      expect(discoveredFrame).toContain('1 model');
      expect(discoveredFrame).toContain('GPT-4o');
      discoveredUi.unmount();
    });
  });

  describe('duplicate model identity', () => {
    it('renders one row for merged custom, bundled, and detected model IDs', async () => {
      const codex = buildPickerOptions(
        'planner',
        assemblePickerDescriptors(),
        { cliTools: [cliDetectionFor('ready', 'codex')], providers: [] },
        undefined,
      ).find((item) => item.id === 'codex');
      expect(codex).toBeDefined();
      if (!codex) return;

      const mergedModels = buildRightModels({
        role: 'planner',
        customModels: ['gpt-5.4'],
        currentItem: codex,
        cache: {
          getModelsDevCatalog: () => null,
          getProviderModels: () => [{ id: 'gpt-5.4' }, { id: 'runtime-only-model' }],
        },
      });
      expect(mergedModels.filter((model) => model.id === 'gpt-5.4')).toHaveLength(1);

      configStore.__testReset({
        projectDir: '/tmp/project',
        config: makeConfig({
          planner: { kind: 'cli', tool: 'codex', model: 'gpt-5.4', customModels: ['gpt-5.4'] },
        }),
      });
      detectionStore.setDetection({
        cliTools: [cliDetectionFor('ready', 'codex')],
        providers: [],
      });
      expect(
        seedStaleDiscovery({
          providers: [],
          cliTools: [cliDetectionFor('ready', 'codex')],
          fetchedAt: 40,
          validatedAt: 50,
          generation: 1,
          requestId: 1,
          contexts: {
            readiness: 'picker-readiness',
            modelsDev: 'picker-models-dev',
            cliModels: 'picker-cli-models',
          },
          cliCatalogs: [
            {
              tool: 'codex',
              models: [{ id: 'gpt-5.4' }, { id: 'runtime-only-model' }],
              probedAt: 40,
            },
          ],
        }),
      ).toBe(true);

      const ui = await renderPicker('planner');
      ui.stdin.write('codex');
      await flushEffects();
      await vi.waitFor(() => {
        const modelZones = rightModelZoneIds();
        expect(modelZones.filter((id) => id === 'model:gpt-5.4')).toHaveLength(1);
        expect(modelZones).toContain('model:runtime-only-model');
      });
      ui.unmount();
    });
  });

  describe('rapid tool selection', () => {
    it('never shows models from the previously selected tool during rapid input', async () => {
      const request = detectionStore.beginRefresh({
        contexts: { readiness: 'r', modelsDev: 'm', cliModels: 'c' },
      });
      detectionStore.publish({
        request,
        result: {
          providers: [],
          cliTools: readyCliDetections(),
          catalog: null,
          cliModels: [
            {
              connection: { tool: 'codex', contextKey: 'c' },
              outcome: { kind: 'success', value: [{ id: 'codex-only-model' }] },
            },
            {
              connection: { tool: 'cursor', contextKey: 'c' },
              outcome: { kind: 'success', value: [{ id: 'cursor-only-model' }] },
            },
          ],
          generation: 1,
        },
      });

      const ui = await renderPicker('implementer');
      const seenTools = new Set<RapidTool>();
      let consumedFrames = ui.frames.length;
      let query = '';

      const checkKey = (): void => {
        const frames = ui.frames.slice(consumedFrames);
        consumedFrames = ui.frames.length;
        for (const frame of frames) {
          const tool = activeLeftTool(frame);
          if (tool === undefined) continue;
          seenTools.add(tool);
          const text = stripAnsiStyles(frame);
          expect(text, tool).toContain(rapidToolModelLabel(tool));
          expect(text, tool).not.toContain(rapidToolModelLabel(otherRapidTool(tool)));
        }
        const latest = frames.at(-1);
        const settledTool = latest === undefined ? undefined : activeLeftTool(latest);
        if (settledTool === undefined) return;
        const zoneIds = rightModelZoneIds();
        expect(zoneIds, settledTool).toContain(`model:${RAPID_TOOL_MODEL[settledTool]}`);
        expect(zoneIds, settledTool).not.toContain(
          `model:${RAPID_TOOL_MODEL[otherRapidTool(settledTool)]}`,
        );
      };

      const selectById = async (id: string): Promise<void> => {
        for (let index = 0; index < query.length; index++) {
          ui.stdin.write(BACKSPACE);
          await flushEffects();
          checkKey();
        }
        for (const character of id) {
          ui.stdin.write(character);
          await flushEffects();
          checkKey();
        }
        query = id;
      };

      for (const tool of ['cursor', 'codex', 'cursor', 'codex'] as const) {
        const other = tool === 'cursor' ? 'codex' : 'cursor';
        await selectById(tool);
        await vi.waitFor(() => {
          const ids = rightModelZoneIds();
          expect(ids).toContain(`model:${tool}-only-model`);
          expect(ids).not.toContain(`model:${other}-only-model`);
        });
      }

      const finalFrame = frameText(ui);
      expect(finalFrame).toContain(rapidToolModelLabel('codex'));
      expect(finalFrame).not.toContain(rapidToolModelLabel('cursor'));
      expect([...seenTools].toSorted()).toEqual(['codex', 'cursor']);

      ui.unmount();
    });
  });

  describe('persisted selection', () => {
    describe.each([
      { block: 'omitted', yaml: 'version: 3\n' },
      { block: 'null', yaml: 'version: 3\nimplementer:\n' },
    ])('an existing config with a $block BUILD block', ({ yaml }) => {
      it.each([
        { change: 'model on the default tool', tool: 'claude-code', model: 'sonnet' },
        { change: 'tool within the CLI kind', tool: 'codex', model: 'auto' },
      ] as const)('saves and reloads a changed $change', async ({ tool, model }) => {
        await withTempDir('picker-persist-implicit-build', async (projectDir) => {
          writeConfigYamlText(projectDir, yaml);
          configStore.load(projectDir);
          detectionStore.setDetection({
            cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
            providers: [],
          });

          const ui = await renderPicker('implementer');
          ui.stdin.write(tool);
          await flushEffects();
          ui.stdin.write(ENTER);
          await flushEffects();
          if (model === 'sonnet') {
            const select = collectClickableZones(VIEWPORT).get(
              `runner-right:${tool}:model:${model}`,
            );
            if (!select) throw new Error(`The picker did not list ${model}: ${frameText(ui)}`);
            select();
            await flushEffects();
          }
          ui.stdin.write(ENTER);
          await vi.waitFor(() => expect(feedbackStore.get().message).not.toBeNull());
          expect(feedbackStore.get().message).toContain(`Saved ${CREW_SEAT_LABELS.build}`);
          ui.unmount();

          expect(loadConfig(projectDir).config.implementer).toMatchObject({
            kind: 'cli',
            tool,
            model,
          });
        });
      });
    });

    it('writes the confirmed planner and implementer choices to disk', async () => {
      await withTempDir('picker-persist', async (projectDir) => {
        configStore.load(projectDir);
        detectionStore.setDetection({
          cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
          providers: [],
        });

        const plannerUi = await renderPicker('planner');
        await flushEffects();
        plannerUi.stdin.write('claude-code');
        await flushEffects();
        plannerUi.stdin.write(ENTER);
        await flushEffects();
        plannerUi.stdin.write(ENTER);
        await flushEffects();
        plannerUi.unmount();

        // Each save must settle before the next step: one still in flight hands the next
        // seat a stale revision, or loses its directory to the temp-dir cleanup.
        await vi.waitFor(() => {
          expect(feedbackStore.get().message).toContain(
            `Saved ${CREW_SEAT_LABELS.plan} · Claude Code CLI`,
          );
          expect(loadConfig(projectDir).config.planner).toMatchObject({
            kind: 'cli',
            tool: 'claude-code',
          });
        });

        const implementerUi = await renderPicker('implementer');
        await flushEffects();
        implementerUi.stdin.write('codex');
        await flushEffects();
        implementerUi.stdin.write(ENTER);
        await flushEffects();
        implementerUi.stdin.write(ENTER);
        await flushEffects();
        implementerUi.unmount();

        await vi.waitFor(() => {
          expect(feedbackStore.get().message).toContain(
            `Saved ${CREW_SEAT_LABELS.build} · OpenAI Codex CLI`,
          );
          expect(loadConfig(projectDir).config.implementer).toMatchObject({
            kind: 'cli',
            tool: 'codex',
          });
          expect(loadConfig(projectDir).config.implementer.model).toBeTruthy();
        });
      });
    });

    it.each([
      { branch: 'printable input', keys: ['codex'] },
      { branch: 'backspace', keys: ['codexz', BACKSPACE] },
    ])(
      'keeps the configured model when a $branch filter re-selects the configured tool',
      async ({ keys }) => {
        await withTempDir('picker-filter-model', async (projectDir) => {
          writeConfigYaml(projectDir, {
            planner: { kind: 'cli', tool: 'codex', model: 'gpt-5.4' },
          });
          configStore.load(projectDir);
          detectionStore.setDetection({
            cliTools: [cliDetectionFor('ready', 'claude-code'), cliDetectionFor('ready', 'codex')],
            providers: [],
          });

          const ui = await renderPicker('planner');
          for (const keystroke of keys) {
            await flushEffects();
            ui.stdin.write(keystroke);
            await flushEffects();
          }
          expect(frameText(ui)).not.toContain('Claude Code');
          await flushEffects();
          ui.stdin.write(ENTER); // the filtered tool; the model column resets to the configured row
          await flushEffects();
          // The configured row keeps the selection. Enter opens that row's own axes; the
          // expansion is the settled state the walk below needs, and the commit assertion
          // after the walk pins the model those axes belonged to.
          expect(frameText(ui)).toContain('GPT-5.4');
          ui.stdin.write(ENTER);
          // The picker title names `effort` in every frame; only the child row hangs off a branch.
          await vi.waitFor(() => {
            const frame = frameText(ui);
            expect(
              [glyph('treeBranch'), glyph('treeLast')].some((lead) =>
                frame.includes(`${lead}${glyph('divider')} effort`),
              ),
            ).toBe(true);
          });
          // Selecting the already-configured tool saved nothing; the receipt below belongs to
          // the confirmation walk, not to the filter's tool select.
          expect(feedbackStore.get().message).toBeNull();
          ui.stdin.write(ENTER);
          await flushEffects();
          ui.unmount();

          await vi.waitFor(() => {
            expect(feedbackStore.get().message).toContain(
              `Saved ${CREW_SEAT_LABELS.plan} · OpenAI Codex CLI`,
            );
          });
          expect(loadConfig(projectDir).config.planner).toMatchObject({
            kind: 'cli',
            tool: 'codex',
            model: 'gpt-5.4',
          });
        });
      },
    );
  });

  describe('generic admitted descriptor rendering', () => {
    it('renders every admitted CLI and API descriptor through shared semantic fields', async () => {
      seedReadyDetection();
      // The capability strip is the part of the byline truncation cuts first,
      // so the whole strip is only on screen when the byline fits: a terminal
      // at the widest overlay density, and a models.dev lane that has settled
      // instead of spending that width on its own progress note.
      modelCacheStore.hydrateModelsDevCatalog({ catalog: {}, fetchedAt: 1, validatedAt: 1 });
      terminalSizeStore.__testReset({ ...WIDE_VIEWPORT, isSmall: false });
      const ui = await renderPicker('implementer', WIDE_VIEWPORT);
      const frame = frameText(ui);

      const admitted = assemblePickerDescriptors().filter(
        (entry): entry is Extract<typeof entry, { kind: 'cli' | 'api' }> =>
          entry.kind === 'cli' || entry.kind === 'api',
      );

      for (const entry of admitted) {
        if (entry.kind === 'cli') {
          expect(frame).toContain(entry.descriptor.displayName);
          continue;
        }
        expect(frame).toContain(getProviderDisplayName(entry.descriptor.id));
      }

      collectClickableZones(WIDE_VIEWPORT).get('runner-left:claude-code')?.();
      await flushEffects();
      ui.stdin.write('\u001B[D');
      await flushEffects();
      // A CLI's own login decides how it authenticates, so the byline ends on
      // the capability strip: no billing word stands in for an unproven method.
      const byline =
        frameText(ui)
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line.startsWith('Claude Code CLI')) ?? '';
      expect(byline).toContain('cli sandbox · direct write · network · shell');
      expect(byline.endsWith('auto approval')).toBe(true);

      expect(leftToolZoneIds(WIDE_VIEWPORT)).toHaveLength(
        buildPickerOptions(
          'implementer',
          assemblePickerDescriptors(),
          {
            cliTools: detectionStore.get().cliTools,
            providers: detectionStore.get().providers,
            hasApiKeyOverride: () => true,
          },
          undefined,
        ).length,
      );

      ui.unmount();
    });
  });
});
