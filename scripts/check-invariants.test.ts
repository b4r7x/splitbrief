import { describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { runInvariantGates } from './check-invariants.js';
import { gates as registeredGates, type Gate } from './invariants/gates.js';

function gatesWithId(id: string): readonly Gate[] {
  return registeredGates.filter((gate) => gate.id === id);
}

function captureLog(): { lines: string[]; log: (line?: string) => void } {
  const lines: string[] = [];
  return { lines, log: (line) => line !== undefined && lines.push(line) };
}

describe('check-invariants', () => {
  it('registry and manual contain one barrel rule and one engine React rule', () => {
    const manual = readFileSync('docs/INVARIANTS.md', 'utf8');
    const retained = ['1', '12', '12c', '30'];
    const ids = [...retained, '35', '12b'];
    expect(ids.flatMap((id) => gatesWithId(id).map((gate) => gate.id))).toEqual(retained);
    expect(ids.filter((id) => manual.includes(`| ${id} |`))).toEqual(retained);
  });

  it.each(['10', '11', '13', '14', '22', '28', '34', '49', '50', '51', '53', '54', '55'])(
    'keeps regression guard %s',
    (id) => {
      expect(gatesWithId(id)).toHaveLength(1);
      expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain(`| ${id} |`);
    },
  );

  it('registers and documents the unit test launch gate 58', () => {
    const gates = gatesWithId('58');
    expect(gates).toHaveLength(1);
    expect(gates[0]?.command).toBe('tsx scripts/unit-test-launches.ts | wc -l');
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('| 58 |');
  });

  it('registers and documents the e2e terminal gate 62', () => {
    const gates = gatesWithId('62');
    expect(gates).toHaveLength(1);
    const [gate] = gates;
    if (gate === undefined) throw new Error('gate 62 is not registered');

    expect(gate.expected).toBe(0);
    const command = gate.command.replaceAll('|', '\\|');
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain(`| 62 | \`${command}\` | 0 |`);
  });

  it('registers and documents the test time limit gate 63', () => {
    const gates = gatesWithId('63');
    expect(gates).toHaveLength(1);
    expect(gates[0]?.command).toBe('tsx scripts/test-time-limits.ts | wc -l');
    expect(gates[0]?.expected).toBe(0);
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('| 63 |');
  });

  it('fails closed when a gate command fails', () => {
    const gate: Gate = {
      id: 'broken',
      description: 'Broken gate',
      command: 'missing-tool',
      expected: 0,
    };
    const { lines, log } = captureLog();

    const failed = runInvariantGates(
      [gate],
      () => {
        throw new Error('missing-tool');
      },
      log,
    );

    expect(failed).toBe(1);
    expect(lines).toEqual([
      '  ✗ [broken] Broken gate: command failed: missing-tool (expected 0) FAIL',
    ]);
  });

  it('fails closed when a pipeline hides a broken command behind wc', () => {
    const gate: Gate = {
      id: 'pipeline',
      description: 'Broken pipeline',
      command: '__splitbrief_missing_command__ | wc -l',
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(
      execSync('bash -c "__splitbrief_missing_command__ | wc -l"', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    ).toBe('0');
    expect(runInvariantGates([gate], undefined, log)).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^ {2}✗ \[pipeline\] Broken pipeline: command failed: .+ \(expected 0\) FAIL$/u,
    );
  });

  it('fails closed when a silent pipeline stage exits nonzero before wc', () => {
    const gate: Gate = {
      id: 'silent-pipeline',
      description: 'Silent broken pipeline',
      command: 'false | wc -l',
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(
      execSync('bash -c "false | wc -l"', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    ).toBe('0');
    expect(runInvariantGates([gate], undefined, log)).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^ {2}✗ \[silent-pipeline\] Silent broken pipeline: command failed: .+ \(expected 0\) FAIL$/u,
    );
  });

  it('gate 19 pipeline shape fails closed when the wrapped tool crashes to stderr', () => {
    const crash = 'sh -c \'echo "boom: tool crashed" >&2; exit 2\'';
    const gate: Gate = {
      id: 'tool-crash',
      description: 'Tool crash via gate 19 shape',
      command: `{ ${crash} | rg . || true; } | wc -l`,
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(runInvariantGates([gate], undefined, log)).toBe(1);
    expect(lines).toEqual([
      '  ✗ [tool-crash] Tool crash via gate 19 shape: command failed: boom: tool crashed (expected 0) FAIL',
    ]);
  });

  it('gate 19 shape counts a clean matching run as PASS when injected', () => {
    const gate: Gate = {
      id: 'matching',
      description: 'Matching count',
      command: 'unused',
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(runInvariantGates([gate], () => '0', log)).toBe(0);
    expect(lines).toEqual(['  ✓ [matching] Matching count: 0 (expected 0) PASS']);
  });

  it('gate 19 shape still counts findings on a clean (non-crashing) tool run', () => {
    const findings = 'printf "finding-a\\nfinding-b\\n"';
    const gate: Gate = {
      id: 'findings',
      description: 'Findings counted',
      command: `{ ${findings} | rg . || true; } | wc -l`,
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(runInvariantGates([gate], undefined, log)).toBe(1);
    expect(lines).toEqual(['  ✗ [findings] Findings counted: 2 (expected 0) FAIL']);
  });

  it('fails closed when gate output is not numeric', () => {
    const gate: Gate = {
      id: 'nonnumeric',
      description: 'Nonnumeric gate',
      command: 'printf not-a-number',
      expected: 0,
    };
    const { lines, log } = captureLog();

    expect(runInvariantGates([gate], undefined, log)).toBe(1);
    expect(lines).toEqual([
      '  ✗ [nonnumeric] Nonnumeric gate: invalid output "not-a-number" (expected 0) FAIL',
    ]);
  });

  it('runs brand gate 27 through the fail-closed command runner', () => {
    const brandGates = gatesWithId('27');
    const commands: string[] = [];
    const execCommand = (command: string): string => {
      commands.push(command);
      throw new Error('brand scan failed');
    };
    const { lines, log } = captureLog();

    expect(brandGates).toHaveLength(1);
    expect(runInvariantGates(brandGates, execCommand, log)).toBe(1);
    expect(commands).toEqual(brandGates.map((gate) => gate.command));
    expect(lines).toEqual([
      '  ✗ [27] Maintained tree uses only canonical SPLITBRIEF identity: command failed: brand scan failed (expected 0) FAIL',
    ]);
  });

  it('keeps the broad-cast allowlist synchronized with the documented type guard boundary', () => {
    const [gate] = gatesWithId('17c');
    if (gate === undefined) throw new Error('gate 17c is not registered');

    expect(gate.command).toContain('utils/type-guards');
    expect(readFileSync('CLAUDE.md', 'utf8')).toContain('src/utils/type-guards.ts');
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('utils/type-guards');
  });

  it('gate 17c ignores ESM import and export aliases but still counts a broad cast', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-gate-17c-'));
    try {
      writeFileSync(
        join(root, 'aliases.ts'),
        "import { MODES as MODES_SPEC } from './modes.js';\nexport { MODES_SPEC as MODES_TABLE };\n",
      );
      const [gate] = gatesWithId('17c');
      if (gate === undefined) throw new Error('gate 17c is not registered');
      const retargeted = { ...gate, command: gate.command.replaceAll('src/', `${root}/`) };

      expect(runInvariantGates([retargeted], undefined, captureLog().log)).toBe(0);

      writeFileSync(join(root, 'cast.ts'), 'const seat = row as SeatRow;\n');
      const withCast = captureLog();

      expect(runInvariantGates([retargeted], undefined, withCast.log)).toBe(1);
      expect(withCast.lines).toEqual([
        expect.stringContaining('[17c] No incidental broad as-casts'),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('registers architecture and transport gates 28 through 34', () => {
    const ids = ['28', '29', '30', '31', '32', '33', '34'] as const;
    for (const id of ids) {
      expect(gatesWithId(id)).toHaveLength(1);
    }
  });

  it('runs legacy CLI gate 28 through the fail-closed command runner', () => {
    const legacyGates = gatesWithId('28');
    const commands: string[] = [];
    const execCommand = (command: string): string => {
      commands.push(command);
      throw new Error('rg failed');
    };
    const { lines, log } = captureLog();

    expect(runInvariantGates(legacyGates, execCommand, log)).toBe(1);
    expect(commands).toEqual(legacyGates.map((gate) => gate.command));
    expect(lines).toEqual([
      '  ✗ [28] Zero legacy CLI_TOOLS / cli-tools.ts / clampPromptForArgv: command failed: rg failed (expected 0) FAIL',
    ]);
  });

  it('passes architecture gates 28 through 34 on the maintained tree', () => {
    const architectureGates = [
      ...gatesWithId('28'),
      ...gatesWithId('29'),
      ...gatesWithId('30'),
      ...gatesWithId('31'),
      ...gatesWithId('32'),
      ...gatesWithId('33'),
      ...gatesWithId('34'),
    ];
    const { lines, log } = captureLog();

    expect(runInvariantGates(architectureGates, undefined, log)).toBe(0);
    expect(lines).toEqual(
      architectureGates.map((gate) => `  ✓ [${gate.id}] ${gate.description}: 0 (expected 0) PASS`),
    );
  });

  it.each([
    ['scripts/conformance/provider/other.ts', 1],
    ['src/engine/providers/other.ts', 1],
    ['src/engine/providers/openai-stream/request.ts', 0],
  ])('gate 32 counts SDK calls in %s as %i violations', (file, expected) => {
    const root = createTempDir('splitbrief-gate-32');
    try {
      mkdirSync(join(root, 'scripts/conformance/provider'), { recursive: true });
      mkdirSync(join(root, 'src/engine/providers/openai-stream'), { recursive: true });
      writeFileSync(join(root, 'scripts/conformance/provider/unregistered.ts'), '');
      writeFileSync(join(root, 'src/engine/providers/llama-cpp.ts'), '');
      writeFileSync(join(root, file), 'client.chat.completions.create(request);\n');
      const [gate] = gatesWithId('32');
      if (gate === undefined) throw new Error('gate 32 is not registered');
      const { lines, log } = captureLog();

      runInvariantGates([{ ...gate, command: `cd "${root}" && ${gate.command}` }], undefined, log);

      expect(lines).toEqual([
        expect.stringContaining(`[32] ${gate.description}: ${expected} (expected 0)`),
      ]);
    } finally {
      cleanupTempDir(root);
    }
  });

  it('documents gate 32 fetch, stream, and SDK search paths', () => {
    const row = readFileSync('docs/INVARIANTS.md', 'utf8')
      .split('\n')
      .find((line) => line.startsWith('| 32 |'));
    for (const path of [
      'scripts/conformance/provider/unregistered.ts',
      'src/engine/providers/llama-cpp.ts',
      'scripts/conformance/provider/',
      'src/engine/providers/',
      'src/engine/providers/openai-stream/',
    ]) {
      expect(row).toContain(`\`${path}\``);
    }
  });

  it('gate 33 detects a commercial metadata fetch retargeted at a synthetic tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-gate-33-'));
    try {
      mkdirSync(join(root, 'engine/providers'), { recursive: true });
      writeFileSync(
        join(root, 'engine/providers/pricing.ts'),
        'const pricing = await fetchJsonWithTimeout(PRICING_URL, 5_000);\n',
      );
      writeFileSync(join(root, 'engine/providers/terms.ts'), 'export const termsURL = TERMS;\n');
      const [gate] = gatesWithId('33');
      if (gate === undefined) throw new Error('gate 33 is not registered');
      const { lines, log } = captureLog();

      expect(
        runInvariantGates(
          [{ ...gate, command: gate.command.replaceAll('src/', `${root}/`) }],
          undefined,
          log,
        ),
      ).toBe(1);
      expect(lines).toEqual([
        expect.stringContaining(
          '[33] No runtime commercial metadata URL fetch outside models.dev module: 2 (expected 0) FAIL',
        ),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('guards the settings surfaces that now host the seat rows in gate 31', () => {
    const [gate] = gatesWithId('31');
    if (gate === undefined) throw new Error('gate 31 is not registered');

    expect(gate.command).toContain('src/features/settings');
    expect(gate.command).toContain('src/app/overlays/settings.tsx');
    expect(gate.command).not.toContain('src/app/overlays/crew.tsx');
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('src/app/overlays/settings.tsx');
  });

  it('guards the crew step of the setup page that now sizes the crew panel in gate 46', () => {
    const [gate] = gatesWithId('46');
    if (gate === undefined) throw new Error('gate 46 is not registered');

    expect(gate.command).toContain('src/features/crew/setup/crew-step.tsx');
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain(
      'src/features/crew/setup/crew-step.tsx',
    );
  });

  it('passes the responsive-width gate 46 on the maintained tree', () => {
    const gates = gatesWithId('46');
    expect(gates).toHaveLength(1);
    const { lines, log } = captureLog();

    expect(runInvariantGates(gates, undefined, log)).toBe(0);
    expect(lines).toEqual(
      gates.map((gate) => `  \u2713 [${gate.id}] ${gate.description}: 0 (expected 0) PASS`),
    );
  });

  it('gate 46 detects pinned widths retargeted at a synthetic tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-gate-46-'));
    try {
      for (const dir of [
        'app/overlays',
        'app/screens',
        'features/crew/setup',
        'features/home',
        'features/runners',
        'features/start-preparation',
        'components/overlays',
        'components/pickers',
      ]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(join(root, 'app/screens/home.tsx'), 'export const Home = () => null;\n');
      writeFileSync(join(root, 'app/screens/setup.tsx'), 'export const Setup = () => null;\n');
      writeFileSync(
        join(root, 'features/crew/setup/crew-step.tsx'),
        'export const CrewStep = () => null;\n',
      );
      writeFileSync(
        join(root, 'app/overlays/pinned.tsx'),
        'export const P = <Box maxWidth={64} />;\n',
      );
      writeFileSync(join(root, 'features/home/layout.ts'), 'export const w = isSmall ? 60 : 84;\n');
      writeFileSync(join(root, 'registry.ts'), 'export const locators = [];\n');
      const [gate] = gatesWithId('46');
      if (gate === undefined) throw new Error('gate 46 is not registered');
      const { lines, log } = captureLog();
      const retargeted = gate.command
        .replaceAll('src/', `${root}/`)
        .replaceAll('" src ', `" ${root} `)
        .replaceAll('testing/visual/locators/registry.ts', join(root, 'registry.ts'));

      expect(runInvariantGates([{ ...gate, command: retargeted }], undefined, log)).toBe(1);
      // one `maxWidth=` prop plus one width-carrying `isSmall` branch
      expect(lines).toEqual([
        expect.stringContaining('[46] Pinned overlay widths are gone: 2 (expected 0) FAIL'),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the run-contract gates 49 through 52 on the maintained tree', () => {
    const gates = [
      ...gatesWithId('49'),
      ...gatesWithId('50'),
      ...gatesWithId('51'),
      ...gatesWithId('52'),
    ];
    expect(gates).toHaveLength(4);
    const { lines, log } = captureLog();

    expect(runInvariantGates(gates, undefined, log)).toBe(0);
    expect(lines).toEqual(
      gates.map((gate) => `  \u2713 [${gate.id}] ${gate.description}: 0 (expected 0) PASS`),
    );
  });

  it('gates 49 through 52 detect the retired vocabulary in a synthetic tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-run-contract-'));
    try {
      for (const dir of ['core/state', 'core/sessions', 'core/schemas', 'features/workflow']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(
        join(root, 'core/state/machine.ts'),
        "case 'REJECT_SPEC':\n  return resetToIdle(state);\n",
      );
      writeFileSync(join(root, 'core/sessions/phases.ts'), 'export function isResumable() {}\n');
      writeFileSync(
        join(root, 'core/schemas/config.ts'),
        'maxBudget: z.number(),\ncostTier: z.string(),\n',
      );
      writeFileSync(
        join(root, 'features/workflow/driver.ts'),
        "import { createEventBus } from '../../engine/events/bus.js';\n",
      );
      const gates = [
        ...gatesWithId('49'),
        ...gatesWithId('50'),
        ...gatesWithId('51'),
        ...gatesWithId('52'),
      ].map((gate) => ({
        ...gate,
        command: gate.command
          .replaceAll('src/features', `${root}/features`)
          .replaceAll('src', root),
      }));
      const { lines, log } = captureLog();

      expect(runInvariantGates(gates, undefined, log)).toBe(4);
      expect(lines).toEqual([
        expect.stringContaining('[49]'),
        expect.stringContaining('[50]'),
        expect.stringContaining('[51]'),
        expect.stringContaining('[52]'),
      ]);
      for (const line of lines) expect(line).toContain('FAIL');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the no-faint-text gate 56 on the maintained tree', () => {
    const gates = gatesWithId('56');
    expect(gates).toHaveLength(1);
    const { lines, log } = captureLog();

    expect(runInvariantGates(gates, undefined, log)).toBe(0);
    expect(lines).toEqual(
      gates.map((gate) => `  ✓ [${gate.id}] ${gate.description}: 0 (expected 0) PASS`),
    );
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('| 56 |');
  });

  it('gate 56 detects every spelling of faint text in a synthetic tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-gate-56-'));
    try {
      mkdirSync(join(root, 'components'), { recursive: true });
      writeFileSync(
        join(root, 'components/row.tsx'),
        [
          'export const A = <Text dimColor>a</Text>;',
          "export const b = ansis.dim('b');",
          "export const c = chalk.dim('c');",
          "export const d = '\\x1b[2md\\x1b[0m';",
          "export const e = '\\u001b[2me\\u001b[0m';",
          '',
        ].join('\n'),
      );
      writeFileSync(join(root, 'components/row.test.tsx'), 'const ok = <Text dimColor />;\n');
      const [gate] = gatesWithId('56');
      if (gate === undefined) throw new Error('gate 56 is not registered');
      const { lines, log } = captureLog();
      const retargeted = { ...gate, command: gate.command.replace(' src ', ` ${root} `) };

      expect(runInvariantGates([retargeted], undefined, log)).toBe(1);
      expect(lines).toEqual([expect.stringContaining('[56]')]);
      expect(lines[0]).toContain(': 5 (expected 0) FAIL');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the ThemeText gate 57 on the maintained tree', () => {
    const gates = gatesWithId('57');
    expect(gates).toHaveLength(1);
    const { lines, log } = captureLog();

    expect(runInvariantGates(gates, undefined, log)).toBe(0);
    expect(lines).toEqual(
      gates.map((gate) => `  ✓ [${gate.id}] ${gate.description}: 0 (expected 0) PASS`),
    );
    expect(readFileSync('docs/INVARIANTS.md', 'utf8')).toContain('| 57 |');
  });

  it('gate 57 detects named Ink Text imports and exempts the wrapper and tests', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-gate-57-'));
    try {
      mkdirSync(join(root, 'components'), { recursive: true });
      writeFileSync(join(root, 'components/row.tsx'), "import { Box, Text } from 'ink';\n");
      writeFileSync(
        join(root, 'components/aliased.tsx'),
        'import {\n  Text as InkText,\n  Box,\n} from "ink";\n',
      );
      writeFileSync(join(root, 'components/theme.tsx'), "import { Text } from 'ink';\n");
      writeFileSync(join(root, 'components/row.test.tsx'), "import { Text } from 'ink';\n");
      writeFileSync(join(root, 'components/types.tsx'), "import { type TextProps } from 'ink';\n");
      const [gate] = gatesWithId('57');
      if (gate === undefined) throw new Error('gate 57 is not registered');
      const { lines, log } = captureLog();
      const retargeted = { ...gate, command: gate.command.replace(' src ', ` ${root} `) };

      expect(runInvariantGates([retargeted], undefined, log)).toBe(1);
      expect(lines).toEqual([expect.stringContaining('[57]')]);
      expect(lines[0]).toContain(': 2 (expected 0) FAIL');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gate 50 matches retired tokens as whole words, not compound names', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitbrief-run-contract-words-'));
    try {
      mkdirSync(join(root, 'engine/orchestrator/isolation'), { recursive: true });
      writeFileSync(
        join(root, 'engine/orchestrator/isolation/retention.ts'),
        'export function isResumableWorkspaceStop(): boolean {\n  return true;\n}\n',
      );
      const [gate] = gatesWithId('50');
      if (gate === undefined) throw new Error('gate 50 is not registered');
      const { lines, log } = captureLog();
      const target = { ...gate, command: gate.command.replaceAll('src', root) };

      expect(runInvariantGates([target], undefined, log)).toBe(0);
      expect(lines).toEqual([`  \u2713 [50] ${gate.description}: 0 (expected 0) PASS`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
