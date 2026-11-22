import * as declaredReadiness from '../runners/cli-tools/probe/declared-readiness.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { MODELS_DEV_CATALOG_URL } from '../providers/models-dev/store.js';
import type { DetectionLanePublication } from './lane-channel.js';
import { detectionPresentation } from '#testing/helpers/factories/detection.js';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import {
  CLI_TOOL_CATALOG,
  CLI_TOOL_IDS,
  LISTED_CLI_TOOL_IDS,
} from '../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../core/runners/cli-tool/types.js';
import { createProductionDetectionDeps } from './deps.js';
import { createDetectionService } from './service/create.js';
import {
  loadDetectionForCurrentConfig,
  refreshDetectionForCurrentConfig,
} from './store-publication.js';

const HOST_DETECTION_ENV = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'COPILOT_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
] as const;

const SEEDED_SESSION_STATE_PATHS = [
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.config/opencode/auth.json',
  '.copilot/config.json',
  '.config/kilo/auth.json',
  '.config/cursor/auth.json',
  '.commandcode/auth.json',
] as const;

const CLI_VERSION_LABELS: Record<CliToolId, string> = {
  'claude-code': 'claude ',
  codex: 'codex-cli ',
  opencode: '',
  copilot: 'copilot version ',
  'kilo-code': '',
  cursor: '',
  'command-code': '',
  antigravity: '',
};

const commandCodeCatalogFixture = join(
  import.meta.dirname,
  '../../../testing/fixtures/command-code/model-catalog-cache-1.88.5.json',
);

const CLI_AUTH_STATUS_RESPONSES: Partial<Record<CliToolId, readonly string[]>> = {
  'claude-code': [
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
    `  printf '%s\\n' '{"loggedIn": true}'`,
    '  exit 0',
    'fi',
  ],
  codex: [
    'if [ "$1" = "login" ] && [ "$2" = "status" ]; then',
    "  printf '%s\\n' 'Logged in using ChatGPT'",
    '  exit 0',
    'fi',
    'if [ "$1" = "debug" ] && [ "$2" = "models" ]; then',
    `  printf '%s\\n' '{"models":[{"id":"gpt-5.4"}]}'`,
    '  exit 0',
    'fi',
  ],
  cursor: [
    'if [ "$1" = "status" ]; then',
    `  printf '%s\\n' '{"loggedIn": true}'`,
    '  exit 0',
    'fi',
    'if [ "$1" = "--list-models" ]; then',
    "  printf '%s\\n' 'gpt-5.4 - GPT-5.4'",
    '  exit 0',
    'fi',
  ],
  'command-code': [
    'if [ "$1" = "status" ]; then',
    `  printf '%s\\n' '{"authenticated": true}'`,
    '  exit 0',
    'fi',
    'if [ "$1" = "--list-models" ]; then',
    '  folder="$HOME/.commandcode/cache/model-catalog/v1"',
    '  /bin/mkdir -p "$folder"',
    `  /bin/cat ${JSON.stringify(commandCodeCatalogFixture)} > "$folder/catalog-fixture.json"`,
    "  printf '%s\\n' 'deepseek/deepseek-v4.1-flash-fast       High throughput V4.1 Flash'",
    '  exit 0',
    'fi',
  ],
  'kilo-code': [
    'if [ "$1" = "auth" ]; then',
    "  printf '%s\\n' 'Credentials' 'OpenAI oauth' '1 credential'",
    '  exit 0',
    'fi',
    'if [ "$1" = "models" ]; then',
    "  printf '%s\\n' 'openai/gpt-5.4'",
    '  exit 0',
    'fi',
  ],
  antigravity: [
    'if [ "$1" = "models" ]; then',
    `  printf 'gemini-3-pro\\tGemini 3 Pro\\n'`,
    '  exit 0',
    'fi',
  ],
  opencode: [
    'if [ "$1" = "auth" ]; then',
    `  printf '%s\\n' '[{"name":"OpenAI","connections":[{"type":"credential"}]}]'`,
    '  exit 0',
    'fi',
    'if [ "$1" = "api" ]; then',
    `  printf '%s\\n' '{"data":[{"id":"gpt-5.4","providerID":"openai"}]}'`,
    '  exit 0',
    'fi',
  ],
  copilot: [
    'if [ "$1" = "help" ] && [ "$2" = "config" ]; then',
    "  printf '%s\\n' '`model`:' '- \"gpt-5.4\"'",
    '  exit 0',
    'fi',
  ],
};

function cliShimScript(tool: CliToolId, argvLog: string | undefined): string {
  const version = `${CLI_VERSION_LABELS[tool]}${CLI_TOOL_CATALOG[tool].compatibility.testedVersion}`;
  return [
    '#!/bin/sh',
    ...(argvLog === undefined
      ? []
      : [`printf '%s\\t%s\\t%s\\n' "$0" "$*" "$PWD" >> ${JSON.stringify(argvLog)}`]),
    `if [ "$1" = "--version" ] || [ "$1" = "--help" ]; then`,
    `  printf '%s\\n' '${version}'`,
    '  exit 0',
    'fi',
    ...(CLI_AUTH_STATUS_RESPONSES[tool] ?? []),
    'exit 1',
    '',
  ].join('\n');
}

/**
 * Isolates PATH, HOME-family state roots, and credential env so detection can
 * only see the installed shims and the seeded session files — never this
 * machine's real logins, keychain, or auth files.
 */
async function withAdmittedCliHost(
  input: Readonly<{
    shims: readonly CliToolId[];
    sessionState: readonly string[];
    argvLogTool?: CliToolId | undefined;
    run: (host: Readonly<{ argvLog: string; shimDir: string }>) => Promise<void>;
  }>,
): Promise<void> {
  const shimDir = createTempDir('admitted-cli-shims');
  const stateHome = createTempDir('admitted-cli-home');
  const argvLog = join(shimDir, 'argv.log');
  const saved = HOST_DETECTION_ENV.map((name) => [name, process.env[name]] as const);
  try {
    for (const tool of input.shims) {
      const shim = join(shimDir, CLI_TOOL_CATALOG[tool].command);
      writeFileSync(shim, cliShimScript(tool, input.argvLogTool === tool ? argvLog : undefined));
      chmodSync(shim, 0o755);
    }
    for (const relativePath of input.sessionState) {
      mkdirSync(join(stateHome, dirname(relativePath)), { recursive: true });
      writeFileSync(join(stateHome, relativePath), '{"session":"stub"}\n', 'utf8');
    }
    for (const name of HOST_DETECTION_ENV) delete process.env[name];
    process.env.PATH = shimDir;
    process.env.HOME = stateHome;
    await input.run({ argvLog, shimDir });
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    cleanupTempDir(shimDir);
    cleanupTempDir(stateHome);
  }
}

function shellRolesConfig() {
  return makeConfig({
    planner: { kind: 'shell', command: 'printf planner' },
    implementer: { kind: 'shell', command: 'printf implementer', model: 'shell-model' },
  });
}

// Copilot is unlisted: detection probes it only for a config that names it.
function copilotFallbackConfig() {
  return makeConfig({
    planner: { kind: 'shell', command: 'printf planner' },
    implementer: {
      kind: 'shell',
      command: 'printf implementer',
      model: 'shell-model',
      fallback: { tool: 'copilot' },
    },
  });
}

describe('all-admitted-tools auth channels', () => {
  it.each([
    {
      tool: 'codex',
      platform: 'linux',
      auth: 'login status',
      listing: 'debug models',
      model: 'gpt-5.4',
    },
    {
      tool: 'opencode',
      platform: 'linux',
      auth: 'auth list --standalone --format json',
      listing: 'api GET /api/model --standalone',
      model: 'openai/gpt-5.4',
    },
    {
      tool: 'kilo-code',
      platform: 'linux',
      auth: 'auth list',
      listing: 'models --verbose',
      manualListing: 'models --verbose --refresh',
      model: 'openai/gpt-5.4',
    },
    {
      tool: 'cursor',
      platform: 'linux',
      auth: 'status',
      listing: '--list-models',
      model: 'gpt-5.4',
    },
    {
      tool: 'command-code',
      platform: 'linux',
      version: '--version --no-auto-update',
      auth: 'status --json --no-auto-update',
      listing: '--list-models --no-auto-update',
      model: 'deepseek/deepseek-v4.1-flash-fast',
    },
    { tool: 'antigravity', platform: 'darwin', auth: 'models', model: 'gemini-3-pro' },
    { tool: 'copilot', platform: 'linux', listing: 'help config', model: 'gpt-5.4' },
    { tool: 'claude-code', platform: 'linux', auth: 'auth status' },
  ] as const)(
    'cold refresh probes $tool version and auth once across both lanes',
    async (row) => {
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: row.platform, configurable: true });
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'));
      const service = createDetectionService();
      const projectDir = realpathSync(createTempDir('discovery-pass'));
      try {
        await withAdmittedCliHost({
          shims: [row.tool],
          sessionState: SEEDED_SESSION_STATE_PATHS,
          argvLogTool: row.tool,
          run: async ({ argvLog, shimDir }) => {
            const config = makeConfig({ planner: { kind: 'cli', tool: row.tool } });
            const deps = createProductionDetectionDeps({ config, projectDir });
            const readCounts = () => {
              const rows = readFileSync(argvLog, 'utf8').trim().split('\n');
              const expectedExecutable = realpathSync(
                join(shimDir, CLI_TOOL_CATALOG[row.tool].command),
              );
              const counts: Record<string, number> = {};
              for (const line of rows) {
                const [executable, argv, cwd] = line.split('\t');
                expect(executable).toBe(expectedExecutable);
                expect(cwd).toMatch(/splitbrief-(?:readiness|catalog)-/);
                if (argv === undefined) throw new Error(line);
                counts[argv] = (counts[argv] ?? 0) + 1;
              }
              return counts;
            };
            const version = 'version' in row ? row.version : '--version';
            const expected: Record<string, number> = { [version]: 1 };
            const listing = 'listing' in row ? row.listing : undefined;
            const argv =
              row.tool === 'opencode'
                ? `${listing} -H x-opencode-directory:${encodeURIComponent(projectDir)}`
                : listing;
            if ('auth' in row) expected[row.auth] = 1;
            if (argv !== undefined) expected[argv] = 1;

            const assertResult = (result: Awaited<ReturnType<typeof service.loadDetection>>) => {
              expect(
                detectionPresentation(result.cliTools.find((item) => item.tool === row.tool))
                  ?.diagnostic.state,
              ).toBe('ready');
              const catalog = result.cliModels.find(
                (attempt) => attempt.connection.tool === row.tool,
              );
              if ('model' in row) {
                expect(catalog?.outcome).toMatchObject({
                  kind: 'success',
                  value: [
                    {
                      id: row.model,
                      ...(row.tool === 'command-code' ? { contextLength: 1_000_000 } : {}),
                    },
                  ],
                });
              } else if (row.tool === 'claude-code') {
                expect(catalog).toBeUndefined();
              }
            };

            const result = await service.loadDetection({ deps, projectDir });
            expect(readCounts()).toEqual(expected);
            assertResult(result);
            const refreshed = await service.refreshDetection({ deps, projectDir });
            const afterRefresh = Object.fromEntries(
              Object.keys(expected).map((command) => [command, 2]),
            );
            if (row.tool === 'kilo-code') {
              afterRefresh[row.listing] = 1;
              afterRefresh[row.manualListing] = 1;
            }
            expect(readCounts()).toEqual(afterRefresh);
            assertResult(refreshed);
          },
        });
      } finally {
        await service.shutdown();
        fetch.mockRestore();
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        cleanupTempDir(projectDir);
      }
    },
    30_000,
  );

  it.runIf(process.platform !== 'win32')(
    'probes every admitted CLI on its default channel when no CLI runner is active',
    async () => {
      await withAdmittedCliHost({
        shims: [...CLI_TOOL_IDS],
        sessionState: SEEDED_SESSION_STATE_PATHS,
        run: async () => {
          const result = await createProductionDetectionDeps({
            config: copilotFallbackConfig(),
            projectDir: '/projects/all-admitted-tools',
          }).detectAll({ signal: new AbortController().signal });

          expect(
            Object.fromEntries(
              result.cliTools
                .map((row) => detectionPresentation(row))
                .map(({ tool, auth }) => [tool, auth]),
            ),
          ).toEqual({
            'claude-code': 'authenticated',
            codex: 'authenticated',
            opencode: 'authenticated',
            // Copilot's macOS token is a keychain item and Copilot has no status
            // command, so there the seeded config file proves nothing.
            copilot: process.platform === 'darwin' ? 'unknown' : 'authenticated',
            'kilo-code': 'authenticated',
            cursor: 'authenticated',
            'command-code': 'authenticated',
            // Antigravity's session is a macOS keychain item, so there `agy models`
            // runs under the host account and its exit decides. Other platforms
            // are denied by the channel policy, so authentication stays unknown.
            antigravity: process.platform === 'darwin' ? 'authenticated' : 'unknown',
          });
          const copilot = result.cliTools.find((detection) => detection.tool === 'copilot');
          expect(detectionPresentation(copilot)?.diagnostic).toMatchObject(
            process.platform === 'darwin'
              ? { state: 'unverified' }
              : { state: 'ready', remediation: null },
          );
        },
      });
    },
    30_000,
  );

  it.runIf(process.platform !== 'win32')(
    'reports absent bridged session state as unauthenticated and unresolvable tools as unavailable',
    async () => {
      // Copilot bridges its files on Linux; on macOS its token is a keychain item.
      const hostPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      onTestFinished(() => {
        Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
      });
      await withAdmittedCliHost({
        shims: ['copilot'],
        sessionState: [],
        run: async () => {
          const result = await createProductionDetectionDeps({
            config: copilotFallbackConfig(),
            projectDir: '/projects/absent-session-state',
          }).detectAll({ signal: new AbortController().signal });

          const byTool = new Map(
            result.cliTools
              .map((row) => detectionPresentation(row))
              .map((detection) => [detection.tool, detection]),
          );
          expect(byTool.get('copilot')).toMatchObject({
            auth: 'unauthenticated',
            diagnostic: { state: 'unauthenticated' },
          });
          for (const tool of LISTED_CLI_TOOL_IDS) {
            expect(byTool.get(tool)).toMatchObject({
              auth: 'not-checked',
              diagnostic: { state: 'unavailable' },
            });
          }
        },
      });
    },
    30_000,
  );

  it.runIf(process.platform !== 'win32')(
    'gives no Copilot row for a config that does not name Copilot',
    async () => {
      await withAdmittedCliHost({
        shims: ['copilot'],
        sessionState: [],
        run: async () => {
          const result = await createProductionDetectionDeps({
            config: shellRolesConfig(),
            projectDir: '/projects/unlisted-copilot',
          }).detectAll({ signal: new AbortController().signal });

          expect(result.cliTools.map((detection) => detection.tool)).toEqual([
            ...LISTED_CLI_TOOL_IDS,
          ]);
        },
      });
    },
    30_000,
  );

  it('keeps the detection context keys of a config whose seats run CLI tools', () => {
    const hostPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
    });
    const config = makeConfig({
      planner: { kind: 'cli', tool: 'codex' },
      implementer: { kind: 'cli', tool: 'claude-code' },
      reviewer: { kind: 'cli', tool: 'opencode' },
    });

    const { sourceContexts } = createProductionDetectionDeps({
      config,
      projectDir: '/projects/context-key-pin',
    });

    const seats =
      'cli%3Acodex%3Acli%3Aclaude-code%3Acli%3Aopencode|no-executable-fingerprint|no-executable-version|session%3Asession%3Aprovider-dependent|none%3Anone%3Anone|runner-evidence-v2%7Cplanner%7Cplanner%7Ccli%7Ccodex%7Cunselected%7Csession%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-d4471361cc9f6473%3Arunner-evidence-v2%7Cimplementer%7Cimplementer%7Ccli%7Cclaude-code%7Cunselected%7Csession%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-d4471361cc9f6473%3Arunner-evidence-v2%7Cplanner%7Creviewer%7Ccli%7Copencode%7Cunselected%7Cprovider-dependent%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-d4471361cc9f6473|project-f1ec92c43bc305c0%3Aconfig-d4471361cc9f6473%3Aconfig-d4471361cc9f6473%3Aconfig-d4471361cc9f6473';
    expect(sourceContexts).toEqual({
      readiness: `detection-context-v1|linux|readiness%3Aall-tools%3A${seats}`,
      modelsDev: `detection-context-v1|linux|modelsDev%3A${seats}`,
      cliModels: `detection-context-v1|linux|cliModels%3Aper-tool%3A${seats}`,
      configuredProviders: [],
    });
  });

  it('keeps the detection context keys of a config whose seats run shell commands', () => {
    const hostPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: hostPlatform, configurable: true });
    });

    const { sourceContexts } = createProductionDetectionDeps({
      config: shellRolesConfig(),
      projectDir: '/projects/context-key-pin',
    });

    const seats =
      'shell%3Ashell%3Ashell%3Ashell%3Ashell%3Ashell|no-executable-fingerprint|no-executable-version|none%3Anone%3Anone|none%3Anone%3Anone|runner-evidence-v2%7Cplanner%7Cplanner%7Cshell%7Cshell%7Cunselected%7Cnot-selected%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-5c56cad80fbe9343%3Arunner-evidence-v2%7Cimplementer%7Cimplementer%7Cshell%7Cshell%7Cshell-model%7Cnot-selected%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-5c56cad80fbe9343%3Arunner-evidence-v2%7Cplanner%7Creviewer%7Cshell%7Cshell%7Cunselected%7Cnot-selected%7Cnone%7Cnone%7Ccredential-absent%7Ccredential-domain%7Cabsent%7Cconfig-5c56cad80fbe9343|project-f1ec92c43bc305c0%3Aconfig-5c56cad80fbe9343%3Aconfig-5c56cad80fbe9343%3Aconfig-5c56cad80fbe9343';
    expect(sourceContexts).toEqual({
      readiness: `detection-context-v1|linux|readiness%3Aall-tools%3A${seats}`,
      modelsDev: `detection-context-v1|linux|modelsDev%3A${seats}`,
      cliModels: `detection-context-v1|linux|cliModels%3Aper-tool%3A${seats}`,
      configuredProviders: [],
    });
  });
});

describe('configured API discovery alongside CLI checks', () => {
  it.each(['loadDetection', 'refreshDetection'] as const)(
    '%s publishes ready CLI tools before the configured API answers',
    async (method) => {
      const endpoint = 'http://127.0.0.1:22181/v1';
      const started = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input) === MODELS_DEV_CATALOG_URL) throw new Error('No public catalog');
        expect(String(input)).toBe(endpoint.replace('/v1', '/api/v1/models'));
        started.resolve();
        return response.promise;
      });
      const service = createDetectionService();
      const projectDir = createTempDir('independent-configured-api');
      try {
        await withAdmittedCliHost({
          shims: ['codex'],
          sessionState: ['.codex/auth.json'],
          run: async () => {
            const config = makeConfig({
              planner: { kind: 'cli', tool: 'codex' },
              implementer: {
                kind: 'api',
                provider: 'lm-studio',
                apiBase: endpoint,
                apiKey: 'test-credential',
                model: 'gpt-5.4',
              },
            });
            const deps = createProductionDetectionDeps({ config, projectDir });
            const readiness = vi.fn<(lane: DetectionLanePublication) => void>();
            const cliModels = Promise.withResolvers<void>();
            const request = detectionStore.beginRefresh({ contexts: deps.sourceContexts });
            const pending = service[method]({
              deps,
              projectDir,
              onLane: (lane) => {
                detectionStore.publishLane({ lane, request });
                readiness(lane);
                if (lane.lane === 'cliModels') cliModels.resolve();
              },
            });
            try {
              await Promise.all([started.promise, cliModels.promise]);
              expect(detectionStore.get().refresh).toMatchObject({
                pendingProviders: [
                  expect.objectContaining({ role: 'implementer', provider: 'lm-studio' }),
                ],
              });
              // CLI listing shares the readiness read. Wait for its independent publication.
              await vi.waitFor(() =>
                expect(readiness).toHaveBeenCalledWith(
                  expect.objectContaining({
                    lane: 'readiness',
                    outcome: expect.objectContaining({
                      snapshot: expect.objectContaining({
                        value: expect.objectContaining({
                          cliTools: expect.arrayContaining([
                            expect.objectContaining({
                              tool: 'codex',
                              evidence: expect.objectContaining({ auth: 'verified' }),
                            }),
                          ]),
                        }),
                      }),
                    }),
                  }),
                ),
              );
            } finally {
              response.resolve(new Response(JSON.stringify({ models: [] })));
              await pending;
            }
            expect((await pending).configuredProviderOutcomes).toEqual([
              expect.objectContaining({
                connection: expect.objectContaining({ provider: 'lm-studio', role: 'implementer' }),
              }),
            ]);
            expect(detectionStore.get().refresh).toMatchObject({ pendingProviders: [] });
          },
        });
      } finally {
        await service.shutdown();
        fetch.mockRestore();
        cleanupTempDir(projectDir);
      }
    },
  );
});

describe('configured provider publications', () => {
  it.each([
    'api-first',
    'other-provider-first',
    'failure',
    'cancelled',
    'superseded',
    'no-provider',
  ] as const)('settles configured API discovery independently for %s', async (state) => {
    const endpoint = 'http://127.0.0.1:22181/v1';
    const newEndpoint = 'http://127.0.0.1:22182/v1';
    const seen = Promise.withResolvers<AbortSignal | null | undefined>();
    const response = Promise.withResolvers<Response>();
    const readinessStarted = Promise.withResolvers<void>();
    const readiness = Promise.withResolvers<void>();
    const original = declaredReadiness.probeDeclaredCliReadinessEvidence;
    const probe = vi
      .spyOn(declaredReadiness, 'probeDeclaredCliReadinessEvidence')
      .mockImplementation(async (input) => {
        readinessStarted.resolve();
        if (state === 'api-first') await readiness.promise;
        return original(input);
      });
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = String(input);
      if (url.startsWith(newEndpoint.replace('/v1', ''))) return new Response('{"models":[]}');
      if (!url.startsWith(endpoint.replace('/v1', ''))) throw new Error('No public catalog');
      seen.resolve(options?.signal);
      return response.promise;
    });
    const projectDir = createTempDir('configured-provider-publication');
    const service = createDetectionService();
    const controller = new AbortController();
    try {
      await withAdmittedCliHost({
        shims: ['codex'],
        sessionState: ['.codex/auth.json'],
        run: async () => {
          const cli = { kind: 'cli', tool: 'codex' } as const;
          const api = {
            kind: 'api',
            provider: 'lm-studio',
            apiKey: 'test-credential',
            model: 'local-model',
          } as const;
          const start = (apiBase: string, signal?: AbortSignal) => {
            const config = makeConfig({
              planner: cli,
              implementer: state === 'no-provider' ? cli : { ...api, apiBase },
              ...(state === 'other-provider-first' && {
                reviewer: { ...api, apiBase: newEndpoint },
              }),
            });
            const deps = createProductionDetectionDeps({ config, projectDir });
            const request = detectionStore.beginRefresh({ contexts: deps.sourceContexts });
            return service.refreshDetection({
              deps,
              projectDir,
              signal,
              onLane: (lane) => detectionStore.publishLane({ lane, request }),
            } satisfies Parameters<typeof service.refreshDetection>[0] & {
              signal?: AbortSignal | undefined;
            });
          };
          const pending = start(endpoint, controller.signal);
          try {
            if (state === 'no-provider') {
              expect((await pending).configuredProviderOutcomes).toEqual([]);
              expect(detectionStore.get().refresh).toMatchObject({ pendingProviders: [] });
              expect(
                fetch.mock.calls.some(([url]) =>
                  String(url).startsWith(endpoint.replace('/v1', '')),
                ),
              ).toBe(false);
              return;
            }
            const signal = await seen.promise;
            expect(detectionStore.get().refresh).toMatchObject({
              pendingProviders: expect.arrayContaining([
                expect.objectContaining({ role: 'implementer', provider: 'lm-studio' }),
              ]),
            });
            if (state === 'api-first') {
              await readinessStarted.promise;
              response.resolve(new Response('{"models":[]}'));
              await vi.waitFor(() =>
                expect(detectionStore.get().providerOutcomes).toEqual([
                  expect.objectContaining({
                    state: 'fresh',
                    connection: expect.objectContaining({ role: 'implementer' }),
                  }),
                ]),
              );
              expect(detectionStore.get().refresh.readiness.refreshing).toBe(true);
              expect(detectionStore.get().refresh).toMatchObject({ pendingProviders: [] });
            }
            if (state === 'other-provider-first') {
              await vi.waitFor(() =>
                expect(detectionStore.get().providerOutcomes).toEqual([
                  expect.objectContaining({
                    state: 'fresh',
                    connection: expect.objectContaining({ role: 'reviewer' }),
                  }),
                ]),
              );
              expect(detectionStore.get().refresh).toMatchObject({
                pendingProviders: [expect.objectContaining({ role: 'implementer' })],
              });
              expect(signal?.aborted).toBe(false);
              response.resolve(new Response('{"models":[]}'));
              await pending;
              expect(
                detectionStore
                  .get()
                  .providerOutcomes.map(({ connection }) => connection.role)
                  .sort(),
              ).toEqual(['implementer', 'reviewer']);
            }
            if (state === 'failure') {
              response.resolve(new Response(null, { status: 401 }));
              await pending;
              expect(detectionStore.get().providerOutcomes).toEqual([
                expect.objectContaining({ state: 'failed', failure: 'invalid-credential' }),
              ]);
              expect(detectionStore.get().refresh.readiness.outcome).toBe('fresh');
            }
            if (state === 'cancelled') {
              controller.abort();
              expect(signal?.aborted).toBe(true);
              response.resolve(new Response('{"models":[]}'));
              expect((await pending).configuredProviderOutcomes).toEqual([]);
            }
            if (state === 'superseded') {
              await start(newEndpoint);
              expect(signal?.aborted).toBe(true);
              const current = detectionStore.get().providerOutcomes;
              expect(current).toHaveLength(1);
              response.resolve(new Response(null, { status: 401 }));
              await pending;
              expect(detectionStore.get().providerOutcomes).toEqual(current);
            }
          } finally {
            readiness.resolve();
            response.resolve(new Response('{"models":[]}'));
            await pending;
          }
          expect(detectionStore.get().refresh).toMatchObject({ pendingProviders: [] });
        },
      });
    } finally {
      await service.shutdown();
      detectionStore.reset();
      probe.mockRestore();
      fetch.mockRestore();
      cleanupTempDir(projectDir);
    }
  });
});

it('publishes the shared startup tool result after the manual reader cancels', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = declaredReadiness.probeDeclaredCliReadinessEvidence;
  const probe = vi
    .spyOn(declaredReadiness, 'probeDeclaredCliReadinessEvidence')
    .mockImplementation(async (input) => {
      started.resolve();
      await release.promise;
      return original(input);
    });
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No public catalog'));
  const service = createDetectionService();
  const projectDir = createTempDir('shared-startup-discovery');
  try {
    await withAdmittedCliHost({
      shims: ['codex'],
      sessionState: ['.codex/auth.json'],
      run: async () => {
        const current = {
          projectDir,
          config: makeConfig({ planner: { kind: 'cli', tool: 'codex' } }),
        };
        const startup = loadDetectionForCurrentConfig({
          current,
          service,
          publication: detectionStore,
        });
        try {
          await started.promise;
          const manual = refreshDetectionForCurrentConfig({
            service,
            publication: detectionStore,
            getCurrent: () => current,
          });
          detectionStore.cancelRefresh();
          await manual;
          const stillChecking = detectionStore.get().refresh.readiness.refreshing;
          release.resolve();
          await startup;
          expect(detectionStore.get().cliTools).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                tool: 'codex',
                evidence: expect.objectContaining({ auth: 'verified' }),
              }),
            ]),
          );
          expect(stillChecking).toBe(true);
          expect(detectionStore.get().refresh.readiness).toMatchObject({
            outcome: 'fresh',
            refreshing: false,
          });
        } finally {
          release.resolve();
          await startup;
        }
      },
    });
  } finally {
    await service.shutdown();
    cleanupTempDir(projectDir);
    probe.mockRestore();
    fetch.mockRestore();
  }
});
