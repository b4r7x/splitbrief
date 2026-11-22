import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTempDir } from '#testing/helpers/temp-dir.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import {
  isTuiShotsFrame,
  S9_RENDER_CHECKS,
  writeTuiShotsRender,
} from '#testing/helpers/tui-shots-renders.js';
import { createEvidenceLedger } from '../../../core/evidence/ledger-state.js';
import { withUpdatedTask } from '#testing/helpers/evidence-ledger.js';
import { seatSupportsImages } from '../../../core/runners/capabilities.js';
import { deriveReviewOutcome, verificationKey } from '../../../core/review/verdict.js';
import { taskId, type Check } from '../../../core/schemas/task.js';
import type { EvidenceCheckEntry, EvidenceLedger } from '../../../core/schemas/evidence.js';
import type { ReviewVerdict } from '../../../core/schemas/review/verdict.js';
import { buildFinalReviewPrompt } from '../../spec/prompts/review/final.js';
import {
  MAX_RENDER_IMAGES_PER_CHECK,
  NO_VISION_REVIEW,
  forceUnverifiedRenderCriteria,
  reviewRenders,
} from './renders.js';

const RENDER_A = 'chk-dashboard';
const RENDER_B = 'chk-settings';
const CANDIDATE = 'candidate-current';

function renderCheck(id: string, value: string): Check {
  return { id, kind: 'render', value };
}

function registryOf(...checks: Check[]): ReadonlyMap<string, Check> {
  return new Map(checks.map((check) => [check.id, check]));
}

function checkEntry(
  id: string,
  paths: readonly string[],
  workspaceSnapshotId = CANDIDATE,
): EvidenceCheckEntry {
  return {
    id,
    artifacts: paths.map((path) => ({ path, sha256: 'a'.repeat(64) })),
    workspaceSnapshotId,
    ts: 'ts',
  };
}

function ledgerWithChecks(checks: readonly EvidenceCheckEntry[]): EvidenceLedger {
  const ledger = createEvidenceLedger({
    sessionId: 'session-1',
    feature: 'feature',
    tasks: [makeTask({ status: 'done' })],
  });
  return withUpdatedTask(ledger, 'T001', (task) => ({ ...task, checks: [...checks] }));
}

function writePng(path: string): void {
  writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

function passVerdict(): ReviewVerdict {
  return {
    tasks: [{ id: taskId('T001'), plan: 'met', note: '' }],
    criteria: [
      { id: 'C1', status: 'pass', evidence: '' },
      { id: 'C2', status: 'pass', evidence: '' },
    ],
    findings: [],
  };
}

/** Each path is named after the first "not attached" in the section. */
function expectNamedAsNotAttached(
  section: string | undefined,
  notAttached: readonly string[],
): void {
  expect(section).toBeDefined();
  const text = section ?? '';
  const boundary = text.indexOf('not attached');
  expect(boundary).toBeGreaterThan(-1);
  for (const path of notAttached) {
    expect(text.indexOf(path, boundary)).toBeGreaterThan(boundary);
  }
}

/** Each path is named before the first "not attached" in the section, and never after it. */
function expectNamedAsAttached(section: string | undefined, attached: readonly string[]): void {
  expect(section).toBeDefined();
  const text = section ?? '';
  const boundary = text.indexOf('not attached');
  expect(boundary).toBeGreaterThan(-1);
  for (const path of attached) {
    expect(text.indexOf(path)).toBeGreaterThan(-1);
    expect(text.indexOf(path)).toBeLessThan(boundary);
    expect(text.indexOf(path, boundary)).toBe(-1);
  }
}

describe('reviewRenders', () => {
  it('attaches a render PNG when the seat takes images', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, [png])]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.missingCheckIds).toEqual([]);
    expect(renders.images).toHaveLength(1);
    expect(renders.images[0]?.path.endsWith('dashboard.png')).toBe(true);
    expect(renders.section).toContain(png);
    expect(renders.section).not.toContain(NO_VISION_REVIEW);
    const prompt = buildFinalReviewPrompt({
      spec: 'spec',
      taskBriefs: 'briefs',
      renders: renders.section,
    });
    expect(prompt).toContain('## Renders');
    expect(prompt).toContain(png);
    expect(prompt).not.toContain('Never claim a render was verified.');
    expect(prompt).toContain(
      'Verify a render only when its current-candidate images are attached and you critique the scenario.',
    );
    expect(prompt).toContain('Write one critique per rendered scenario');
  });

  it('forces only the criterion whose render check has no image', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, [png])]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard'), renderCheck(RENDER_B, 'settings')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.missingCheckIds).toEqual([RENDER_B]);
    expect(renders.images).toHaveLength(1);
    expect(renders.section).toContain('settings');
    expect(renders.section).toContain('no image produced');
    expect(renders.section).toContain(NO_VISION_REVIEW);

    const verification: Map<string, 'pass' | 'fail' | 'unverified'> = new Map([
      [verificationKey('criterion', 'C1'), 'pass'],
      [verificationKey('criterion', 'C2'), 'pass'],
    ]);
    const forced = forceUnverifiedRenderCriteria({
      verdict: passVerdict(),
      renderCheckIds: renders.missingCheckIds,
      criterionCheckIds: (criterionId) => (criterionId === 'C2' ? [RENDER_B] : [RENDER_A]),
      verification,
    });

    expect(forced.forcedCriterionIds).toEqual(['C2']);
    expect(forced.verdict.criteria[0]?.status).toBe('pass');
    expect(forced.verdict.criteria[1]?.status).toBe('unverified');
    const outcome = deriveReviewOutcome(
      forced.verdict,
      { kind: 'final', taskIds: ['T001'], criterionIds: ['C1', 'C2'] },
      verification,
    );
    expect(outcome.kind).not.toBe('pass');
    expect(outcome.unverifiedCriteria).toEqual(['C2']);
  });

  it('states the no-vision sentence when registered render checks produced no image', () => {
    const projectDir = createTempDir('review-renders');

    const renders = reviewRenders({
      ledger: ledgerWithChecks([]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toEqual([]);
    expect(renders.section).toBeDefined();
    expect(renders.section).toContain('dashboard');
    expect(renders.section).toContain('no image produced');
    expect(renders.section).toContain(NO_VISION_REVIEW);
  });

  it('hands a seat without images a manifest and leaves its render criterion unverified', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);
    const takesImages = seatSupportsImages({
      runner: { kind: 'cli', tool: 'cursor' },
      detected: { supportsImages: false },
    });
    expect(takesImages).toBe(false);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, [png])]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: takesImages,
    });

    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toEqual([]);
    expect(renders.section).toContain(png);
    expect(renders.section).toContain(NO_VISION_REVIEW);

    const prompt = buildFinalReviewPrompt({
      spec: 'spec',
      taskBriefs: 'briefs',
      renders: renders.section,
    });
    expect(prompt).toContain('Rendered scenarios (not attached):');
    expect(prompt).toContain(NO_VISION_REVIEW);
    expect(prompt).toContain(
      'Verify a render only when its current-candidate images are attached and you critique the scenario.',
    );
    expect(prompt).not.toContain('Never claim a render was verified.');

    const verification: Map<string, 'pass' | 'fail' | 'unverified'> = new Map([
      [verificationKey('criterion', 'C1'), 'pass'],
    ]);
    const forced = forceUnverifiedRenderCriteria({
      verdict: passVerdict(),
      renderCheckIds: renders.missingCheckIds,
      criterionCheckIds: (criterionId) => (criterionId === 'C1' ? [RENDER_A] : []),
      verification,
    });

    expect(forced.forcedCriterionIds).toEqual(['C1']);
  });

  it('attaches the first PNGs in path order up to the cap when a render command writes no frame.png', () => {
    const projectDir = createTempDir('review-renders');
    const paths = Array.from({ length: 13 }, (_value, index) => {
      const png = join(projectDir, `dashboard-${String(index).padStart(2, '0')}.png`);
      writePng(png);
      return png;
    });

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, paths)]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.artifacts).toHaveLength(13);
    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.missingCheckIds).toEqual([]);
    expect(renders.images.map((image) => image.path)).toEqual(
      paths.slice(0, MAX_RENDER_IMAGES_PER_CHECK).map((path) => realpathSync(path)),
    );
    expectNamedAsNotAttached(renders.section, paths.slice(MAX_RENDER_IMAGES_PER_CHECK));
    expect(renders.section).not.toContain(NO_VISION_REVIEW);
  });

  it('ignores an older candidate PNG when the current candidate produced none', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([
        checkEntry(RENDER_A, [png], 'candidate-old'),
        checkEntry(RENDER_A, [], CANDIDATE),
      ]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.artifacts).toEqual([]);
    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toEqual([]);
    expect(renders.section).toContain('no image produced');
    expect(renders.section).toContain(NO_VISION_REVIEW);

    const verification: Map<string, 'pass' | 'fail' | 'unverified'> = new Map([
      [verificationKey('criterion', 'C1'), 'pass'],
    ]);
    const forced = forceUnverifiedRenderCriteria({
      verdict: passVerdict(),
      renderCheckIds: renders.missingCheckIds,
      criterionCheckIds: (criterionId) => (criterionId === 'C1' ? [RENDER_A] : []),
      verification,
    });

    expect(forced.forcedCriterionIds).toEqual(['C1']);
    expect(forced.verdict.criteria[0]?.status).toBe('unverified');
  });

  it('judges a render check on its latest execution even when an earlier task holds an older PNG', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);
    // The pre-review records on the last task and other verification on the first,
    // so ledger order says nothing about which execution came last.
    const base = createEvidenceLedger({
      sessionId: 'session-1',
      feature: 'feature',
      tasks: [makeTask({ id: 'T001', status: 'done' }), makeTask({ id: 'T002', status: 'done' })],
    });
    const newer = { ...checkEntry(RENDER_A, []), ts: '2026-10-06T02:00:00.000Z' };
    const older = { ...checkEntry(RENDER_A, [png]), ts: '2026-10-06T01:00:00.000Z' };
    const ledger = withUpdatedTask(
      withUpdatedTask(base, 'T001', (task) => ({ ...task, checks: [newer] })),
      'T002',
      (task) => ({ ...task, checks: [older] }),
    );

    const renders = reviewRenders({
      ledger,
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toEqual([]);
  });

  it('attaches the render a review verify ran, over an earlier run of the same check', () => {
    const projectDir = createTempDir('review-renders');
    const before = join(projectDir, 'pre-review.png');
    const verified = join(projectDir, 'verify.png');
    writePng(before);
    writePng(verified);
    const ledger: EvidenceLedger = {
      ...ledgerWithChecks([{ ...checkEntry(RENDER_A, [before]), ts: '2026-01-01T00:00:00.000Z' }]),
      verifyChecks: [{ ...checkEntry(RENDER_A, [verified]), ts: '2026-01-01T00:01:00.000Z' }],
    };

    const renders = reviewRenders({
      ledger,
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toHaveLength(1);
    expect(renders.images[0]?.path.endsWith('verify.png')).toBe(true);
    expect(renders.section).toContain(verified);
    expect(renders.section).not.toContain(before);
  });

  it('attaches a render that only a review verify ran on the current candidate', () => {
    const projectDir = createTempDir('review-renders');
    const verified = join(projectDir, 'verify.png');
    writePng(verified);

    const renders = reviewRenders({
      ledger: { ...ledgerWithChecks([]), verifyChecks: [checkEntry(RENDER_A, [verified])] },
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.missingCheckIds).toEqual([]);
    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.images).toHaveLength(1);
    expect(renders.section).toContain(verified);
  });

  it('ignores a render a review verify ran on an older candidate', () => {
    const projectDir = createTempDir('review-renders');
    const older = join(projectDir, 'older-verify.png');
    writePng(older);

    const renders = reviewRenders({
      ledger: {
        ...ledgerWithChecks([]),
        verifyChecks: [checkEntry(RENDER_A, [older], 'candidate-old')],
      },
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.images).toEqual([]);
    expect(renders.section).not.toContain(older);
  });

  it('treats a render check with no entry for the current candidate as missing', () => {
    const projectDir = createTempDir('review-renders');
    const png = join(projectDir, 'dashboard.png');
    writePng(png);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, [png], 'candidate-old')]),
      registry: registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([]);
    expect(renders.missingCheckIds).toEqual([RENDER_A]);
    expect(renders.section).toContain(NO_VISION_REVIEW);
  });
  it('attaches every size frame of each of six tui-shots render checks that recorded 80 PNGs', () => {
    const projectDir = createTempDir('review-renders');
    const written = S9_RENDER_CHECKS.map((render) => ({
      render,
      dir: join(projectDir, 'renders', render.checkId),
      paths: writeTuiShotsRender(join(projectDir, 'renders', render.checkId), render),
    }));

    const renders = reviewRenders({
      ledger: ledgerWithChecks(
        written.map(({ render, paths }) => checkEntry(render.checkId, paths)),
      ),
      registry: registryOf(
        ...S9_RENDER_CHECKS.map((render) => renderCheck(render.checkId, render.scenario)),
      ),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.artifacts).toHaveLength(80);
    expect(renders.missingCheckIds).toEqual([]);
    expect(renders.attachedCheckIds).toEqual(S9_RENDER_CHECKS.map((render) => render.checkId));
    expect(renders.section).not.toContain(NO_VISION_REVIEW);
    for (const { dir, paths } of written) {
      const root = `${realpathSync(dir)}/`;
      const attached = renders.images
        .map((image) => image.path)
        .filter((path) => path.startsWith(root));
      for (const frame of paths.filter(isTuiShotsFrame)) {
        expect(attached).toContain(realpathSync(frame));
      }
      expect(attached.length).toBeLessThanOrEqual(MAX_RENDER_IMAGES_PER_CHECK);
      const attachedSet = new Set(attached);
      expectNamedAsAttached(
        renders.section,
        paths.filter((path) => attachedSet.has(realpathSync(path))),
      );
      expectNamedAsNotAttached(
        renders.section,
        paths.filter((path) => !attachedSet.has(realpathSync(path))),
      );
    }
  });

  it('takes the frames first, then crops in path order, whatever order the checks log lists them', () => {
    const projectDir = createTempDir('review-renders');
    const render = S9_RENDER_CHECKS[1];
    if (render === undefined) throw new Error('fixture has no second render check');
    const paths = writeTuiShotsRender(projectDir, render);
    const expected = [
      ...paths.filter(isTuiShotsFrame),
      ...paths.filter((path) => !isTuiShotsFrame(path)),
    ]
      .slice(0, MAX_RENDER_IMAGES_PER_CHECK)
      .map((path) => realpathSync(path));

    const attachedFor = (order: readonly string[]): string[] =>
      reviewRenders({
        ledger: ledgerWithChecks([checkEntry(render.checkId, order)]),
        registry: registryOf(renderCheck(render.checkId, render.scenario)),
        projectDir,
        currentCandidateId: CANDIDATE,
        seatSupportsImages: true,
      }).images.map((image) => image.path);

    expect(attachedFor(paths)).toEqual(expected);
    expect(attachedFor([...paths].reverse())).toEqual(expected);
  });

  it('attaches only frames, up to the cap, when a scenario has more sizes than the cap', () => {
    const projectDir = createTempDir('review-renders');
    const render = {
      checkId: RENDER_A,
      scenario: 'workflow-dashboard',
      checkpoint: 'dashboard',
      sizes: ['100x30', '120x40', '140x40', '160x45', '200x50', '60x18', '80x24'],
      elements: ['header', 'transcript'],
    };
    const paths = writeTuiShotsRender(projectDir, render);
    const frames = paths.filter(isTuiShotsFrame);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(RENDER_A, paths)]),
      registry: registryOf(renderCheck(RENDER_A, render.scenario)),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([RENDER_A]);
    expect(renders.images.map((image) => image.path)).toEqual(
      frames.slice(0, MAX_RENDER_IMAGES_PER_CHECK).map((path) => realpathSync(path)),
    );
    expect(frames.length).toBeGreaterThan(MAX_RENDER_IMAGES_PER_CHECK);
  });

  it('skips a recorded PNG that no longer resolves and fills the cap from the next one', () => {
    const projectDir = createTempDir('review-renders');
    const render = S9_RENDER_CHECKS[1];
    if (render === undefined) throw new Error('fixture has no second render check');
    const paths = writeTuiShotsRender(projectDir, render);
    const frames = paths.filter(isTuiShotsFrame);
    const gone = frames[0];
    if (gone === undefined) throw new Error('fixture has no frame');
    const expected = [...frames.slice(1), ...paths.filter((path) => !isTuiShotsFrame(path))]
      .slice(0, MAX_RENDER_IMAGES_PER_CHECK)
      .map((path) => realpathSync(path));
    rmSync(gone);

    const renders = reviewRenders({
      ledger: ledgerWithChecks([checkEntry(render.checkId, paths)]),
      registry: registryOf(renderCheck(render.checkId, render.scenario)),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
    });

    expect(renders.attachedCheckIds).toEqual([render.checkId]);
    expect(renders.missingCheckIds).toEqual([]);
    expect(renders.images.map((image) => image.path)).toEqual(expected);
    expectNamedAsNotAttached(renders.section, [gone]);
  });
});

describe('path render evidence', () => {
  it.each(['repeated basenames', 'missing file', 'over cap'] as const)(
    'binds two render checks to delivered image IDs with a %s',
    (scenario) => {
      const projectDir = realpathSync(createTempDir('render-path-references'));
      const paths = ['first/frame.png', 'second/frame.png'].map((name) => join(projectDir, name));
      const firstCheck = [
        ...paths.slice(0, 1),
        ...(scenario === 'over cap'
          ? ['a', 'b', 'c', 'd'].map((name) => join(projectDir, 'first', `${name}.png`))
          : []),
      ];
      const missing = join(projectDir, 'first', 'missing.png');
      for (const path of [...firstCheck, ...paths.slice(1)]) {
        mkdirSync(dirname(path), { recursive: true });
        writePng(path);
      }
      const renders = reviewRenders({
        ledger: ledgerWithChecks([
          checkEntry(RENDER_A, scenario === 'missing file' ? [...firstCheck, missing] : firstCheck),
          checkEntry(RENDER_B, paths.slice(1)),
        ]),
        registry: registryOf(renderCheck(RENDER_A, 'dashboard'), renderCheck(RENDER_B, 'settings')),
        projectDir,
        currentCandidateId: CANDIDATE,
        seatSupportsImages: true,
        pathTool: 'command-code',
      });
      const rows = renders.section?.match(/^- (dashboard|settings) → \[image:[^\]]+\]$/gm);
      expect(rows).toEqual(
        renders.images.map(
          ({ id, path }) => `- ${path === paths[1] ? 'settings' : 'dashboard'} → [image:${id}]`,
        ),
      );
      for (const { path } of renders.images) expect(renders.section).not.toContain(path);
      if (scenario === 'missing file') expectNamedAsNotAttached(renders.section, [missing]);
      if (scenario === 'over cap')
        expectNamedAsNotAttached(renders.section, [join(projectDir, 'first/d.png')]);
    },
  );

  it.each([
    {
      case: 'exact file',
      artifacts: ['current/frame.png'],
      reads: ['current/frame.png'],
      missing: [],
    },
    {
      case: 'wrong directory',
      artifacts: ['current/frame.png'],
      reads: ['old/frame.png'],
      missing: [RENDER_A],
    },
    {
      case: 'one of two files',
      artifacts: ['current/frame.png', 'current/details.png'],
      reads: ['current/frame.png'],
      missing: [RENDER_A],
    },
    {
      case: 'missing file',
      artifacts: ['missing/frame.png'],
      reads: ['missing/frame.png'],
      missing: [RENDER_A],
    },
    {
      case: 'stale candidate',
      artifacts: ['old/frame.png'],
      reads: ['old/frame.png'],
      missing: [RENDER_A],
    },
    {
      case: 'over the cap',
      artifacts: [
        'current/frame.png',
        'current/a.png',
        'current/b.png',
        'current/c.png',
        'current/d.png',
      ],
      reads: ['current/frame.png', 'current/a.png', 'current/b.png', 'current/c.png'],
      missing: [],
    },
    {
      case: 'denied matching read',
      artifacts: ['current/frame.png'],
      reads: ['current/frame.png'],
      missing: [RENDER_A],
    },
    { case: 'prose only', artifacts: ['current/frame.png'], reads: [], missing: [RENDER_A] },
    { case: 'no render checks', artifacts: [], reads: [], missing: [] },
  ])('requires the selected render file for each path criterion ($case)', (row) => {
    const projectDir = realpathSync(createTempDir('path-render-evidence'));
    for (const file of row.artifacts) {
      if (file.startsWith('missing/')) continue;
      const path = join(projectDir, file);
      mkdirSync(dirname(path), { recursive: true });
      writePng(path);
    }
    const renders = reviewRenders({
      ledger: ledgerWithChecks([
        {
          ...checkEntry(
            RENDER_A,
            row.artifacts.map((file) => join(projectDir, file)),
          ),
          ...(row.case === 'stale candidate' && { workspaceSnapshotId: 'old-candidate' }),
        },
      ]),
      registry:
        row.case === 'no render checks'
          ? registryOf()
          : registryOf(renderCheck(RENDER_A, 'dashboard')),
      projectDir,
      currentCandidateId: CANDIDATE,
      seatSupportsImages: true,
      pathTool: 'cursor',
    });
    if (renders.images.length > 0) {
      expect(renders.section).toContain('Open each selected render file');
      expect(renders.section).not.toContain(NO_VISION_REVIEW);
    }
    const reads = renders.trackReads(projectDir);
    reads.record({
      id: 'search',
      name: 'grep',
      input: { pattern: 'q7.png', path: join(projectDir, 'current/frame.png') },
    });
    for (const file of row.reads) {
      reads.record({
        id: file,
        name: 'read',
        input: { path: join(projectDir, file) },
        ...(row.case !== 'denied matching read' && { output: { success: {} } }),
      });
    }
    expect(reads.unseenCheckIds()).toEqual(row.missing);
  });
});
