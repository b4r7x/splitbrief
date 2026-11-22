import { activationOfRightRow } from '../right-column/policy.js';
import { buildRightRows } from './rows.js';
import { formatRouteAuth, formatRouteRemedy } from '../picker/route-auth.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { describe, expect, it } from 'vitest';
import { cliDetectionFor, detectionPresentation } from '#testing/helpers/factories/detection.js';
import { buildLeftItems } from '../picker/left-items.js';
import { formatPickerStatusLabel } from '../../../core/readiness/cli-remediation.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { CliProviderAuthFact } from '../../../core/discovery/detection/auth.js';
import type { CliToolDetection } from '../../../core/discovery/detection/tool.js';
import { deriveCliStatus, type PickerDetectionSnapshot } from './status.js';
import { buildPickerOptions } from './options.js';

describe('CLI picker rows', () => {
  it.each([
    { fact: 'ready', seat: 'planner', state: 'ready', label: undefined, fix: null },
    {
      fact: 'unavailable',
      seat: 'implementer',
      state: 'unavailable',
      label: 'Unavailable',
      fix: 'Install',
    },
    {
      fact: 'untrusted',
      seat: 'reviewer',
      state: 'untrusted',
      label: 'Untrusted',
      fix: 'outside the project',
    },
    {
      fact: 'incompatible',
      seat: 'fallback-planner',
      state: 'incompatible',
      label: 'Incompatible',
      fix: 'tested',
    },
    {
      fact: 'unverified version',
      seat: 'planner',
      state: 'unverified',
      label: 'Unverified',
      fix: 'Verify',
    },
    {
      fact: 'unverified auth',
      seat: 'implementer',
      state: 'unverified',
      label: 'Unverified',
      fix: 'Stored credentials',
    },
    {
      fact: 'signed out',
      seat: 'reviewer',
      state: 'unauthenticated',
      label: 'Needs sign-in',
      fix: 'Sign in',
    },
    {
      fact: 'keyring',
      seat: 'planner',
      state: 'unauthenticated',
      label: 'Needs sign-in',
      fix: 'cli_auth_credentials_store',
    },
    { fact: 'disabled', seat: 'implementer', state: 'disabled', label: 'Disabled', fix: 'Enable' },
  ] as const)('projects $fact for a $seat picker row', ({ fact, seat, state, label, fix }) => {
    const codex = cliDetectionFor(
      state,
      'codex',
      fact === 'unverified auth'
        ? { compatibility: 'compatible', auth: 'unknown' }
        : fact === 'keyring'
          ? { auth: 'keyring' }
          : {},
    );
    const descriptors = [
      { kind: 'cli', descriptor: CLI_TOOL_CATALOG.codex },
      { kind: 'cli', descriptor: CLI_TOOL_CATALOG['claude-code'] },
    ] as const;
    const role = seat === 'fallback-planner' ? 'planner' : seat;
    const slot = seat === 'fallback-planner' ? 'fallback' : 'seat';
    const runner = { kind: 'cli', tool: 'codex' } as const;
    const rawItems = buildPickerOptions(
      role,
      descriptors,
      { cliTools: [codex, cliDetectionFor('ready', 'claude-code')], providers: [] },
      undefined,
    );
    const config = makeConfig({ planner: runner, implementer: runner, reviewer: runner });
    const rows = buildLeftItems({ role, slot, rawItems, config, runner });
    const ids = rows.map(({ id }) => id);
    expect(ids.slice(-2)).toEqual(['claude-code', 'codex']);
    if (slot === 'fallback') expect(ids[0]).toBe('no-fallback');
    const option = rows.find((row) => row.id === 'codex');
    expect(option).toBeDefined();
    if (option === undefined) throw new Error('Missing Codex picker row');
    expect(option.available).toBe(state === 'ready');
    expect(formatPickerStatusLabel(option.status)).toBe(label);
    if (fix === null) expect(option.status.remediation).toBeNull();
    else expect(option.status.remediation).toContain(fix);
  });

  it.each([
    { provider: 'openrouter', label: 'signed in · oauth', remedy: undefined, ready: true },
    {
      provider: 'anthropic',
      label: 'needs sign-in',
      remedy: 'opencode auth login anthropic',
      ready: false,
    },
  ])(
    'projects the $provider route row for a BUILD picker',
    ({ provider, label, remedy, ready }) => {
      const providerAuth = {
        kind: 'read',
        facts: [{ provider: 'OpenRouter', source: 'oauth' }],
      } as const;
      const auth = { ...providerAuth, facts: [...providerAuth.facts] };
      const catalog = { models: [{ id: 'openrouter/haiku' }] };
      const routeIds = ['openrouter', 'anthropic'];
      const rows = buildRightRows({
        models: [
          { id: 'auto' },
          {
            id: 'haiku',
            variants: routeIds.map((prefix) => ({
              fullId: `${prefix}/haiku`,
              tag: prefix,
              providerPrefix: prefix,
            })),
          },
        ],
        expandedModelId: 'haiku',
        providerAuth: auth,
        catalog,
        tool: 'opencode',
        catalogLane: 'ready',
        persistedModel: 'anthropic/haiku',
        customModels: [],
        browseCatalog: false,
      });
      expect(rows.slice(0, 2)).toMatchObject([
        { kind: 'model', model: { id: 'auto' } },
        { kind: 'model', model: { id: 'haiku' } },
      ]);
      const routes = rows.filter((row) => row.kind === 'route');
      expect(routes.map((row) => row.variant.providerPrefix)).toEqual(routeIds);
      const route = routes.find((row) => row.variant.providerPrefix === provider);
      if (route === undefined) throw new Error('Missing BUILD route row');
      expect(formatRouteAuth(route)).toEqual({ word: label, dim: !ready });
      const guidance = formatRouteRemedy({
        auth: route.auth,
        toolName: 'OpenCode CLI',
        oracleCommand: 'opencode auth list',
        versions: undefined,
      });
      if (remedy === undefined) expect(guidance).toBeUndefined();
      else expect(guidance).toContain(remedy);
      expect(route.auth.kind).toBe(ready ? 'configured' : 'needs-sign-in');
      expect(activationOfRightRow(route, { tool: 'opencode', providerAuth: auth, catalog })).toBe(
        'confirm',
      );
    },
  );
});

const KILO_FACTS: readonly CliProviderAuthFact[] = [
  { provider: 'GitHub Copilot', source: 'oauth' },
  { provider: 'Alibaba Coding Plan', source: 'api' },
  { provider: 'OpenAI', source: 'env', envVar: 'OPENAI_API_KEY' },
];

function snapshot(detection: CliToolDetection): PickerDetectionSnapshot {
  return { cliTools: [detection], providers: [] };
}

describe('deriveCliStatus with per-provider facts', () => {
  it('resolves ready with the configured provider names when the listing has entries', () => {
    const detection = cliDetectionFor('ready', 'kilo-code', {
      providerAuth: { kind: 'read', facts: KILO_FACTS },
    });

    const status = deriveCliStatus(CLI_TOOL_CATALOG['kilo-code'], snapshot(detection));

    expect(status).toEqual({
      state: 'ready',
      remediation: null,
      configuredProviders: ['GitHub Copilot', 'Alibaba Coding Plan', 'OpenAI'],
    });
  });

  it('lists a provider once when it is stored and also recognized via an env var', () => {
    const detection = cliDetectionFor('ready', 'opencode', {
      providerAuth: {
        kind: 'read',
        facts: [
          { provider: 'OpenAI', source: 'oauth' },
          { provider: 'OpenCode Go', source: 'api' },
          { provider: 'Kimi For Coding', source: 'env', envVar: 'KIMI_API_KEY' },
          { provider: 'Ollama Cloud', source: 'env', envVar: 'OLLAMA_API_KEY' },
          { provider: 'OpenAI', source: 'env', envVar: 'OPENAI_API_KEY' },
        ],
      },
    });

    const status = deriveCliStatus(CLI_TOOL_CATALOG.opencode, snapshot(detection));

    expect(status).toEqual({
      state: 'ready',
      remediation: null,
      configuredProviders: ['OpenAI', 'OpenCode Go', 'Kimi For Coding', 'Ollama Cloud'],
    });
  });

  it('lets a non-empty listing outrank a stale presence-derived auth diagnostic', () => {
    const detection = cliDetectionFor('unauthenticated', 'kilo-code', {
      providerAuth: { kind: 'read', facts: [{ provider: 'GitHub Copilot', source: 'oauth' }] },
    });

    const status = deriveCliStatus(CLI_TOOL_CATALOG['kilo-code'], snapshot(detection));

    expect(status).toEqual({
      state: 'ready',
      remediation: null,
      configuredProviders: ['GitHub Copilot'],
    });
  });

  it('resolves a truthful zero-provider listing as unauthenticated with sign-in remediation', () => {
    const detection = cliDetectionFor('unauthenticated', 'kilo-code', {
      providerAuth: { kind: 'empty' },
    });

    const status = deriveCliStatus(CLI_TOOL_CATALOG['kilo-code'], snapshot(detection));

    expect(status).toEqual({
      state: 'unauthenticated',
      remediation: 'Sign in or configure a provider, then ctrl+r. Free models require sign-in.',
    });
  });

  it('keeps the presence-derived remediation when no listing ran', () => {
    const detection = cliDetectionFor('unauthenticated', 'kilo-code');

    const status = deriveCliStatus(CLI_TOOL_CATALOG['kilo-code'], snapshot(detection));

    expect(status).toEqual({
      state: 'unauthenticated',
      remediation: detectionPresentation(detection).diagnostic.remediation,
    });
  });

  it('keeps presence-derived readiness bare when no facts exist (oracle fallback)', () => {
    const detection = cliDetectionFor('ready', 'opencode');

    const status = deriveCliStatus(CLI_TOOL_CATALOG.opencode, snapshot(detection));

    expect(status).toEqual({ state: 'ready', remediation: null });
  });

  it('never upgrades a non-auth blocker, even with a non-empty listing', () => {
    const detection = cliDetectionFor('incompatible', 'kilo-code', {
      providerAuth: { kind: 'read', facts: [{ provider: 'GitHub Copilot', source: 'oauth' }] },
    });

    const status = deriveCliStatus(CLI_TOOL_CATALOG['kilo-code'], snapshot(detection));

    expect(status).toEqual({
      state: 'incompatible',
      remediation: detectionPresentation(detection).diagnostic.remediation,
    });
  });
});

describe('deriveCliStatus for a tool that stores no credential', () => {
  function listing(ids: readonly string[] | undefined): PickerDetectionSnapshot {
    return {
      cliTools: [
        cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
      ],
      providers: [],
      cliCatalog: (tool) =>
        tool === 'opencode' && ids !== undefined
          ? { models: ids.map((id) => ({ id })) }
          : undefined,
    };
  }

  it('reads ready on the providers its model list serves, the routes start admits', () => {
    const status = deriveCliStatus(
      CLI_TOOL_CATALOG.opencode,
      listing(['ollama/llama3', 'ollama/qwen3', 'lmstudio/qwen3', 'opencode/big-pickle']),
    );

    expect(status).toEqual({
      state: 'ready',
      remediation: null,
      configuredProviders: ['ollama', 'lmstudio'],
    });
  });

  it.each([
    ['its model list serves only the tool’s own gateway', ['opencode/big-pickle']],
    ['its model list was not read', undefined],
  ])('reads Needs sign-in when %s', (_case, ids) => {
    const status = deriveCliStatus(CLI_TOOL_CATALOG.opencode, listing(ids));

    expect(status).toEqual({
      state: 'unauthenticated',
      remediation: 'Sign in or configure a provider, then ctrl+r. Free models require sign-in.',
    });
  });
});

describe('deriveCliStatus remediation inside the picker', () => {
  it('ends a signed-out tool on the picker refresh, never on doctor', () => {
    const detection = cliDetectionFor('unauthenticated', 'opencode');

    const status = deriveCliStatus(CLI_TOOL_CATALOG.opencode, snapshot(detection));

    expect(status.state).toBe('unauthenticated');
    expect(status.remediation).toContain('Sign in to OpenCode CLI, then ctrl+r.');
    expect(status.remediation).not.toContain('splitbrief doctor');
  });

  it('asks to check a tool without a verdict before offering install advice', () => {
    const status = deriveCliStatus(CLI_TOOL_CATALOG.codex, { cliTools: [], providers: [] });

    expect(status).toEqual({
      state: 'unchecked',
      remediation: 'Press ctrl+r to check this tool.',
    });
  });
});
