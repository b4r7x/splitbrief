import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CLI_TOOL_CATALOG,
  CLI_TOOL_IDS,
  CLI_TOOL_TRUST,
  IMPLEMENTER_CLI_TOOL_IDS,
  isListedCliTool,
  LISTED_CLI_TOOL_IDS,
  NATIVE_CLI_CATALOG_TOOL_IDS,
  PLANNER_CLI_TOOL_IDS,
  cliModelPolicyViolations,
  cliToolSupportsRole,
  defaultCliAuthChannel,
  getCliModelPolicy,
  hasNativeCliCatalog,
  typedOutputCapability,
} from './catalog.js';
import { CUSTOM_ONLY_CLI_TOOL_DEFINITIONS, EXCLUDED_CLI_TOOL_IDS } from './custom-only.js';
import {
  ANTIGRAVITY_CLI_ADMISSION_VERDICT,
  COMMAND_CODE_CLI_ADMISSION_VERDICT,
  CURSOR_CLI_ADMISSION_VERDICT,
} from './builders.js';
import { cliAuthChannelHostStateAccess } from './auth-channels.js';
import type { CliModelPolicy } from './types.js';
import { classifyCliAdmittedVersion } from './version.js';
import { CLI_PLANNER_ADAPTERS } from '../../../engine/runners/cli-tools/registry.js';
import { createCliPlanner } from '../../../engine/planners/cli.js';
import { makeConfig } from '#testing/helpers/factories/config.js';

const REPO_ROOT = join(fileURLToPath(new URL('..', import.meta.url)), '../../..');

const EXISTING_CLI_TOOL_IDS = [
  'claude-code',
  'codex',
  'opencode',
  'copilot',
  'kilo-code',
  'cursor',
  'command-code',
  'antigravity',
] as const;

const KEYCHAIN_SESSION_TOOLS: ReadonlySet<string> = new Set([
  'claude-code',
  'cursor',
  'antigravity',
  'copilot',
]);

function resolveRepoPath(relativePath: string): string {
  return join(REPO_ROOT, relativePath);
}

describe('CLI tool catalog', () => {
  it('lists every catalog tool except the unlisted Copilot', () => {
    expect(LISTED_CLI_TOOL_IDS).toEqual(CLI_TOOL_IDS.filter((id) => id !== 'copilot'));
    expect(isListedCliTool('copilot')).toBe(false);
    expect(isListedCliTool('ollama')).toBe(true);
  });

  it.each([
    ['claude-code', 'stdin', true],
    ['codex', 'flag', true],
    ['opencode', 'flag', true],
    ['kilo-code', 'flag', true],
    ['copilot', 'flag', true],
  ] as const)('declares %s image input and planner support', (tool, imageInput, supportsImages) => {
    expect(CLI_TOOL_CATALOG[tool].imageInput).toBe(imageInput);
    const planner = createCliPlanner({ config: makeConfig({ planner: { kind: 'cli', tool } }) });
    expect(planner.capabilities.supportsImages).toBe(supportsImages);
  });

  it('admits Cursor, Command Code and Antigravity as active CLI tools', () => {
    expect(CURSOR_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(COMMAND_CODE_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(ANTIGRAVITY_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(CLI_TOOL_CATALOG.cursor.admission.state).toBe('active');
    expect(CLI_TOOL_CATALOG['command-code'].admission.state).toBe('active');
    expect(CLI_TOOL_CATALOG.antigravity.admission.state).toBe('active');
    expect(Object.keys(CLI_TOOL_CATALOG)).toEqual(EXISTING_CLI_TOOL_IDS);
    expect(Object.keys(CLI_TOOL_TRUST)).toEqual(EXISTING_CLI_TOOL_IDS);
    expect(CLI_TOOL_IDS).toEqual(EXISTING_CLI_TOOL_IDS);
    expect(PLANNER_CLI_TOOL_IDS).toEqual(
      CLI_TOOL_IDS.filter((id) => CLI_TOOL_CATALOG[id].roles.includes('planner')),
    );
    expect(IMPLEMENTER_CLI_TOOL_IDS).toEqual(
      CLI_TOOL_IDS.filter((id) => CLI_TOOL_CATALOG[id].roles.includes('implementer')),
    );
  });

  it('gives every admitted CLI the same structural posture', () => {
    for (const id of EXISTING_CLI_TOOL_IDS) {
      const descriptor = CLI_TOOL_CATALOG[id];

      expect(descriptor.id).toBe(id);
      expect(descriptor.category).toBe('cli');
      expect(descriptor.executableAliases).toContain(descriptor.command);
      expect(descriptor.roles).toEqual(['planner', 'implementer']);
      expect(descriptor.modelPolicy).toEqual({ planner: 'optional', implementer: 'optional' });
      expect(descriptor.mandatoryPreflightFacts).toEqual([
        'executable',
        'trust',
        'version',
        'compatibility',
        'authentication',
        'model-catalog',
        'model-runnability',
      ]);
      expect(descriptor.admission).toEqual({ state: 'active' });
      expect(cliToolSupportsRole(id, 'planner')).toBe(true);
      expect(cliToolSupportsRole(id, 'implementer')).toBe(true);
      expect(descriptor.shell).toEqual({ planner: true, implementer: true });
      expect(descriptor.network).toEqual({ planner: true, implementer: true });
      expect(descriptor.directWrite).toEqual({ planner: false, implementer: true });
      expect(descriptor.compatibility.installUrl).toMatch(/^https:\/\//);
      expect(descriptor.compatibility.evidence.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      if (id === 'cursor') {
        expect(descriptor.compatibility.testedVersion).toBe('2026.08.25-3e8eec8');
        expect(descriptor.compatibility.minimumAdmittedVersion).toBe('2026.08.25-3e8eec8');
        expect(descriptor.compatibility.versionScheme).toBe('calver');
      } else {
        expect(descriptor.compatibility.testedVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(descriptor.compatibility.minimumAdmittedVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(descriptor.compatibility.versionScheme).toBe('semver');
      }
    }
  });

  it('pins the minimum admitted version of every CLI', () => {
    expect(
      Object.fromEntries(
        CLI_TOOL_IDS.map((id) => [id, CLI_TOOL_CATALOG[id].compatibility.minimumAdmittedVersion]),
      ),
    ).toEqual({
      'claude-code': '2.0.0',
      codex: '0.40.0',
      opencode: '0.5.0',
      copilot: '0.3.0',
      'kilo-code': '0.1.0',
      cursor: '2026.08.25-3e8eec8',
      'command-code': '1.39.2',
      antigravity: '1.3.2',
    });
  });

  it('admits native catalog execution only for the seven structurally declared CLIs', () => {
    expect(NATIVE_CLI_CATALOG_TOOL_IDS).toEqual([
      'codex',
      'opencode',
      'copilot',
      'kilo-code',
      'cursor',
      'command-code',
      'antigravity',
    ]);
    expect(hasNativeCliCatalog('copilot')).toBe(true);
  });

  it('leaves no tool declaring a static, unverifiable model catalog', () => {
    const staticCatalogTools = CLI_TOOL_IDS.filter(
      (id) => CLI_TOOL_CATALOG[id].modelDiscoveryMode === 'static-catalog-unverified',
    );

    expect(staticCatalogTools).toEqual([]);
  });

  it('declares project-internal state prefixes only for tools proven to rewrite them', () => {
    expect(
      Object.fromEntries(CLI_TOOL_IDS.map((id) => [id, CLI_TOOL_CATALOG[id].internalStatePaths])),
    ).toEqual({
      'claude-code': [],
      codex: [],
      opencode: [
        '.opencode/package-lock.json',
        '.opencode/package.json',
        '.opencode/node_modules/',
      ],
      copilot: [],
      'kilo-code': [],
      cursor: [],
      'command-code': [],
      antigravity: [],
    });
  });

  it('gives every planner a read-only posture without automatic approval', () => {
    for (const id of EXISTING_CLI_TOOL_IDS) {
      const trust = CLI_TOOL_TRUST[id];
      const descriptor = CLI_TOOL_CATALOG[id];

      expect(trust.planner).toMatchObject({
        mayWriteFilesDirectly: false,
        autoAllowFlags: [],
      });
      expect(descriptor.directWrite.planner).toBe(false);
      expect(descriptor.automaticApproval.planner).toBe(false);
    }
  });

  it.each([
    ['0.40.0', 'compatible'],
    ['0.40.7', 'compatible'],
    ['0.41.0', 'compatible'],
    ['0.146.0', 'compatible'],
    ['0.39.9', 'incompatible'],
    ['0.40.0-rc.1', 'unverified'],
    ['0.40', 'unverified'],
  ] as const)(
    'classifies %s through the descriptor-owned compatibility gate',
    (version, expected) => {
      const input = {
        installedVersion: version,
        minimumAdmittedVersion: CLI_TOOL_CATALOG.codex.compatibility.minimumAdmittedVersion,
      };
      expect(classifyCliAdmittedVersion(input)).toBe(expected);
      expect(classifyCliAdmittedVersion({ ...input, versionScheme: 'semver' })).toBe(expected);
    },
  );

  it.each([
    ['claude-code', '2.1.220'],
    ['codex', '0.146.0'],
    ['copilot', '1.0.77'],
    ['kilo-code', '7.0.49'],
    ['opencode', '1.18.10'],
  ] as const)('admits the current %s release above its tested minimum', (id, installedVersion) => {
    expect(
      classifyCliAdmittedVersion({
        installedVersion,
        minimumAdmittedVersion: CLI_TOOL_CATALOG[id].compatibility.minimumAdmittedVersion,
      }),
    ).toBe('compatible');
  });

  it('carries the runtime adapter sources of every admitted candidate', () => {
    expect(existsSync(resolveRepoPath('src/engine/runners/cli-tools/antigravity/adapter.ts'))).toBe(
      true,
    );
    expect('cursor' in CLI_TOOL_CATALOG).toBe(true);
    expect('command-code' in CLI_TOOL_CATALOG).toBe(true);
    expect('antigravity' in CLI_TOOL_CATALOG).toBe(true);
  });

  it('excludes deferred and rejected CLI tool IDs from the assembled catalog', () => {
    for (const id of EXCLUDED_CLI_TOOL_IDS) {
      expect(CLI_TOOL_IDS).not.toContain(id);
      expect(id in CLI_TOOL_CATALOG).toBe(false);
    }
  });

  it('marks Kiro, Gemini, Cline, and Qwen as custom-only', () => {
    expect(CUSTOM_ONLY_CLI_TOOL_DEFINITIONS.map(({ id }) => id)).toEqual([
      'kiro',
      'gemini',
      'cline',
      'qwen',
    ]);

    for (const tool of CUSTOM_ONLY_CLI_TOOL_DEFINITIONS) {
      expect(tool.category).toBe('cli');
      expect(tool.admission.state).toBe('custom-only');
      expect(tool.admission.reason).toBeTypeOf('string');
      expect(tool.admission.reason.length).toBeGreaterThan(0);
      expect(CLI_TOOL_CATALOG).not.toHaveProperty(tool.id);
      expect(EXCLUDED_CLI_TOOL_IDS).toContain(tool.id);
    }
  });

  it('isolates catalog descriptors from mutation', () => {
    const descriptor = CLI_TOOL_CATALOG.codex;

    expect(Reflect.set(descriptor, 'displayName', 'Changed')).toBe(false);
    expect(Reflect.set(descriptor.roles, 0, 'implementer')).toBe(false);
    expect(Reflect.set(descriptor.modelPolicy, 'planner', 'required')).toBe(false);
    expect(Reflect.set(descriptor.auth.env, 0, 'CHANGED')).toBe(false);
    expect(
      Reflect.set(descriptor.auth.channels, 0, CLI_TOOL_CATALOG.opencode.auth.channels[0]),
    ).toBe(false);
    expect(Reflect.set(descriptor.auth.channels[0]?.env ?? [], 0, 'CHANGED')).toBe(false);
    expect(Reflect.set(descriptor.executableAliases, 0, 'changed')).toBe(false);
    expect(Reflect.set(descriptor.mandatoryPreflightFacts, 0, 'changed')).toBe(false);
    expect(Reflect.set(descriptor.compatibility, 'minimumAdmittedVersion', '0.0.0')).toBe(false);
    expect(Reflect.set(descriptor.compatibility.evidence, 'asOf', '1900-01-01')).toBe(false);
    expect(Reflect.set(CLI_TOOL_TRUST.codex.implementer.autoAllowFlags, 0, '--changed')).toBe(
      false,
    );

    expect(CLI_TOOL_CATALOG.codex.displayName).toBe('OpenAI Codex CLI');
    expect(CLI_TOOL_CATALOG.codex.roles).toEqual(['planner', 'implementer']);
    expect(CLI_TOOL_CATALOG.codex.modelPolicy.planner).toBe('optional');
    expect(CLI_TOOL_CATALOG.codex.auth.env).toEqual([]);
    expect(CLI_TOOL_CATALOG.codex.executableAliases).toEqual(['codex']);
    expect(CLI_TOOL_CATALOG.codex.compatibility.minimumAdmittedVersion).toBe('0.40.0');
    expect(CLI_TOOL_CATALOG.codex.compatibility.evidence.asOf).not.toBe('1900-01-01');
    expect(CLI_TOOL_TRUST.codex.implementer.autoAllowFlags).toEqual(['--sandbox workspace-write']);
  });

  it('enforces required, optional, backend-default, and auto-only model policies', () => {
    // Each rule is independent: one selection can trip more than one, so the
    // expectations are explicit tuples rather than a derived cross-product.
    const cases: Array<{
      policy: CliModelPolicy;
      selection: { model?: string; customModels?: string[] };
      fields: readonly string[];
    }> = [
      { policy: 'required', selection: {}, fields: ['model'] },
      { policy: 'required', selection: { model: 'auto' }, fields: ['model'] },
      { policy: 'required', selection: { model: 'AUTO' }, fields: ['model'] },
      { policy: 'required', selection: { model: 'fixture-model' }, fields: [] },
      { policy: 'required', selection: { customModels: ['fixture-model'] }, fields: ['model'] },

      { policy: 'optional', selection: {}, fields: [] },
      { policy: 'optional', selection: { model: 'auto' }, fields: [] },
      { policy: 'optional', selection: { model: 'AUTO' }, fields: [] },
      { policy: 'optional', selection: { model: 'fixture-model' }, fields: [] },
      { policy: 'optional', selection: { customModels: ['fixture-model'] }, fields: [] },

      { policy: 'backend-default', selection: {}, fields: [] },
      { policy: 'backend-default', selection: { model: 'auto' }, fields: [] },
      { policy: 'backend-default', selection: { model: 'AUTO' }, fields: [] },
      { policy: 'backend-default', selection: { model: 'fixture-model' }, fields: ['model'] },
      {
        policy: 'backend-default',
        selection: { customModels: ['fixture-model'] },
        fields: ['customModels'],
      },

      { policy: 'auto-only', selection: {}, fields: [] },
      { policy: 'auto-only', selection: { model: 'auto' }, fields: [] },
      { policy: 'auto-only', selection: { model: 'AUTO' }, fields: [] },
      { policy: 'auto-only', selection: { model: 'fixture-model' }, fields: ['model'] },
      {
        policy: 'auto-only',
        selection: { customModels: ['fixture-model'] },
        fields: ['customModels'],
      },
    ];

    for (const { policy, selection, fields } of cases) {
      expect(cliModelPolicyViolations(policy, selection).map(({ field }) => field)).toEqual(fields);
    }
  });

  it('declares only policies that accept both spellings of automatic selection', () => {
    const shipped = new Set(
      CLI_TOOL_IDS.flatMap((id) => [
        getCliModelPolicy(id, 'planner'),
        getCliModelPolicy(id, 'implementer'),
      ]),
    );

    // `required`, `backend-default` and `auto-only` are exercised above as pure
    // policy branches; no shipped tool declares them, so the picker never has
    // to reconcile a tool that refuses the automatic row it always offers.
    expect([...shipped]).toEqual(['optional']);

    for (const policy of shipped) {
      expect(cliModelPolicyViolations(policy, {}), policy).toEqual([]);
      expect(cliModelPolicyViolations(policy, { model: 'auto' }), policy).toEqual([]);
    }
  });

  it('names the automatic sentinel in the messages that reject it', () => {
    expect(cliModelPolicyViolations('required', { model: 'auto' })).toEqual([
      {
        field: 'model',
        message:
          'model "auto" delegates to the tool default, but this CLI model policy requires an explicit model ID',
      },
    ]);
    expect(cliModelPolicyViolations('required', {})).toEqual([
      { field: 'model', message: 'model is required by this CLI model policy' },
    ]);
    expect(cliModelPolicyViolations('auto-only', { model: 'fixture-model' })).toEqual([
      {
        field: 'model',
        message: 'model must be omitted or "auto" for the "auto-only" CLI model policy',
      },
    ]);
  });

  it('keeps one explicit authentication channel', () => {
    expect(defaultCliAuthChannel('codex')).toEqual({
      id: 'session',
      env: [],

      hostKeychainPlatforms: [],
    });
    expect(CLI_TOOL_CATALOG['claude-code'].auth.env).toEqual([]);
    expect(CLI_TOOL_CATALOG.codex.auth.env).toEqual([]);
    expect(CLI_TOOL_CATALOG.copilot.auth.env).toEqual([
      'COPILOT_GITHUB_TOKEN',
      'GH_TOKEN',
      'GITHUB_TOKEN',
    ]);
  });

  it('gives every tool one channel, and Claude Code, Codex and Cursor only their session', () => {
    const auth = Object.fromEntries(
      CLI_TOOL_IDS.map((tool) => [
        tool,
        {
          kind: CLI_TOOL_CATALOG[tool].auth.kind,
          channels: CLI_TOOL_CATALOG[tool].auth.channels.map((channel) => channel.id),
        },
      ]),
    );

    expect(auth).toEqual({
      'claude-code': { kind: 'session', channels: ['session'] },
      codex: { kind: 'session', channels: ['session'] },
      opencode: { kind: 'provider-dependent', channels: ['provider-dependent'] },
      copilot: { kind: 'session', channels: ['session'] },
      'kilo-code': { kind: 'provider-dependent', channels: ['provider-dependent'] },
      cursor: { kind: 'session', channels: ['session'] },
      'command-code': { kind: 'session', channels: ['session'] },
      antigravity: { kind: 'session', channels: ['session'] },
    });
  });

  it('gives each tool that declares a host session its session channel', () => {
    expect(defaultCliAuthChannel('claude-code').id).toBe('session');
    expect(defaultCliAuthChannel('codex').id).toBe('session');
    expect(defaultCliAuthChannel('copilot').id).toBe('session');
  });

  it('defaults a session-less tool to its provider-dependent channel', () => {
    expect(defaultCliAuthChannel('opencode').id).toBe('provider-dependent');
    expect(defaultCliAuthChannel('kilo-code').id).toBe('provider-dependent');
  });

  it('declares Claude Code, Cursor Agent CLI, Antigravity and GitHub Copilot CLI session credentials keychain items on macOS and nowhere else', () => {
    for (const tool of CLI_TOOL_IDS) {
      for (const channel of CLI_TOOL_CATALOG[tool].auth.channels) {
        expect({ tool, channel: channel.id, platforms: channel.hostKeychainPlatforms }).toEqual({
          tool,
          channel: channel.id,
          platforms: KEYCHAIN_SESSION_TOOLS.has(tool) && channel.id === 'session' ? ['darwin'] : [],
        });
      }
    }
  });

  it('routes the Claude Code session channel through the host account only on macOS', () => {
    const [session] = CLI_TOOL_CATALOG['claude-code'].auth.channels;

    expect(cliAuthChannelHostStateAccess(session, 'darwin')).toBe('host-account');
    expect(cliAuthChannelHostStateAccess(session, 'linux')).toBe('bridged-files');
    expect(cliAuthChannelHostStateAccess(session, 'win32')).toBe('bridged-files');
  });

  it('routes the Cursor Agent CLI session channel through the host account only on macOS', () => {
    const [session] = CLI_TOOL_CATALOG.cursor.auth.channels;

    expect(cliAuthChannelHostStateAccess(session, 'darwin')).toBe('host-account');
    expect(cliAuthChannelHostStateAccess(session, 'linux')).toBe('bridged-files');
    expect(cliAuthChannelHostStateAccess(session, 'win32')).toBe('bridged-files');
  });

  // Antigravity's only channel is a session in the macOS login keychain. On
  // Linux and Windows its credential has no admitted file to bridge, so it stays
  // on the (empty) file bridge and is never handed the host account.
  it('routes the Antigravity session channel through the host account only on macOS', () => {
    const [session] = CLI_TOOL_CATALOG.antigravity.auth.channels;

    expect(cliAuthChannelHostStateAccess(session, 'darwin')).toBe('host-account');
    expect(cliAuthChannelHostStateAccess(session, 'linux')).toBe('bridged-files');
    expect(cliAuthChannelHostStateAccess(session, 'win32')).toBe('bridged-files');
  });

  // GitHub Copilot CLI keeps its macOS token in the login keychain; the
  // `config.json` beside it lists the signed-in users but holds no token.
  it('routes the GitHub Copilot CLI session channel through the host account only on macOS', () => {
    const [session] = CLI_TOOL_CATALOG.copilot.auth.channels;

    expect(cliAuthChannelHostStateAccess(session, 'darwin')).toBe('host-account');
    expect(cliAuthChannelHostStateAccess(session, 'linux')).toBe('bridged-files');
    expect(cliAuthChannelHostStateAccess(session, 'win32')).toBe('bridged-files');
  });

  it('keeps every other session channel on the file bridge, including on macOS', () => {
    for (const tool of CLI_TOOL_IDS) {
      for (const channel of CLI_TOOL_CATALOG[tool].auth.channels) {
        if (KEYCHAIN_SESSION_TOOLS.has(tool) && channel.id === 'session') continue;
        expect({
          tool,
          channel: channel.id,
          access: cliAuthChannelHostStateAccess(channel, 'darwin'),
        }).toEqual({
          tool,
          channel: channel.id,
          access: 'bridged-files',
        });
      }
    }
  });

  it('admits Command Code with a session-only auth channel and no api-key env', () => {
    const descriptor = CLI_TOOL_CATALOG['command-code'];

    expect(descriptor.auth.kind).toBe('session');
    expect(descriptor.auth.channels).toHaveLength(1);
    expect(descriptor.auth.channels[0]).toMatchObject({ id: 'session', env: [] });
    expect(descriptor.auth.channels[0]?.hostKeychainPlatforms).toEqual([]);
    expect(descriptor.supportsEffort).toBe(true);
    expect(descriptor.effortChannel).toBe('effort-flag');
    expect(descriptor.command).toBe('cmd');
    expect(descriptor.executableAliases).toEqual(['cmd']);
  });

  it('pins Copilot to the release its help-config listing was read from', () => {
    const descriptor = CLI_TOOL_CATALOG.copilot;

    expect(descriptor.modelDiscoveryMode).toBe('native-cli');
    expect(descriptor.compatibility.testedVersion).toBe('1.0.77');
    expect(descriptor.compatibility.evidence.asOf).toBe('2026-09-02');
    // Older Copilot installs stay admitted: a reshaped listing falls back to
    // the catalog lanes, so the tested bump is not a readiness change.
    expect(descriptor.compatibility.minimumAdmittedVersion).toBe('0.3.0');
    expect(
      classifyCliAdmittedVersion({
        installedVersion: '0.3.0',
        minimumAdmittedVersion: descriptor.compatibility.minimumAdmittedVersion,
      }),
    ).toBe('compatible');
  });

  it('pins Command Code to the version its conformance transaction exercised', () => {
    const descriptor = CLI_TOOL_CATALOG['command-code'];

    expect(descriptor.compatibility.testedVersion).toBe('1.39.2');
    expect(descriptor.compatibility.minimumAdmittedVersion).toBe('1.39.2');
    expect(
      classifyCliAdmittedVersion({
        installedVersion: '1.4.0',
        minimumAdmittedVersion: descriptor.compatibility.minimumAdmittedVersion,
      }),
    ).not.toBe('compatible');
  });

  it('names the session channel as the Claude Code default', () => {
    // The subscription the user already pays for is the planner default
    // everywhere; no platform resolves a fresh Claude Code runner to metered
    // billing. `.specify/memory/constitution.md` Principle I.
    expect(defaultCliAuthChannel('claude-code')).toMatchObject({
      id: 'session',
    });
  });
});

describe('effort support', () => {
  it('names the real effort channel of every tool', () => {
    const channels = Object.fromEntries(
      CLI_TOOL_IDS.map((tool) => [tool, CLI_TOOL_CATALOG[tool].effortChannel]),
    );
    expect(channels).toEqual({
      'claude-code': 'effort-flag',
      codex: 'effort-flag',
      opencode: 'variant',
      copilot: 'effort-flag',
      'kilo-code': 'variant',
      cursor: 'model-id',
      'command-code': 'effort-flag',
      antigravity: 'model-id',
    });
  });

  it('keeps supportsEffort as the effort-flag channel alone', () => {
    for (const tool of CLI_TOOL_IDS) {
      const descriptor = CLI_TOOL_CATALOG[tool];
      expect({ tool, supportsEffort: descriptor.supportsEffort }).toEqual({
        tool,
        supportsEffort: descriptor.effortChannel === 'effort-flag',
      });
    }
  });

  it('states the same effort fact the planner adapter actually invokes with', () => {
    for (const tool of PLANNER_CLI_TOOL_IDS) {
      const adapter = Object.hasOwn(CLI_PLANNER_ADAPTERS, tool)
        ? CLI_PLANNER_ADAPTERS[tool]
        : undefined;
      if (adapter === undefined) continue;
      expect({ tool, supportsEffort: adapter.supportsEffort }).toEqual({
        tool,
        supportsEffort: CLI_TOOL_CATALOG[tool].supportsEffort,
      });
    }
  });
});

describe('typed output support', () => {
  it('declares the typed-output channel of every tool', () => {
    const typedOutput = Object.fromEntries(
      CLI_TOOL_IDS.map((id) => [id, CLI_TOOL_CATALOG[id].typedOutput]),
    );

    expect(typedOutput).toEqual({
      'claude-code': { kind: 'native', since: '2.1.287' },
      codex: { kind: 'strict-native', since: '0.157.1' },
      opencode: { kind: 'fallback' },
      copilot: { kind: 'fallback' },
      'kilo-code': { kind: 'fallback' },
      cursor: { kind: 'fallback' },
      'command-code': { kind: 'fallback' },
      antigravity: { kind: 'native', since: '1.2.14' },
    });
  });

  it('uses the native channel only from the release that proved it', () => {
    expect(typedOutputCapability('claude-code', '2.1.287')).toBe('native');
    expect(typedOutputCapability('codex', '0.158.0')).toBe('strict-native');
    expect(typedOutputCapability('claude-code', '2.0.0')).toBe('fallback');
    expect(typedOutputCapability('antigravity', '1.2.9')).toBe('fallback');
    expect(typedOutputCapability('codex', undefined)).toBe('strict-native');
    expect(typedOutputCapability('codex', 'nightly')).toBe('strict-native');
    expect(typedOutputCapability('opencode', '9.9.9')).toBe('fallback');
  });
});

it.each(['antigravity', 'cursor', 'command-code'] as const)(
  'declares path input for %s',
  (tool) => {
    expect(CLI_TOOL_CATALOG[tool].imageInput).toBe('path');
    const planner = createCliPlanner({ config: makeConfig({ planner: { kind: 'cli', tool } }) });
    expect(planner.capabilities.supportsImages).toBe(true);
  },
);
