import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { imageRef } from '../../../core/attachments/references.js';
import { resolveRenderAttachment } from '../../../core/attachments/resolve.js';
import { verificationKey } from '../../../core/review/verdict.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import { hasErrnoCode } from '../../../utils/errno.js';
import { isRecord } from '../../../utils/type-guards.js';
import type { RunnerCallToolUse } from '../../calls/redact-event.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { EvidenceCheckEntry, EvidenceLedger } from '../../../core/schemas/evidence.js';
import type { ReviewVerdict } from '../../../core/schemas/review/verdict.js';
import type { Check } from '../../../core/schemas/task.js';

/** The most images one render check sends the reviewer; the prompt names the rest. */
export const MAX_RENDER_IMAGES_PER_CHECK = 4;

export const NO_VISION_REVIEW =
  'No vision review happened: the reviewer could not receive these images.';

const RENDER_CRITIQUE_INSTRUCTION =
  "Write one critique per rendered scenario into the matching criterion's evidence, or raise a finding naming it.";

type RenderArtifact = Readonly<{
  checkId: string;
  scenario: string;
  path: string;
}>;

type MissingRender = Readonly<{
  checkId: string;
  scenario: string;
  paths: readonly string[];
}>;

export type RenderReadTracker = Readonly<{
  record: (use: RunnerCallToolUse) => void;
  unseenCheckIds: () => readonly string[];
}>;

type ReviewRenders = Readonly<{
  artifacts: readonly RenderArtifact[];
  /** The attachments to send, at most `MAX_RENDER_IMAGES_PER_CHECK` per check. */
  images: readonly Attachment[];
  /** The render checks with at least one image being sent. */
  attachedCheckIds: readonly string[];
  /** The render checks with no selected image. */
  missingCheckIds: readonly string[];
  trackReads: (cwd: string) => RenderReadTracker;
  /** The prompt section, absent when the registry holds no render check. */
  section: string | undefined;
}>;

/**
 * The render PNGs the checks log recorded for the current candidate: the latest
 * entry per check id whose workspace snapshot matches, so an artifact from an
 * earlier candidate can never stand in for a render this run did not produce.
 */
function collectRenderArtifacts(input: {
  ledger: EvidenceLedger | null;
  registry: ReadonlyMap<string, Check>;
  currentCandidateId: string | undefined;
}): readonly RenderArtifact[] {
  const latest = new Map<string, EvidenceCheckEntry>();
  const entries = [
    ...(input.ledger?.tasks ?? []).flatMap((task) => task.checks ?? []),
    ...(input.ledger?.verifyChecks ?? []),
  ];
  for (const entry of entries) {
    const check = input.registry.get(entry.id);
    if (check === undefined || check.kind !== 'render') continue;
    if (entry.workspaceSnapshotId !== input.currentCandidateId) continue;
    const previous = latest.get(entry.id);
    if (previous === undefined || entry.ts >= previous.ts) latest.set(entry.id, entry);
  }
  const artifacts: RenderArtifact[] = [];
  const seen = new Set<string>();
  for (const [checkId, entry] of latest) {
    const check = input.registry.get(checkId);
    if (check === undefined) continue;
    for (const artifact of entry.artifacts ?? []) {
      if (!artifact.path.toLowerCase().endsWith('.png')) continue;
      const key = `${checkId}\u0000${artifact.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      artifacts.push({ checkId, scenario: check.value, path: artifact.path });
    }
  }
  return artifacts;
}

function renderLines(artifacts: readonly RenderArtifact[]): string {
  return artifacts.map((artifact) => `- ${artifact.scenario} → ${artifact.path}`).join('\n');
}

function missingLines(missing: readonly MissingRender[]): string {
  const lines: string[] = [];
  for (const entry of missing) {
    const paths = entry.paths.length > 0 ? entry.paths.join(', ') : 'no image produced';
    lines.push(`- ${entry.scenario} → ${paths}`);
  }
  return lines.join('\n');
}

/**
 * The order a check's PNGs are attached in, whatever order the checks log lists
 * them: every `frame.png` first, then the other PNGs, each group by path.
 */
function selectionOrder(artifacts: readonly RenderArtifact[]): RenderArtifact[] {
  const byPath = [...artifacts].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return [
    ...byPath.filter((artifact) => basename(artifact.path) === 'frame.png'),
    ...byPath.filter((artifact) => basename(artifact.path) !== 'frame.png'),
  ];
}

function renderSection(input: {
  attached: readonly RenderArtifact[];
  notAttached: readonly RenderArtifact[];
  missing: readonly MissingRender[];
  openPaths: boolean;
}): string {
  const lines: string[] = [];
  if (input.attached.length > 0) {
    lines.push(
      input.openPaths
        ? 'Open each selected render file with your file read tool before you verify its scenario. Look up its image reference in the attachment list.'
        : 'The rendered scenarios are attached as images.',
      '',
      renderLines(input.attached),
    );
  }
  if (input.notAttached.length > 0) {
    lines.push(
      '',
      `Rendered but not attached (over the cap of ${MAX_RENDER_IMAGES_PER_CHECK} per check, or unreadable):`,
      '',
      renderLines(input.notAttached),
    );
  }
  if (input.missing.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('Rendered scenarios (not attached):', '', missingLines(input.missing));
  }
  if (input.attached.length > 0) lines.push('', RENDER_CRITIQUE_INSTRUCTION);
  if (input.missing.length > 0) lines.push('', NO_VISION_REVIEW);
  return lines.join('\n');
}

function readPath(tool: CliToolId, use: RunnerCallToolUse): string | undefined {
  let path: unknown;
  if (
    tool === 'cursor' &&
    use.name === 'read' &&
    isRecord(use.output) &&
    isRecord(use.output.success) &&
    use.output.success.isEmpty !== true &&
    use.output.success.exceededLimit !== true
  ) {
    path = use.input.path;
  } else if (use.name === 'read_file') {
    if (tool === 'antigravity') path = use.input.Path;
    if (tool === 'command-code' && isRecord(use.output) && use.output.imageDelivered === true) {
      path = use.input.file_path;
    }
  }
  return typeof path === 'string' ? path : undefined;
}

function trackRenderReads(
  cwd: string,
  tool: CliToolId | undefined,
  selected: ReadonlyMap<string, readonly string[]>,
  missing: readonly string[],
): RenderReadTracker {
  const unread = new Set(tool === undefined ? [] : [...selected.values()].flat());
  return {
    record: (use) => {
      if (tool === undefined || unread.size === 0) return;
      const path = readPath(tool, use);
      if (path === undefined) return;
      try {
        unread.delete(realpathSync(resolve(cwd, path)));
      } catch (cause) {
        if (!hasErrnoCode(cause, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM')) {
          throw cause;
        }
      }
    },
    unseenCheckIds: () => [
      ...missing,
      ...[...selected].flatMap(([id, paths]) =>
        paths.some((path) => unread.has(path)) ? [id] : [],
      ),
    ],
  };
}

/**
 * The renders the review input carries. Each render check is judged on its own
 * latest execution on the current candidate: when the seat can take images, up
 * to `MAX_RENDER_IMAGES_PER_CHECK` of its PNGs that resolve are attached in
 * `selectionOrder`, and the prompt names the PNGs left out. A check with no
 * attached image goes in a manifest beside the plain no-vision statement. An
 * artifact from an earlier candidate is never delivered.
 */
export function reviewRenders(input: {
  ledger: EvidenceLedger | null;
  registry: ReadonlyMap<string, Check>;
  projectDir: string;
  seatSupportsImages: boolean;
  pathTool?: CliToolId | undefined;
  currentCandidateId: string | undefined;
}): ReviewRenders {
  const artifacts = collectRenderArtifacts({
    ledger: input.ledger,
    registry: input.registry,
    currentCandidateId: input.currentCandidateId,
  });
  const renderChecks = [...input.registry.values()].filter((check) => check.kind === 'render');
  if (renderChecks.length === 0) {
    return {
      artifacts,
      images: [],
      attachedCheckIds: [],
      missingCheckIds: [],
      trackReads: (cwd) => trackRenderReads(cwd, undefined, new Map(), []),
      section: undefined,
    };
  }
  const artifactsByCheck = new Map<string, RenderArtifact[]>();
  for (const artifact of artifacts) {
    const list = artifactsByCheck.get(artifact.checkId);
    if (list === undefined) artifactsByCheck.set(artifact.checkId, [artifact]);
    else list.push(artifact);
  }
  const images: Attachment[] = [];
  const selected = new Map<string, readonly string[]>();
  const attached: RenderArtifact[] = [];
  const notAttached: RenderArtifact[] = [];
  const missing: MissingRender[] = [];
  for (const check of renderChecks) {
    const checkArtifacts = artifactsByCheck.get(check.id) ?? [];
    const ordered = selectionOrder(checkArtifacts);
    const checkAttached = new Map<RenderArtifact, Attachment>();
    if (input.seatSupportsImages) {
      for (const artifact of ordered) {
        if (checkAttached.size === MAX_RENDER_IMAGES_PER_CHECK) break;
        const resolved = resolveRenderAttachment({
          path: artifact.path,
          projectDir: input.projectDir,
        });
        if (!resolved.ok) continue;
        images.push(resolved.attachment);
        checkAttached.set(artifact, resolved.attachment);
      }
    }
    if (checkAttached.size === 0) {
      missing.push({
        checkId: check.id,
        scenario: check.value,
        paths: checkArtifacts.map((artifact) => artifact.path),
      });
      continue;
    }
    selected.set(
      check.id,
      [...checkAttached.values()].map((image) => image.path),
    );
    for (const [artifact, image] of checkAttached) {
      attached.push(
        input.pathTool === undefined ? artifact : { ...artifact, path: imageRef(image) },
      );
    }
    notAttached.push(...ordered.filter((artifact) => !checkAttached.has(artifact)));
  }
  const missingCheckIds = missing.map((entry) => entry.checkId);
  const pathTool = input.pathTool;
  return {
    artifacts,
    images,
    attachedCheckIds: [...selected.keys()],
    missingCheckIds,
    trackReads: (cwd) => trackRenderReads(cwd, pathTool, selected, missingCheckIds),
    section: renderSection({ attached, notAttached, missing, openPaths: pathTool !== undefined }),
  };
}

/**
 * Forces every criterion whose checks include a render check to `unverified`, so
 * a criterion whose render check sent the reviewer no image can never pass on
 * that claim. The verification map records the forced status so the verdict's
 * own derivation cannot lift it back to a pass.
 */
export function forceUnverifiedRenderCriteria(input: {
  verdict: ReviewVerdict;
  renderCheckIds: readonly string[];
  criterionCheckIds: (criterionId: string) => readonly string[];
  verification: Map<string, 'pass' | 'fail' | 'unverified'>;
}): { verdict: ReviewVerdict; forcedCriterionIds: readonly string[] } {
  const render = new Set(input.renderCheckIds);
  const forcedCriterionIds: string[] = [];
  const criteria = input.verdict.criteria.map((criterion) => {
    if (!input.criterionCheckIds(criterion.id).some((checkId) => render.has(checkId))) {
      return criterion;
    }
    forcedCriterionIds.push(criterion.id);
    input.verification.set(verificationKey('criterion', criterion.id), 'unverified');
    return { ...criterion, status: 'unverified' as const };
  });
  return { verdict: { ...input.verdict, criteria }, forcedCriterionIds };
}
