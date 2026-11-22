import { outputFormatConflict } from '../../errors.js';
import { CLI_TOOL_CATALOG, isCliToolId } from '../../../runners/cli-tool/catalog.js';
import { z } from 'zod';
import { ConfigSchema } from '../../../schemas/config.js';
import { REMOVED_RUNNER_KINDS } from '../../../schemas/runner/fields.js';
import { RETIRED_APPROVE_LEVELS } from '../../../schemas/enums.js';
import { includes, narrowRecord } from '../../../../utils/type-guards.js';
import { apiKeyErrors } from './credentials.js';
import type { ConfigError, ConfigValidation } from './types.js';

const UNKNOWN_KEY_MESSAGE =
  'Unknown config key — remove it or use the current spelling from docs/CONFIGURATION.md.';

const MISSING_VALUE_MESSAGE = 'Missing — add it as shown in docs/CONFIGURATION.md.';

const IMPLEMENTER_RECOVERY_MESSAGE =
  'For CLI, set kind: cli and tool: <id>. ' +
  'For API, follow the minimal custom endpoint example under kind: api in docs/CONFIGURATION.md. ' +
  'Put its fields under implementer. Remove the implementer block to use the default.';

const RUNNER_BLOCKS = ['planner', 'reviewer', 'implementer'] as const;

// Zod reports every unrecognized key of an object under the object's own path,
// which would name `workflow` instead of `workflow.autoApproveSpec`. Expanding
// one error per key is what makes the offending path readable.
function issueErrors(issue: z.core.$ZodIssue): ConfigError[] {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      path: [...issue.path, key].join('.'),
      message: UNKNOWN_KEY_MESSAGE,
    }));
  }
  const path = issue.path.join('.');
  // A union reports one issue that holds the issues of each branch, at paths relative to the
  // union. A branch that refuses the value itself is not the one the config wrote; when exactly
  // one branch is left, its issues name the key to change.
  if (issue.code === 'invalid_union') {
    if (
      (path === 'implementer.kind' && narrowRecord(issue.input)?.kind === undefined) ||
      (path === 'implementer.provider' && issue.input === undefined)
    ) {
      return [{ path, message: IMPLEMENTER_RECOVERY_MESSAGE }];
    }
    const written = issue.errors.filter(
      (branch) =>
        !branch.some(
          (nested) =>
            nested.path.length === 0 &&
            (nested.code === 'invalid_type' || nested.code === 'invalid_value'),
        ),
    );
    if (written.length === 1) {
      return written
        .flat()
        .flatMap((nested) => issueErrors({ ...nested, path: [...issue.path, ...nested.path] }));
    }
  }
  const message =
    issue.code === 'invalid_type' && issue.input === undefined
      ? MISSING_VALUE_MESSAGE
      : issue.message;
  return [{ path, message }];
}

function removedKindError(path: string, block: unknown): ConfigError | undefined {
  const kind = narrowRecord(block)?.kind;
  if (!includes(REMOVED_RUNNER_KINDS, kind)) return undefined;
  return {
    path: `${path}.kind`,
    message: `Runner kind "${kind}" was removed; use kind cli, api, shell, or agent.`,
  };
}

function runnerBlockEntries(config: Record<string, unknown>): [string, unknown][] {
  const profiles = narrowRecord(narrowRecord(config.implementerProfiles)?.profiles) ?? {};
  return [
    ...RUNNER_BLOCKS.map((block): [string, unknown] => [block, config[block]]),
    ...Object.entries(profiles).map(([name, profile]): [string, unknown] => [
      `implementerProfiles.profiles.${name}`,
      profile,
    ]),
  ];
}

// A removed kind never reaches the runner refinements — the discriminated union
// rejects the discriminator first, with a message that only lists the survivors.
function removedEntityErrors(config: Record<string, unknown>): ConfigError[] {
  const errors: ConfigError[] = [];
  for (const [path, block] of runnerBlockEntries(config)) {
    const error = removedKindError(path, block);
    if (error) errors.push(error);
  }
  return errors;
}

function outputFormatConflictError(path: string, block: unknown): ConfigError | undefined {
  const runner = narrowRecord(block);
  if (runner?.kind !== 'cli' || runner.outputFormat === undefined) return undefined;
  const tool =
    typeof runner.tool === 'string' && isCliToolId(runner.tool)
      ? CLI_TOOL_CATALOG[runner.tool].displayName
      : 'The CLI runner';
  return {
    path: `${path}.outputFormat`,
    message: outputFormatConflict(tool, path),
  };
}

function outputFormatConflictErrors(config: Record<string, unknown>): ConfigError[] {
  const errors: ConfigError[] = [];
  for (const [path, block] of runnerBlockEntries(config)) {
    const error = outputFormatConflictError(path, block);
    if (error) errors.push(error);
  }
  return errors;
}

const RETIRED_BRIEF_KEY = 'compiler';

// The root object is not strict, so a stale key from an older config stays tolerated; the keys this
// release removed are named here instead, to fail as loudly as a key in a strict block does.
const REMOVED_TOP_LEVEL_KEYS = [
  'otel',
  'snapshots',
  'trust',
  'plannerEstimateReview',
  'autoSplitOverflow',
  RETIRED_BRIEF_KEY,
] as const;

const REMOVED_TOP_LEVEL_KEY_MESSAGES: Partial<
  Record<(typeof REMOVED_TOP_LEVEL_KEYS)[number], string>
> = {
  [RETIRED_BRIEF_KEY]: `Unknown key "${RETIRED_BRIEF_KEY}" — briefs compile from the plan directly; remove the "${RETIRED_BRIEF_KEY}" block.`,
};

function removedTopLevelKeyErrors(config: Record<string, unknown>): ConfigError[] {
  return REMOVED_TOP_LEVEL_KEYS.filter((key) => config[key] !== undefined).map((key) => ({
    path: key,
    message: REMOVED_TOP_LEVEL_KEY_MESSAGES[key] ?? UNKNOWN_KEY_MESSAGE,
  }));
}

/**
 * Retired config values that still load, each with one notice. A row without `value` retires
 * its key whatever it holds.
 */
const RETIRED_CONFIG_VALUES: readonly {
  path: readonly [block: string] | readonly [block: string, key: string];
  value?: string;
  notice: string;
}[] = [
  {
    path: ['workflow', 'mode'],
    notice:
      'workflow.mode was retired and is ignored: every run plans in one session. Delete workflow.mode.',
  },
  ...RETIRED_APPROVE_LEVELS.map((value) => ({
    path: ['workflow', 'approve'] as const,
    value,
    notice: `workflow.approve "${value}" was retired; using "plan": the plan waits for your approval before the build. Set approve to plan or none.`,
  })),
  {
    path: ['workflow', 'taskReview'],
    notice:
      'workflow.task_review was retired and is ignored: the build no longer stops for your review after each brief. Delete workflow.task_review.',
  },
  {
    path: ['workflow', 'briefReview'],
    notice:
      'workflow.brief_review was retired and is ignored: you review the briefs on the plan card. Delete workflow.brief_review.',
  },
  {
    path: ['workflow', 'speckit'],
    notice:
      'workflow.speckit was retired and is ignored: every run plans in one session. Delete workflow.speckit.',
  },
  {
    path: ['approval', 'allowedPaths'],
    notice:
      'approval.allowed_paths was retired and is ignored. Remove approval.allowed_paths or approval.allowedPaths from your config.',
  },
  {
    path: ['approval', 'tiers'],
    notice:
      'approval.tiers was retired and is ignored: a write to a protected path always asks, and no other write does. Delete approval.tiers.',
  },
  {
    path: ['approval', 'enabled'],
    notice:
      'approval.enabled was retired and is ignored: a write to a protected path always asks, and no other write does. Delete approval.enabled.',
  },
  {
    path: ['workflow', 'driftChainThreshold'],
    notice:
      'workflow.drift_chain_threshold was retired and is ignored: SPLITBRIEF no longer scores drift chains; the reviewer reads the files a brief touched but did not suggest. Delete workflow.drift_chain_threshold.',
  },
  {
    path: ['workflow', 'maxRetries'],
    notice:
      'workflow.max_retries was retired and is ignored: the planner decides every retry. Delete workflow.max_retries.',
  },
  ...(
    [
      ['typecheck', 'typecheck'],
      ['lint', 'lint'],
      ['test', 'test'],
      ['typecheckCommand', 'typecheck_command'],
      ['lintCommand', 'lint_command'],
    ] as const
  ).map(([key, name]) => ({
    path: ['validation', key] as const,
    notice: `validation.${name} was retired and is ignored: the plan names the project gate, and validation.end_checks turns it on or off. Delete validation.${name}.`,
  })),
  {
    path: ['validation', 'approveChecks'],
    notice:
      'validation.approve_checks was retired and is ignored: the plan names the project gate, and the plan card shows it. Delete validation.approve_checks.',
  },
  {
    path: ['escalation'],
    notice:
      "escalation was retired and is ignored: the planner's consult replaces the intermediate tier. Delete escalation.",
  },
  {
    path: ['codebase'],
    notice: 'codebase was retired and is ignored. Delete codebase.',
  },
];

/** One notice per retired value the raw config names; the load reports them, once. */
export function retiredValueNotices(config: Record<string, unknown>): string[] {
  return RETIRED_CONFIG_VALUES.filter(({ path, value }) => {
    if (path.length === 1) return config[path[0]] !== undefined;
    const [block, key] = path;
    const loaded = narrowRecord(config[block])?.[key];
    return value === undefined ? loaded !== undefined : loaded === value;
  }).map(({ notice }) => notice);
}

const LoadedConfigSchema = ConfigSchema.extend({
  sessions: z
    .object({
      scope: z.enum(['project']).optional(),
    })
    .optional(),
}).transform(({ sessions: _sessions, ...config }) => config);

function withoutTemperature(block: unknown): unknown {
  const runner = narrowRecord(block);
  if (runner === null || !('temperature' in runner)) return block;
  const { temperature: _temperature, ...remaining } = runner;
  return remaining;
}

function withoutRetiredRunnerSettings(config: Record<string, unknown>): Record<string, unknown> {
  const profilesBlock = narrowRecord(config.implementerProfiles);
  const profiles = narrowRecord(profilesBlock?.profiles);
  return {
    ...config,
    ...Object.fromEntries(
      RUNNER_BLOCKS.filter((key) => key in config).map((key) => [
        key,
        withoutTemperature(config[key]),
      ]),
    ),
    ...(profiles !== null && {
      implementerProfiles: {
        ...profilesBlock,
        profiles: Object.fromEntries(
          Object.entries(profiles).map(([name, runner]) => [name, withoutTemperature(runner)]),
        ),
      },
    }),
  };
}

export function validateConfig(config: Record<string, unknown>): ConfigValidation {
  const result = LoadedConfigSchema.safeParse(withoutRetiredRunnerSettings(config), {
    reportInput: true,
  });

  const errors = [
    ...removedEntityErrors(config),
    ...removedTopLevelKeyErrors(config),
    ...outputFormatConflictErrors(config),
  ];
  const named = new Set(errors.map(({ path }) => path));

  if (!result.success) {
    for (const issue of result.error.issues) {
      errors.push(...issueErrors(issue).filter(({ path }) => !named.has(path)));
    }
  }

  if (result.success) {
    errors.push(...apiKeyErrors(result.data));
  }

  return { errors, data: result.success ? result.data : undefined };
}
