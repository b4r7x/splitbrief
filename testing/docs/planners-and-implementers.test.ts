import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLI_READINESS_STATES } from '../../src/core/discovery/detection/tool.js';
import {
  CLI_TOOL_CATALOG,
  CLI_TOOL_IDS,
  CLI_TOOL_TRUST,
  isListedCliTool,
} from '../../src/core/runners/cli-tool/catalog.js';
import { EXCLUDED_CLI_TOOL_IDS } from '../../src/core/runners/cli-tool/custom-only.js';
import {
  ANTIGRAVITY_CLI_ADMISSION_VERDICT,
  CURSOR_CLI_ADMISSION_VERDICT,
} from '../../src/core/runners/cli-tool/builders.js';
import type { CliToolId } from '../../src/core/runners/cli-tool/types.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DOC_PATH = join(REPO_ROOT, 'docs/PLANNERS-AND-IMPLEMENTERS.md');
const DOC = readFileSync(DOC_PATH, 'utf8');
const listedToolIds = CLI_TOOL_IDS.filter(isListedCliTool);

const ADMITTED_SUPPORT_HEADING = '##### Admitted support summary';
const POSTURE_HEADING = '##### Posture, trust, and auth';
const OMIT_HEADING = '##### Blocked admission candidates (OMIT)';
const EXCLUDED_HEADING = '##### Excluded researched candidates';

function sectionBetween(startHeading: string, endHeading: string | null): string {
  const start = DOC.indexOf(startHeading);
  expect(start, `missing section ${startHeading}`).toBeGreaterThanOrEqual(0);
  const bodyStart = start + startHeading.length;
  const end = endHeading === null ? DOC.length : DOC.indexOf(endHeading, bodyStart);
  expect(end, `missing end heading after ${startHeading}`).toBeGreaterThan(bodyStart);
  return DOC.slice(bodyStart, end);
}

function admittedSupportSection(): string {
  return sectionBetween(ADMITTED_SUPPORT_HEADING, POSTURE_HEADING);
}

function postureSection(): string {
  return sectionBetween(POSTURE_HEADING, '##### Readiness states');
}

function omitSection(): string {
  return sectionBetween(OMIT_HEADING, EXCLUDED_HEADING);
}

function excludedSection(): string {
  return sectionBetween(EXCLUDED_HEADING, '### api');
}

function formatRoles(roles: readonly ('planner' | 'implementer')[]): string {
  return roles.join(', ');
}

function formatModelPolicy(id: CliToolId): string {
  const policy = CLI_TOOL_CATALOG[id].modelPolicy;
  return `${policy.planner} / ${policy.implementer}`;
}

function formatDirectWrite(id: CliToolId): string {
  const write = CLI_TOOL_CATALOG[id].directWrite;
  return `${write.planner ? 'yes' : 'no'} / ${write.implementer ? 'yes' : 'no'}`;
}

function formatSandbox(id: CliToolId): string {
  const sandbox = CLI_TOOL_CATALOG[id].sandbox;
  return `${sandbox.planner} / ${sandbox.implementer}`;
}

function implementerAutoApproval(id: CliToolId): string {
  const flags = CLI_TOOL_TRUST[id].implementer.autoAllowFlags;
  return flags.length === 0 ? '—' : flags.join(', ');
}

function credentialEnv(id: CliToolId): string {
  const { channels, env } = CLI_TOOL_CATALOG[id].auth;
  if (env.length === 0) {
    const providerDependent = channels.some((channel) => channel.id === 'provider-dependent');
    return providerDependent ? 'every `*_API_KEY` of the parent' : '—';
  }
  return env.map((name) => `\`${name}\``).join(', ');
}

function authChannelLabels(id: CliToolId): string {
  return CLI_TOOL_CATALOG[id].auth.channels.map((channel) => channel.id).join(', ');
}

function postureCells(posture: string, id: CliToolId): string[] {
  const row = posture.split('\n').find((line) => line.startsWith(`| \`${id}\` |`));
  expect(row, `missing posture row for ${id}`).toBeDefined();
  return (row ?? '')
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

it('lists only active planner capabilities and explains who can ask questions', () => {
  const section = sectionBetween('## Planner capabilities', '## Planner base pipeline');
  const lines = section.split('\n');
  const tableStart = lines.findIndex((line) => line.startsWith('| Backend |'));
  expect(tableStart).toBeGreaterThanOrEqual(0);
  const [header, ...rows] = lines.slice(tableStart).filter((line) => line.startsWith('|'));

  expect.soft(header).toBe('| Backend | Session resume | Effort | Images | Self-summary |');
  for (const row of rows) {
    expect.soft(row.split('|').slice(1, -1), row).toHaveLength(5);
  }
  expect.soft(section).not.toContain('`cli` copilot');
  expect.soft(section).not.toContain('this flag');
  expect(section).toContain('Every planner can ask questions during planning.');
});

describe('canonical CLI runner matrix docs', () => {
  it('anchors the matrix to the runtime catalog module', () => {
    expect(DOC).toContain('Runtime source of truth: `CLI_TOOL_CATALOG` and `CLI_TOOL_TRUST`.');
    expect(DOC).toContain('testing/docs/planners-and-implementers.test.ts');
    expect(DOC).toContain('#### Canonical CLI runner matrix');
  });

  it('keeps support rows aligned with listed tool IDs and versions', () => {
    const support = admittedSupportSection();

    for (const id of listedToolIds) {
      const descriptor = CLI_TOOL_CATALOG[id];
      const row = new RegExp(`\\| \`${id}\` \\|`, 'm');

      expect(support, `missing admitted support row for ${id}`).toMatch(row);
      expect(support).toContain(`| \`${descriptor.command}\` |`);
      expect(support).toContain(formatRoles(descriptor.roles));
      expect(support).toContain(descriptor.compatibility.testedVersion);
      expect(support).toContain(descriptor.compatibility.evidence.asOf);
      expect(support).toContain(formatModelPolicy(id));

      const admittedRow = support.split('\n').find((line) => line.startsWith(`| \`${id}\` |`));
      expect(admittedRow, `missing admitted support row for ${id}`).toBeDefined();
      const typedOutput =
        descriptor.typedOutput.kind === 'fallback'
          ? 'fallback'
          : `${descriptor.typedOutput.kind} from ${descriptor.typedOutput.since}`;
      expect(admittedRow?.trimEnd().endsWith(`| ${typedOutput} |`)).toBe(true);
    }

    expect(support.match(/^\| `tool` \|/m)).not.toBeNull();
    const admittedRows = [...support.matchAll(/^\| `([^`]+)` \|/gm)]
      .map((match) => match[1])
      .filter((id) => id !== 'tool');
    expect(admittedRows).toEqual(listedToolIds);
  });

  it('keeps posture and trust rows aligned with runtime catalog postures', () => {
    const posture = postureSection();
    const ids = [...posture.matchAll(/^\| `([^`]+)` \|/gm)]
      .map((match) => match[1])
      .filter((id) => id !== 'tool');
    expect(ids).toEqual(listedToolIds);

    for (const id of listedToolIds) {
      const descriptor = CLI_TOOL_CATALOG[id];
      const row = new RegExp(`\\| \`${id}\` \\|`, 'm');

      expect(posture, `missing posture row for ${id}`).toMatch(row);
      expect(posture).toContain(formatDirectWrite(id));
      expect(posture).toContain(formatSandbox(id));
      expect(posture).toContain(implementerAutoApproval(id));
      const cells = postureCells(posture, id);
      expect(cells.at(-2)?.replace(/ \([^)]*\)/g, ''), `auth channels of ${id}`).toBe(
        authChannelLabels(id),
      );
      expect(cells.at(-1), `credential env of ${id}`).toBe(credentialEnv(id));
      expect(posture).toContain(
        `${descriptor.shell.planner ? 'yes' : 'no'} / ${descriptor.shell.implementer ? 'yes' : 'no'}`,
      );
      expect(posture).toContain(
        `${descriptor.network.planner ? 'yes' : 'no'} / ${descriptor.network.implementer ? 'yes' : 'no'}`,
      );
    }
  });

  it('documents Command Code without a credential environment variable', () => {
    const posture = postureSection();
    const row = posture.split('\n').find((line) => line.startsWith('| `command-code` |'));

    expect(row, 'missing posture row for command-code').toBeDefined();
    expect(row?.trimEnd().endsWith('| — |')).toBe(true);
    expect(DOC).not.toMatch(/COMMAND.?CODE.*_API_KEY/i);
  });

  it('documents every CLI readiness state and check ID pattern', () => {
    const readiness = sectionBetween('##### Readiness states', '##### Minimal configuration');

    for (const state of CLI_READINESS_STATES) {
      expect(readiness).toContain(`\`${state}\``);
    }
    expect(readiness).toContain('runners.cli.<tool>.readiness');
    expect(readiness).toContain('deriveCliReadiness()');
  });

  it('records Antigravity as an admitted CLI tool', () => {
    expect(CURSOR_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(ANTIGRAVITY_CLI_ADMISSION_VERDICT).toBe('PASS');

    const support = admittedSupportSection();
    const omit = omitSection();

    expect(support).toMatch(/\| `cursor` \|/);
    expect(support).toMatch(/\| `antigravity` \| `agy` \|/);
    expect(omit).not.toContain('| `antigravity` |');
    expect(omit).toContain('No CLI candidate currently sits on an OMIT verdict');
    expect(omit).toContain('Candidate runtime adapter sources must remain absent');
    expect(DOC).toContain('ANTIGRAVITY_CLI_ADMISSION_VERDICT');
    expect(DOC).toContain('CURSOR_CLI_ADMISSION_VERDICT');
  });

  it('records excluded candidate verdict wording without support rows', () => {
    const support = admittedSupportSection();
    const excluded = excludedSection();

    for (const id of EXCLUDED_CLI_TOOL_IDS) {
      expect(support).not.toMatch(new RegExp(`\\| \`${id}\` \\|`));
      expect(excluded).toContain(`| \`${id}\` |`);
    }

    expect(excluded).toContain('written Kiro/AWS permission');
    expect(excluded).toContain('credentialed stable-2.x staged fixture');
    expect(excluded).toContain('2026-06-18');
    expect(excluded).toContain('conditional Antigravity route');
    expect(excluded).toContain('separate Gemini API provider path');
    expect(excluded).toContain('| `auggie` | DEFER |');
    expect(excluded).toContain('| `junie` | DEFER |');
    expect(excluded).toContain('| `qwen` | REJECT |');
    expect(excluded).toContain('| `cline` | FUTURE |');
    expect(excluded).toContain('generic/BYOK');
  });
});
