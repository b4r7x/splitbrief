import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planPresetRows } from '../../../../features/crew/preset-row.js';
import { boundHeadlessJsonRecord } from '../../../events/public-json.js';
import { buildRightModels } from '../../../../features/runners/model-catalog/catalog.js';
import { mkdirSync } from 'node:fs';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor, rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { realPickerOption } from '#testing/helpers/runner-picker.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { detectedSeatReady, selectDefaultCrew } from '../../../../core/crew/default.js';
import { deriveFallbackRows } from '../../../../core/crew/fallback.js';
import { formatSeatCandidateIdentity } from '../../../../core/crew/identity.js';
import { computeCrewPresets } from '../../../../core/crew/presets.js';
import type { CliToolDetection } from '../../../../core/discovery/detection/tool.js';
import type { CliProviderAuth } from '../../../../core/discovery/detection/auth.js';
import { getSplitbriefPath } from '../../../../core/paths.js';
import { formatPickerStatusLabel } from '../../../../core/readiness/cli-remediation.js';
import { recommendedSwapCandidate } from '../../../../core/recovery/resume-command.js';
import { formatSwapCandidateLabel } from '../../../../core/recovery/swap-candidate-label.js';
import { CLI_TOOL_CATALOG } from '../../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../../core/runners/cli-tool/types.js';
import { SOFT_SEP } from '../../../../core/separators.js';
import { deriveCliStatus } from '../../../../features/runners/model-catalog/status.js';
import { switchSeatOffer } from '../builders/switch-offer.js';
import { loadSeatDownSwapContext } from './swap-context.js';

const evidence = vi.hoisted(() => ({ detectRunnerEvidence: vi.fn() }));
vi.mock('../../../detection/runner-evidence/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/runner-evidence/detect.js')>()),
  ...evidence,
}));
const live = vi.hoisted(() => ({ detectAvailableCliTools: vi.fn() }));
vi.mock('../../../detection/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../detection/detect.js')>()),
  ...live,
}));

let dirs: string[] = [];

beforeEach(() => {
  vi.stubEnv('PATH', '');
  live.detectAvailableCliTools.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
  evidence.detectRunnerEvidence.mockReset();
  live.detectAvailableCliTools.mockReset();
});

type Row = Readonly<{
  name: string;
  tool: CliToolId;
  detection: CliToolDetection;
  models?: readonly { id: string }[];
  /** The fallback route the seat-level column reads; a provider-dependent tool names a provider. */
  route?: string;
  seatReady: boolean;
  fallbackNote?: string;
}>;

const READ: CliProviderAuth = {
  kind: 'read',
  facts: [{ provider: 'Anthropic', id: 'anthropic', source: 'oauth' }],
};
const EMPTY: CliProviderAuth = { kind: 'empty' };
const UNREAD: CliProviderAuth = { kind: 'unreadable', reason: 'exit-failure' };
const NOT_PROBED: CliProviderAuth = { kind: 'unreadable', reason: 'not-probed' };
const VERSION_MISMATCH: CliProviderAuth = { kind: 'unreadable', reason: 'version-mismatch' };

function providerRows(tool: 'opencode' | 'kilo-code'): Row[] {
  const gateway = `${CLI_TOOL_CATALOG[tool].command}/free`;
  const at = (
    state: Parameters<typeof cliDetectionFor>[0],
    providerAuth: CliProviderAuth,
    selectedModel?: string,
  ) => ({ ...cliDetectionFor(state, tool, { providerAuth }), selectedModel });
  const route = 'ollama/llama3';
  return [
    {
      name: `${tool} · ready · credential read`,
      tool,
      detection: at('ready', READ, 'anthropic/sonnet'),
      route: 'anthropic/sonnet',
      seatReady: true,
    },
    {
      name: `${tool} · ready · listing unread`,
      tool,
      detection: at('ready', UNREAD, route),
      route,
      seatReady: true,
    },
    {
      name: `${tool} · ready · selection unknown`,
      tool,
      detection: at('ready', READ),
      seatReady: true,
    },
    {
      name: `${tool} · unauthenticated · empty · no model list`,
      tool,
      detection: at('unauthenticated', EMPTY),
      route,
      seatReady: false,
      fallbackNote: 'Unverified',
    },
    {
      name: `${tool} · unauthenticated · empty · list serves ollama`,
      tool,
      detection: at('unauthenticated', EMPTY, route),
      models: [{ id: route }],
      route,
      seatReady: true,
    },
    {
      name: `${tool} · list serves ollama · selection unknown`,
      tool,
      detection: at('unauthenticated', EMPTY),
      models: [{ id: route }],
      route,
      seatReady: false,
    },
    {
      name: `${tool} · list serves ollama · providerless selection`,
      tool,
      detection: at('unauthenticated', EMPTY, 'llama3'),
      models: [{ id: route }],
      route: 'llama3',
      seatReady: false,
      fallbackNote: 'Choose a model',
    },
    {
      name: `${tool} · list serves ollama · gateway selected`,
      tool,
      detection: at('unauthenticated', EMPTY, gateway),
      models: [{ id: route }],
      route,
      seatReady: false,
    },
    {
      name: `${tool} · ready · selected route signed out`,
      tool,
      detection: at('ready', READ, route),
      models: [{ id: 'anthropic/sonnet' }],
      route,
      seatReady: true,
      fallbackNote: 'Needs sign-in',
    },
    {
      name: `${tool} · unauthenticated · empty · list serves only the gateway`,
      tool,
      detection: at('unauthenticated', EMPTY, gateway),
      models: [{ id: gateway }],
      route,
      seatReady: false,
      fallbackNote: 'Needs sign-in',
    },
    {
      name: `${tool} · unauthenticated · listing unread · list serves ollama`,
      tool,
      detection: at('unauthenticated', UNREAD, route),
      models: [{ id: route }],
      route,
      seatReady: false,
      fallbackNote: 'Unverified',
    },
    {
      name: `${tool} · unverified`,
      tool,
      detection: at('unverified', NOT_PROBED),
      route,
      seatReady: false,
    },
    {
      name: `${tool} · incompatible`,
      tool,
      detection: at('incompatible', VERSION_MISMATCH),
      route,
      seatReady: false,
      fallbackNote: 'Incompatible',
    },
    {
      name: `${tool} · unavailable`,
      tool,
      detection: cliDetectionFor('unavailable', tool),
      route,
      seatReady: false,
      fallbackNote: 'Unavailable',
    },
  ];
}

function fixedRows(tool: 'codex' | 'claude-code'): Row[] {
  return [
    { name: `${tool} · ready`, tool, detection: cliDetectionFor('ready', tool), seatReady: true },
    {
      name: `${tool} · unauthenticated`,
      tool,
      detection: cliDetectionFor('unauthenticated', tool),
      seatReady: false,
      fallbackNote: 'Needs sign-in',
    },
    ...(tool === 'codex'
      ? [
          {
            name: 'codex · unauthenticated · keyring',
            tool,
            detection: cliDetectionFor('unauthenticated', tool, { auth: 'keyring' }),
            seatReady: false,
            fallbackNote: 'Needs sign-in',
          },
        ]
      : []),
    {
      name: `${tool} · unverified`,
      tool,
      detection: cliDetectionFor('unverified', tool),
      seatReady: false,
    },
    {
      name: `${tool} · incompatible`,
      tool,
      detection: cliDetectionFor('incompatible', tool),
      seatReady: false,
      fallbackNote: 'Incompatible',
    },
    {
      name: `${tool} · unavailable`,
      tool,
      detection: cliDetectionFor('unavailable', tool),
      seatReady: false,
      fallbackNote: 'Unavailable',
    },
  ];
}

const ROWS: readonly Row[] = [
  ...providerRows('opencode'),
  ...providerRows('kilo-code'),
  ...fixedRows('codex'),
  ...fixedRows('claude-code'),
];

/** The halted seat runs a tool no row reads, so every row's tool is a candidate and no preset keeps it. */
const HALTED = { kind: 'cli', tool: 'cursor' } as const;

async function recoveryWord(row: Row) {
  const projectDir = createTempDir('rdy-explore');
  dirs.push(projectDir);
  mkdirSync(getSplitbriefPath(projectDir), { recursive: true });
  await rememberDetectedTools(
    projectDir,
    [row.detection],
    row.models === undefined
      ? []
      : [{ tool: row.tool, models: [...row.models], namesProject: true, probedAt: Date.now() }],
  );
  const config = makeConfig({ planner: HALTED, implementer: HALTED });
  writeConfig(projectDir, config);
  const context = await loadSeatDownSwapContext(
    { modelCache: undefined, signal: undefined, projectDir, seat: 'build', runner: HALTED, config },
    undefined,
  );
  const offer = switchSeatOffer(context);
  const candidate = offer?.candidates.find((item) => item.tool === row.tool);
  if (candidate === undefined || offer === undefined) {
    return { word: 'no row', readiness: undefined, recommendation: undefined };
  }
  const identity = formatSeatCandidateIdentity(candidate);
  const label = formatSwapCandidateLabel(candidate);
  const word = label === identity ? 'Ready' : label.slice(identity.length + SOFT_SEP.length);
  const issue = makeRecoveryIssue({ recommendedAction: 'switch-seat', switchSeat: offer });
  const recommendation = recommendedSwapCandidate(issue)?.tool;
  const record = boundHeadlessJsonRecord({
    type: 'recovery_required',
    sessionId: 'readiness-test',
    halt: 'seat-down',
    reason: 'runner-usage-limit',
    message: 'Choose a seat',
    availableActions: ['switch-seat'],
    recommendedAction: 'switch-seat',
    resumeCommand: 'splitbrief continue readiness-test',
    switchSeat: { seat: offer.seat, candidates: offer.candidates },
  });
  if (record.type !== 'recovery_required') throw new Error('Missing the recovery record');
  return {
    word,
    readiness: record.switchSeat?.candidates.find(({ tool }) => tool === row.tool)?.readiness,
    recommendation,
  };
}

async function surfaces(row: Row) {
  const cliCatalog = (tool: string) =>
    tool === row.tool && row.models !== undefined ? { models: [...row.models] } : undefined;
  const detection = { cliTools: [row.detection], providers: [], cliCatalog };
  const picker = formatPickerStatusLabel(deriveCliStatus(CLI_TOOL_CATALOG[row.tool], detection));
  const preset = computeCrewPresets({
    config: makeConfig({ planner: HALTED, implementer: HALTED }),
    detection,
  }).filter((item) =>
    [item.seats.planner, item.seats.implementer].some(
      (seat) => seat.kind === 'cli' && seat.tool === row.tool,
    ),
  );
  const fallbackNote = deriveFallbackRows({
    config: makeConfig({
      planner: HALTED,
      implementer: {
        ...HALTED,
        fallback: { tool: row.tool, ...(row.route !== undefined && { model: row.route }) },
      },
    }),
    cliTools: [row.detection],
    cliCatalog,
  }).find((item) => item.id === 'build')?.note;
  return {
    picker: picker ?? 'Ready',
    recovery: await recoveryWord(row),
    preset:
      preset.length === 0
        ? 'no preset'
        : preset.some((item) => item.notReady.some(({ tool }) => tool === row.tool))
          ? 'needs'
          : 'Ready',
    fallbackSeat: fallbackNote ?? 'Ready',
    modellessSeat: detectedSeatReady({ kind: 'cli', tool: row.tool }, detection)
      ? 'Ready'
      : 'not ready',
  };
}

describe('seat readiness', () => {
  it('keeps recovery tool labels in step with the picker', async () => {
    const mismatches: string[] = [];
    for (const row of ROWS) {
      const seen = await surfaces(row);
      if (seen.recovery.word !== 'no row' && seen.recovery.word !== seen.picker)
        mismatches.push(`${row.name}: picker ${seen.picker}, recovery ${seen.recovery.word}`);
    }
    expect(mismatches).toEqual([]);
  });

  it('applies the selected route to presets, fallbacks, modelless seats and recovery JSON', async () => {
    const mismatches: string[] = [];
    for (const row of ROWS) {
      const seen = await surfaces(row);
      const expected = {
        preset: row.tool === 'kilo-code' ? 'no preset' : row.seatReady ? 'Ready' : 'needs',
        fallbackSeat: row.fallbackNote ?? 'Ready',
        modellessSeat: row.seatReady ? 'Ready' : 'not ready',
        recommendation: row.seatReady ? row.tool : undefined,
        json: seen.picker === 'Unavailable' ? undefined : row.seatReady ? 'ready' : 'not-ready',
      };
      const actual = {
        preset: seen.preset,
        fallbackSeat: seen.fallbackSeat,
        modellessSeat: seen.modellessSeat,
        recommendation: seen.recovery.recommendation,
        json: seen.recovery.readiness,
      };
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        mismatches.push(
          `${row.name}: ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`,
        );
    }
    expect(mismatches).toEqual([]);
  });

  it.each([
    { suffix: 'list serves ollama · selection unknown', reason: 'OpenCode CLI · Choose a model' },
    { suffix: 'gateway selected', reason: 'OpenCode CLI · Needs sign-in' },
  ])('names what Setup needs when $suffix', ({ suffix, reason }) => {
    const row = providerRows('opencode').find(({ name }) => name.endsWith(suffix));
    if (row === undefined) throw new Error('Missing the unavailable seat fixture');
    const preset = computeCrewPresets({
      config: makeConfig(),
      detection: {
        cliTools: [cliDetectionFor('ready', 'claude-code'), row.detection],
        providers: [],
        cliCatalog: () => ({ models: [...(row.models ?? [])] }),
      },
    }).find(({ id }) => id === 'claude-plan-opencode-build');
    if (preset === undefined) throw new Error('Missing the OpenCode crew preset');
    const { lines } = planPresetRows([preset], 120, { focusedId: preset.id });
    expect(lines.map(({ description }) => description).join(' ')).toContain(reason);
  });

  it('admits the automatic OpenCode model offered in the picker when its route is served', () => {
    const row = providerRows('opencode').find(({ name }) => name.endsWith('list serves ollama'));
    if (row === undefined) throw new Error('Missing the served route fixture');
    const catalog = { models: [...(row.models ?? [])] };
    const detection = { cliTools: [row.detection], providers: [], cliCatalog: () => catalog };
    const item = realPickerOption('implementer', 'opencode');
    const options = buildRightModels({
      role: 'implementer',
      customModels: [],
      currentItem: item,
      hostModel: row.detection.selectedModel,
    });
    expect(options[0]).toMatchObject({ id: 'auto', detail: 'ollama/llama3' });
    expect({
      seatReady: detectedSeatReady({ kind: 'cli', tool: 'opencode', model: 'auto' }, detection),
      defaultBuild: selectDefaultCrew(detection)?.implementer,
    }).toEqual({ seatReady: true, defaultBuild: { kind: 'cli', tool: 'opencode' } });
  });
});
