import { seedStaleDiscovery } from '#testing/helpers/factories/detection.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import { configStore } from '../../stores/project/config.js';
import { detectionStore } from '../../stores/discovery/detection.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import { PLANNER_INHERITANCE } from '../../core/crew/identity.js';
import { FIRST_RUN_NOTE } from '../../core/discovery/copy.js';
import { glyph, spinnerFrames } from '../../lib/glyphs.js';
import { BootManifest } from './boot-manifest.js';

const CONTEXTS = { readiness: 'ctx-r', modelsDev: 'ctx-m', cliModels: 'ctx-c' };

function laneLine(frame: string, label: string): string {
  return frame.split('\n').find((line) => line.trim().endsWith(label)) ?? '';
}

describe('BootManifest', () => {
  beforeEach(() => {
    forceUnicodeGlyphs();
    modelCacheStore.reset();
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code', model: 'auto' } }),
    });
  });

  it('shows every seat, the discovery lanes, and the spinner while cold', () => {
    detectionStore.beginRefresh({ contexts: CONTEXTS });
    const ui = renderFeature(<BootManifest />);
    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('PLAN');
    expect(frame).toContain('BUILD');
    expect(frame).toContain('REVIEW');
    expect(frame).toContain(PLANNER_INHERITANCE.mark);
    expect(frame).toContain('tools');
    expect(frame).toContain('model catalog');
    expect(frame).toContain('model lists');
    expect(spinnerFrames().some((spinner) => frame.includes(spinner))).toBe(true);
    expect(frame).toContain(FIRST_RUN_NOTE);
    expect(frame).not.toContain('models.dev');
    ui.unmount();
  });

  it('names REVIEW None instead of the inheritance sentence', () => {
    configStore.__testReset({
      projectDir: '/tmp/project',
      config: makeConfig({ reviewer: 'none' }),
    });
    detectionStore.beginRefresh({ contexts: CONTEXTS });
    const ui = renderFeature(<BootManifest />);
    const frame = stripAnsiStyles(ui.lastFrame());

    expect(frame.split('\n').find((line) => line.includes('REVIEW'))).toContain('None');
    expect(frame).not.toContain(PLANNER_INHERITANCE.mark);
    ui.unmount();
  });

  it('ticks a found seat to a check once detection lands', () => {
    detectionStore.setDetection({
      cliTools: [cliDetectionFor('ready', 'claude-code')],
      providers: [],
    });
    const ui = renderFeature(<BootManifest />);
    const frame = stripAnsiStyles(ui.lastFrame());
    expect(frame).toContain('✓');
    ui.unmount();
  });

  it.each([
    ['ticks', ['ollama/llama3'], glyph('check', 'unicode')],
    ['warns on', ['lmstudio/qwen3'], glyph('statusWarning', 'unicode')],
  ])(
    '%s a seat on a tool that stores no credential by whether its model list serves the route',
    (_case, models, mark) => {
      configStore.__testReset({
        projectDir: '/tmp/project',
        config: makeConfig({ planner: { kind: 'cli', tool: 'opencode', model: 'ollama/llama3' } }),
      });
      seedStaleDiscovery({
        providers: [],
        cliTools: [
          cliDetectionFor('unauthenticated', 'opencode', { providerAuth: { kind: 'empty' } }),
        ],
        cliCatalogs: [{ tool: 'opencode', models: models.map((id) => ({ id })), probedAt: 100 }],
        fetchedAt: 100,
        validatedAt: 100,
        generation: 0,
        requestId: 0,
        contexts: CONTEXTS,
      });
      const ui = renderFeature(<BootManifest />);
      const plan = stripAnsiStyles(ui.lastFrame())
        .split('\n')
        .find((line) => line.includes('PLAN'));
      expect(plan?.trim().endsWith(mark)).toBe(true);
      ui.unmount();
    },
  );

  describe.each(['opencode', 'kilo-code'] as const)('automatic %s seats', (tool) => {
    it.each([undefined, 'AuTo'])('marks readiness by selected route for %s', (model) => {
      configStore.__testReset({
        projectDir: '/tmp/project',
        config: makeConfig({ planner: { kind: 'cli', tool, model } }),
      });
      const catalog = { tool, models: [{ id: 'ollama/llama3' }], probedAt: 100 };
      for (const state of ['unauthenticated', 'ready'] as const) {
        const readyModel = state === 'ready' ? 'anthropic/sonnet' : 'ollama/llama3';
        for (const selectedModel of [readyModel, undefined]) {
          seedStaleDiscovery({
            providers: [],
            cliTools: [
              {
                ...cliDetectionFor(state, tool, {
                  providerAuth:
                    state === 'ready'
                      ? {
                          kind: 'read',
                          facts: [{ id: 'anthropic', provider: 'Anthropic', source: 'oauth' }],
                        }
                      : { kind: 'empty' },
                }),
                ...(selectedModel !== undefined && { selectedModel }),
              },
            ],
            cliCatalogs: [catalog],
            fetchedAt: 100,
            validatedAt: 100,
            generation: 0,
            requestId: 0,
            contexts: CONTEXTS,
          });
          const ui = renderFeature(<BootManifest />);
          const plan = stripAnsiStyles(ui.lastFrame())
            .split('\n')
            .find((line) => line.includes('PLAN'));
          ui.unmount();
          const mark = glyph(
            state === 'ready' || selectedModel !== undefined ? 'check' : 'statusWarning',
            'unicode',
          );
          expect.soft(plan?.trimEnd().at(-1), `${state}, host model ${selectedModel}`).toBe(mark);
        }
      }
    });
  });

  it('leaves a remembered stale lane pending instead of checking it off', () => {
    seedStaleDiscovery({
      providers: [],
      cliTools: [],
      fetchedAt: 100,
      validatedAt: 100,
      generation: 0,
      requestId: 0,
      contexts: CONTEXTS,
    });
    const ui = renderFeature(<BootManifest />);
    const line = laneLine(stripAnsiStyles(ui.lastFrame()), 'tools');
    expect(line).not.toContain(glyph('check', 'unicode'));
    expect(line).toContain('·');
    ui.unmount();
  });
});
