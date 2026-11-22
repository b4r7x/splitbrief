import { describe, expect, it } from 'vitest';
import { mergeWithDefaults, createDefaultConfig } from '../config/load/defaults.js';
import {
  API_PROVIDER_CATALOG,
  IMPLEMENTER_API_PROVIDER_IDS,
  PLANNER_API_PROVIDER_IDS,
  type ApiRunnerRole,
} from '../providers/api-catalog.js';
import { FORBIDDEN_API_PROVIDER_IDS } from '../providers/api-verdicts.js';
import { STACKS } from '../validation/stacks/registry.js';
import { STACK_IDS } from '../validation/stacks/types.js';
import { validateConfig } from '../config/load/validation/config.js';
import { ConfigSchema } from './config.js';
import { ImplementerApiProviderIdSchema, PlannerApiProviderIdSchema } from './enums.js';

const validConfig = createDefaultConfig();

function issuesFor(input: unknown) {
  const result = ConfigSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues;
}

function hasIssueAtPath(issues: ReturnType<typeof issuesFor>, path: string): boolean {
  return issues.some((issue) => issue.path.join('.') === path);
}

describe.each(['shell', 'agent'] as const)(
  'ConfigSchema %s planner and reviewer capabilities',
  (kind) => {
    const runner = { kind, command: './run', model: 'local' };

    it.each([
      { label: 'true', compatibility: { supportsConversationalPlanning: true } },
      { label: 'false', compatibility: { supportsConversationalPlanning: false } },
      { label: 'omitted', compatibility: {} },
    ])(
      'loads $label conversational-planning input without an effective flag',
      ({ compatibility }) => {
        const capabilities = { supportsSelfSummarisation: true, ...compatibility };
        const seat = { ...runner, capabilities };
        const config = ConfigSchema.parse({ ...validConfig, planner: seat, reviewer: seat });
        const expected = { ...runner, capabilities: { supportsSelfSummarisation: true } };
        expect.soft(config.planner).toMatchObject(expected);
        expect
          .soft(config.planner)
          .not.toHaveProperty('capabilities.supportsConversationalPlanning');
        expect.soft(config.reviewer).toMatchObject(expected);
        expect
          .soft(config.reviewer)
          .not.toHaveProperty('capabilities.supportsConversationalPlanning');
      },
    );

    it.each(['planner', 'reviewer'] as const)(
      '%s rejects other unsupported declared capabilities',
      (seat) => {
        const input = (capabilities: unknown) => ({
          ...validConfig,
          [seat]: { ...runner, capabilities },
        });
        for (const capability of ['supportsSessionResume', 'supportsEffort', 'supportsImages']) {
          expect(
            hasIssueAtPath(
              issuesFor(input({ supportsConversationalPlanning: false, [capability]: true })),
              `${seat}.capabilities.${capability}`,
            ),
          ).toBe(true);
        }
        expect(ConfigSchema.safeParse(input({ unknownCapability: true })).success).toBe(false);
        expect(
          ConfigSchema.safeParse(input({ supportsConversationalPlanning: 'false' })).success,
        ).toBe(false);
      },
    );
  },
);

describe('ConfigSchema user config contracts', () => {
  it('project session scope loads without an effective sessions setting', () => {
    const { data, errors } = validateConfig(mergeWithDefaults({ sessions: { scope: 'project' } }));

    expect(errors).toEqual([]);
    expect(data).toEqual(validConfig);
  });

  it('a global session scope is refused', () => {
    const { data, errors } = validateConfig(mergeWithDefaults({ sessions: { scope: 'global' } }));

    expect(data).toBeUndefined();
    expect(errors).toContainEqual({
      path: 'sessions.scope',
      message: expect.stringContaining('expected "project"'),
    });
  });

  it('parses `reviewer: none`', () => {
    expect(ConfigSchema.parse({ ...validConfig, reviewer: 'none' }).reviewer).toBe('none');
  });

  it('round-trips strict custom command definitions without introducing an active command reference', () => {
    const config = ConfigSchema.parse({
      ...validConfig,
      customCommands: {
        review: {
          label: 'Review changes',
          contract: 'output',
          executable: './tools/review',
          argv: ['--format', 'jsonl'],
          outputFormat: 'jsonl',
          idleWarnMs: 4_000,
          idleKillMs: 8_000,
          env: ['REVIEW_TOKEN'],
        },
      },
    });

    expect(config.customCommands).toEqual({
      review: {
        label: 'Review changes',
        contract: 'output',
        executable: './tools/review',
        argv: ['--format', 'jsonl'],
        outputFormat: 'jsonl',
        idleWarnMs: 4_000,
        idleKillMs: 8_000,
        env: ['REVIEW_TOKEN'],
      },
    });
    expect(config.planner.kind).not.toBe('command');
  });

  it('rejects unsafe custom command fields instead of accepting a shell command line', () => {
    const issues = issuesFor({
      ...validConfig,
      customCommands: {
        unsafe: {
          label: 'Unsafe',
          contract: 'output',
          executable: './review',
          argv: ['--token=sk-redacted-test-value'],
          shell: true,
        },
      },
    });

    expect(
      issues.some(
        (issue) =>
          issue.code === 'unrecognized_keys' &&
          issue.path.join('.') === 'customCommands.unsafe' &&
          issue.keys.includes('shell'),
      ),
    ).toBe(true);
    expect(JSON.stringify(issues)).not.toContain('sk-redacted-test-value');
  });

  it('validates palette custom actions users can invoke from the command palette', () => {
    const valid = ConfigSchema.safeParse({
      ...validConfig,
      palette: {
        customActions: [{ id: 'open-docs', label: 'Open docs', command: '/docs' }],
      },
    });
    expect(valid.success).toBe(true);

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          palette: {
            customActions: [{ id: '', label: 'Open docs', command: '/docs' }],
          },
        }),
        'palette.customActions.0.id',
      ),
    ).toBe(true);

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          palette: {
            customActions: [{ id: 'open-docs', label: 'Open docs', command: 'docs' }],
          },
        }),
        'palette.customActions.0.command',
      ),
    ).toBe(true);
  });

  it('defaults workflow compaction format and rejects unknown formats', () => {
    expect(
      ConfigSchema.parse({
        ...validConfig,
        workflow: { ...validConfig.workflow, compactionFormat: undefined },
      }).workflow.compactionFormat,
    ).toBe('auto');

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          workflow: { ...validConfig.workflow, compactionFormat: 'markdown' },
        }),
        'workflow.compactionFormat',
      ),
    ).toBe(true);
  });

  it("defaults workflow.review to 'end' and admits only the end and task cadences", () => {
    expect(createDefaultConfig().workflow.review).toBe('end');

    expect(
      ConfigSchema.parse({
        ...validConfig,
        workflow: { ...validConfig.workflow, review: 'task' },
      }).workflow.review,
    ).toBe('task');

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          workflow: { ...validConfig.workflow, review: 'batch' },
        }),
        'workflow.review',
      ),
    ).toBe(true);
  });

  it('round-trips an explicit workflow.isolation strategy', () => {
    expect(
      ConfigSchema.parse({
        ...validConfig,
        workflow: { ...validConfig.workflow, isolation: 'staged-copy' },
      }).workflow.isolation,
    ).toBe('staged-copy');
  });

  it('accepts workflow.isolation none, the checkout mode', () => {
    expect(
      ConfigSchema.parse({
        ...validConfig,
        workflow: { ...validConfig.workflow, isolation: 'none' },
      }).workflow.isolation,
    ).toBe('none');
  });

  it('rejects an unknown workflow.isolation strategy with a Zod enum error', () => {
    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          workflow: { ...validConfig.workflow, isolation: 'clone' },
        }),
        'workflow.isolation',
      ),
    ).toBe(true);
  });

  it('admits an optional validation.render command and rejects an empty one', () => {
    const render = 'npm run tui-shots -- --scenario {id} --output {out}';
    expect(
      ConfigSchema.parse({
        ...validConfig,
        validation: { ...validConfig.validation, render },
      }).validation.render,
    ).toBe(render);

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          validation: { ...validConfig.validation, render: '' },
        }),
        'validation.render',
      ),
    ).toBe(true);
  });

  it('validates implementer profile names and default profile references', () => {
    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          implementerProfiles: {
            default: 'missing-profile',
            profiles: {
              'local-qwen': {
                kind: 'api',
                provider: 'ollama',
                service: 'ollama',
                offering: 'local',
                apiBase: 'http://localhost:11434/v1',
                model: 'qwen2.5-coder:7b',
              },
            },
          },
        }),
        'implementerProfiles.default',
      ),
    ).toBe(true);

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          implementerProfiles: {
            profiles: {
              'Local Qwen': {
                kind: 'api',
                provider: 'ollama',
                service: 'ollama',
                offering: 'local',
                apiBase: 'http://localhost:11434/v1',
                model: 'qwen2.5-coder:7b',
              },
            },
          },
        }),
        'implementerProfiles.profiles.Local Qwen',
      ),
    ).toBe(true);

    expect(
      hasIssueAtPath(
        issuesFor({
          ...validConfig,
          implementerProfiles: { profiles: {} },
        }),
        'implementerProfiles.profiles',
      ),
    ).toBe(true);
  });
});

describe('ConfigSchema retired git automation', () => {
  it.each(['checkpoint', 'per-task'])(
    'rejects workflow.git.commitStrategy %s at its own path with a removal message',
    (commitStrategy) => {
      const issues = issuesFor({
        ...validConfig,
        workflow: { ...validConfig.workflow, git: { commitStrategy, createBranch: false } },
      });

      expect(issues).toHaveLength(1);
      expect(issues[0]?.path.join('.')).toBe('workflow.git.commitStrategy');
      expect(issues[0]?.message).toContain(`"${commitStrategy}" was removed`);
      expect(issues[0]?.message).toContain('delete workflow.git.commit_strategy');
    },
  );

  it('rejects workflow.git.createBranch true at its own path, saying SPLITBRIEF no longer creates a branch', () => {
    const issues = issuesFor({
      ...validConfig,
      workflow: { ...validConfig.workflow, git: { createBranch: true } },
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.path.join('.')).toBe('workflow.git.createBranch');
    expect(issues[0]?.message).toContain('no longer creates a branch');
    expect(issues[0]?.message).toContain('delete workflow.git.create_branch');
  });

  it('loads a historical commitStrategy none and createBranch false as inert and drops both', () => {
    const config = ConfigSchema.parse({
      ...validConfig,
      workflow: { ...validConfig.workflow, git: { commitStrategy: 'none', createBranch: false } },
    });

    expect(config.workflow.git).toEqual({});
  });
});

function implementerOnlyApiProviderIds() {
  const plannerIds = new Set<string>(PLANNER_API_PROVIDER_IDS);
  return IMPLEMENTER_API_PROVIDER_IDS.filter((id) => !plannerIds.has(id));
}

function apiRunnerForProvider(provider: string) {
  const descriptor = API_PROVIDER_CATALOG[provider as keyof typeof API_PROVIDER_CATALOG];
  const apiBase =
    descriptor.endpointPolicy.kind === 'loopback'
      ? descriptor.endpointPolicy.defaultBaseURL
      : descriptor.endpointPolicy.kind === 'fixed-origin'
        ? descriptor.endpointPolicy.baseURL
        : 'https://example.test/v1';
  return {
    kind: 'api' as const,
    provider: descriptor.id,
    service: descriptor.service,
    offering: descriptor.offering,
    apiBase,
    model: 'explicit-model',
  };
}

describe('ConfigSchema API role admission', () => {
  it('derives planner and implementer API enums from the admitted catalog', () => {
    for (const id of Object.keys(API_PROVIDER_CATALOG)) {
      const descriptor = API_PROVIDER_CATALOG[id as keyof typeof API_PROVIDER_CATALOG];
      const roles: readonly ApiRunnerRole[] = descriptor.roles;
      expect(PlannerApiProviderIdSchema.safeParse(id).success).toBe(roles.includes('planner'));
      if (roles.includes('implementer')) {
        expect(ImplementerApiProviderIdSchema.safeParse(id).success).toBe(true);
      }
    }
  });

  it('rejects every implementer-only API provider on planner configs', () => {
    for (const provider of implementerOnlyApiProviderIds()) {
      expect(
        ConfigSchema.safeParse({
          ...validConfig,
          planner: apiRunnerForProvider(provider),
        }).success,
      ).toBe(false);
    }
  });

  it('accepts every catalog-admitted planner API provider', () => {
    for (const provider of PLANNER_API_PROVIDER_IDS) {
      expect(
        ConfigSchema.safeParse({
          ...validConfig,
          planner: apiRunnerForProvider(provider),
        }).success,
      ).toBe(true);
    }
  });

  it('accepts every catalog-admitted implementer API provider', () => {
    for (const provider of IMPLEMENTER_API_PROVIDER_IDS) {
      expect(
        ConfigSchema.safeParse({
          ...validConfig,
          implementer: apiRunnerForProvider(provider),
        }).success,
      ).toBe(true);
    }
  });

  it('excludes forbidden and deferred provider IDs from role tuples', () => {
    const admittedIds = new Set<string>([
      ...PlannerApiProviderIdSchema.options,
      ...ImplementerApiProviderIdSchema.options,
    ]);

    for (const id of FORBIDDEN_API_PROVIDER_IDS) {
      expect(admittedIds.has(id)).toBe(false);
      expect(PlannerApiProviderIdSchema.safeParse(id).success).toBe(false);
      expect(ImplementerApiProviderIdSchema.safeParse(id).success).toBe(false);
    }

    expect(admittedIds.has('mimo-token-plan')).toBe(false);
    expect(admittedIds.has('mistral')).toBe(false);
    expect(admittedIds.has('gemini')).toBe(false);
  });
});

describe('ConfigSchema API identity', () => {
  it('requires an explicit service/offering on API runners', () => {
    const result = ConfigSchema.safeParse({
      ...validConfig,
      implementer: {
        kind: 'api',
        provider: 'ollama',
        apiBase: 'http://localhost:11434/v1',
        model: 'qwen2.5:7b',
      },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['implementer.service', 'implementer.offering']),
    );
  });

  it.each([1, 2, 4])('rejects config version %s', (version) => {
    expect(ConfigSchema.safeParse({ ...validConfig, version }).success).toBe(false);
  });
});

describe('ConfigSchema validation stack pin', () => {
  it('admits exactly the stack ids the registry can detect', () => {
    expect([...STACK_IDS].sort()).toEqual(STACKS.map((stack) => stack.id).sort());

    for (const stack of STACKS) {
      expect(
        ConfigSchema.safeParse({
          ...validConfig,
          validation: { ...validConfig.validation, stack: stack.id },
        }).success,
      ).toBe(true);
    }

    expect(
      ConfigSchema.safeParse({
        ...validConfig,
        validation: { ...validConfig.validation, stack: 'kotlin' },
      }).success,
    ).toBe(false);
  });
});
