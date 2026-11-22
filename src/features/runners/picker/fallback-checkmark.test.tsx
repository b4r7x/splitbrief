import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionsFor } from '#testing/helpers/factories/detection.js';
import { PINNED_CLAUDE_CODE_OPTIONS } from '#testing/helpers/factories/model-cache.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { ToolModelPicker } from '../../../app/overlays/runners.js';
import { configPath } from '../../../core/config/load/document.js';
import { loadConfig } from '../../../core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { Config } from '../../../core/schemas/config.js';
import { detectionStore } from '../../../stores/discovery/detection.js';
import { modelCacheStore } from '../../../stores/discovery/model-cache/state.js';
import { configStore } from '../../../stores/project/config.js';
import { overlayStore } from '../../../stores/ui/overlay.js';
import { terminalSizeStore } from '../../../stores/ui/terminal-size.js';

const viewport = { cols: 140, rows: 40 };
const DOWN = '\x1b[B';
const UP = '\x1b[A';
const LEFT = '\x1b[D';
const ENTER = '\r';
const ESC = '\x1b';
const CLAUDE = 'Claude Code CLI';
const CODEX = 'OpenAI Codex CLI';
const build = { kind: 'cli', tool: 'claude-code', model: 'opus' } as const;
const savedClaude = { ...build, fallback: { tool: 'claude-code', model: 'sonnet' } } as const;

beforeEach(() => {
  resetAllStores();
  forceUnicodeGlyphs();
  terminalSizeStore.__testReset(viewport);
  modelCacheStore.__testSetClaudeCodeModelOptions(PINNED_CLAUDE_CODE_OPTIONS);
  detectionStore.setDetection({
    providers: [],
    cliTools: cliDetectionsFor('ready', ['claude-code', 'codex']),
  });
});

afterEach(resetAllStores);

function openPicker(role: 'implementer' | 'reviewer' = 'implementer') {
  overlayStore.open(
    role === 'implementer' ? 'implementer-fallback-picker' : 'reviewer-fallback-picker',
  );
  const ui = renderFeature(<ToolModelPicker role={role} slot="fallback" />, viewport);
  const frame = () => stripAnsiStyles(ui.lastFrame());
  const toolRows = () =>
    frame()
      .split('\n')
      .map((row) => row.split('│')[1]?.trim() ?? '');
  return {
    frame,
    toolRows,
    checked: () => toolRows().filter((row) => row.endsWith('✓')),
    press: async (key: string) => {
      await flushEffects();
      ui.stdin.write(key);
      await flushEffects();
    },
    close: ui.unmount,
  };
}

async function inProject(config: Config, run: (projectDir: string) => Promise<void>) {
  await withTempDir('fallback-checkmark', async (projectDir) => {
    writeConfig(projectDir, config);
    configStore.load(projectDir);
    await run(projectDir);
  });
}

type Picker = ReturnType<typeof openPicker>;

async function browseCodex(picker: Picker, from: 'None' | typeof CLAUDE) {
  if (from === 'None') await picker.press(DOWN);
  await picker.press(DOWN);
  expect(picker.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
  await picker.press(ENTER);
  await vi.waitFor(() => expect(picker.frame()).toMatch(/▌ auto\b/u));
  expect(picker.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
}

it.each([
  {
    title: 'None stays the only checked row while browsing a tool',
    implementer: build,
    saved: 'None',
  },
  {
    title: 'saved tool stays checked while browsing another tool',
    implementer: savedClaude,
    saved: CLAUDE,
  },
] as const)('$title', async ({ implementer, saved }) => {
  await inProject(makeConfig({ implementer }), async (projectDir) => {
    const before = readFileSync(configPath(projectDir), 'utf8');
    const picker = openPicker();
    try {
      await browseCodex(picker, saved);
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(before);
      expect(picker.checked()).toEqual([expect.stringContaining(saved)]);
    } finally {
      picker.close();
    }
  });
});

it('checks the new fallback after saving it and reopening the picker', async () => {
  await inProject(makeConfig({ implementer: build }), async (projectDir) => {
    const picker = openPicker();
    try {
      await browseCodex(picker, 'None');
      await picker.press(ENTER);
      await vi.waitFor(() => expect(overlayStore.get().active).toBe('none'));
      expect(loadConfig(projectDir).config.implementer).toMatchObject({
        ...build,
        fallback: { tool: 'codex' },
      });
    } finally {
      picker.close();
      await flushEffects();
    }

    const reopened = openPicker();
    try {
      await reopened.press(UP);
      expect(reopened.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CLAUDE}`));
      expect(reopened.checked()).toEqual([expect.stringContaining(CODEX)]);
    } finally {
      reopened.close();
    }
  });
});

it('keeps the saved fallback after canceling a browse', async () => {
  await inProject(makeConfig({ implementer: savedClaude }), async (projectDir) => {
    const before = readFileSync(configPath(projectDir), 'utf8');
    const picker = openPicker();
    try {
      await browseCodex(picker, CLAUDE);
      await picker.press(ESC);
      expect(overlayStore.get().active).toBe('none');
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(before);
    } finally {
      picker.close();
      await flushEffects();
    }

    const reopened = openPicker();
    try {
      await reopened.press(DOWN);
      expect(reopened.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
      expect(reopened.checked()).toEqual([expect.stringContaining(CLAUDE)]);
    } finally {
      reopened.close();
    }
  });
});

it('keeps the saved fallback when the picker refuses to save the current BUILD tool and model', async () => {
  const implementer = { ...savedClaude, tool: 'codex', model: 'auto' } as const;
  await inProject(makeConfig({ implementer }), async (projectDir) => {
    const before = readFileSync(configPath(projectDir), 'utf8');
    const picker = openPicker();
    try {
      await browseCodex(picker, CLAUDE);
      await picker.press(ENTER);
      await vi.waitFor(() => expect(picker.frame()).toContain('choose another tool or model'));
      expect(readFileSync(configPath(projectDir), 'utf8')).toBe(before);
      await picker.press(LEFT);
      expect(picker.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
      expect(picker.checked()).toEqual([expect.stringContaining(CLAUDE)]);
    } finally {
      picker.close();
    }
  });
});

it('shows zero check marks when the tool filter excludes the saved fallback', async () => {
  await inProject(makeConfig({ implementer: savedClaude }), async () => {
    const picker = openPicker();
    try {
      await picker.press('codex');
      expect(picker.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
      expect(picker.toolRows().join('\n')).not.toContain(CLAUDE);
      expect(picker.toolRows()).toContain('None');
      expect(picker.checked()).toEqual([]);
    } finally {
      picker.close();
    }
  });
});

it.each([
  { title: 'marks the inherited PLAN fallback in REVIEW', planner: savedClaude, saved: CLAUDE },
  {
    title: 'marks None when REVIEW inherits a PLAN without a fallback',
    planner: build,
    saved: 'None',
  },
] as const)('$title', async ({ planner, saved }) => {
  await inProject(makeConfig({ planner }), async () => {
    const picker = openPicker('reviewer');
    try {
      if (saved === 'None') await picker.press(DOWN);
      await picker.press(DOWN);
      expect(picker.toolRows()).toContainEqual(expect.stringContaining(`▌ ${CODEX}`));
      expect(picker.checked()).toEqual([expect.stringContaining(saved)]);
    } finally {
      picker.close();
    }
  });
});
