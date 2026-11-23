import { realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RunnerConfig } from '../../../core/config/accessors/runner-config.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import type { Phase } from '../../../core/schemas/enums.js';
import { matchSkillsById } from '../../../core/skills/match-by-id.js';
import type { SkillMeta, SkillSelection } from '../../../core/skills/types.js';
import type { ProjectContext, SeatSkillContext } from '../../../core/state/types.js';
import { readProjectFileBytesConfined } from '../../../lib/fs/read.js';
import { checkIgnoredPaths } from '../../../lib/git/files.js';
import { countNoun, pluralize } from '../../../utils/pluralize.js';
import type { EventBus } from '../../events/types.js';
import { discoverSkills, realpathOrNull } from '../../skills/discover.js';
import { buildSkillsSection, loadSkillContent, skillRoot } from '../../skills/content.js';
import { publishWarning } from '../publish/notice.js';

const ROOT_INSTRUCTIONS = 'AGENTS.md';
const WORKSPACE_ROOT_TOOLS = new Set<CliToolId>([
  'claude-code',
  'codex',
  'opencode',
  'cursor',
  'command-code',
  'antigravity',
]);

export function skillsForSeat(
  context: SeatSkillContext | undefined,
  runner: RunnerConfig,
  workspaceDir: string,
): string | undefined {
  return context?.skillDelivery?.(runner, workspaceDir) ?? context?.skillsContext;
}

function selectionIds(
  selection: SkillSelection | undefined,
  persisted: readonly string[] | undefined,
): readonly string[] {
  return Array.isArray(selection)
    ? selection.map((skill) => skill.id)
    : (selection?.ids ?? persisted ?? []);
}

async function resolveSkills(
  selected: SkillSelection | undefined,
  persisted: readonly string[] | undefined,
  projectDir: string,
): Promise<{ skills: SkillMeta[]; unresolved: string[] }> {
  if (Array.isArray(selected)) return { skills: selected, unresolved: [] };
  const ids = selectionIds(selected, persisted);
  if (ids.length === 0) return { skills: [], unresolved: [] };
  return matchSkillsById(await discoverSkills(projectDir), ids);
}

/**
 * Where each seat reaches a skill from. A global skill whose files live in the project — a run on
 * the repository that holds it — is read like a project skill, from the seat's own copy of the
 * project, and opens no zone. A project skill git ignores is in no isolation copy, so every seat
 * reads the checkout's files by their absolute path, as it reads a global skill; the read stays
 * confined to the project.
 */
async function seatReach(skills: SkillMeta[], projectDir: string): Promise<SkillMeta[]> {
  const root = await realpath(projectDir);
  const placed = skills.map(
    (skill): SkillMeta =>
      skill.scope === 'global' && skill.path.startsWith(root + sep)
        ? { ...skill, scope: 'project', projectDir }
        : skill,
  );
  // A skill whose files are gone places nowhere; the section reports it unread.
  const inProject = await Promise.all(
    placed.map(async (skill) => {
      const real = skill.scope === 'project' ? await realpathOrNull(skillRoot(skill)) : null;
      return real === null ? null : relative(root, real);
    }),
  );
  const ignored = new Set(
    await checkIgnoredPaths(
      projectDir,
      inProject.filter((path): path is string => path !== null),
    ),
  );
  return placed.map((skill, index) => {
    const path = inProject[index];
    return path != null && ignored.has(path) ? { ...skill, scope: 'global' } : skill;
  });
}

/** Loads the current selection or the saved IDs, and prepares delivery for each seat. */
export async function buildSkillsContext(opts: {
  projectDir: string;
  bus: EventBus;
  phase: Phase;
  selected: SkillSelection | undefined;
  persisted: readonly string[] | undefined;
}): Promise<SeatSkillContext & Pick<ProjectContext, 'skillRoots'> & { skillIds?: string[] }> {
  const resolved = await resolveSkills(opts.selected, opts.persisted, opts.projectDir);
  if (resolved.unresolved.length > 0) {
    publishWarning({
      bus: opts.bus,
      phase: opts.phase,
      message: `${opts.selected === undefined ? 'Saved' : 'Selected'} ${pluralize(resolved.unresolved.length, 'skill')} not found, left out: ${resolved.unresolved.join(', ')}`,
      safety: { category: 'skills', code: 'skills_unresolved' },
    });
  }
  if (resolved.skills.length === 0) return {};
  const skills = await seatReach(resolved.skills, opts.projectDir);
  const { sections, omitted, unread } = await loadSkillContent(
    skills,
    resolve(opts.projectDir, ROOT_INSTRUCTIONS),
  );
  if (unread.length > 0) {
    publishWarning({
      bus: opts.bus,
      phase: opts.phase,
      message: `${pluralize(unread.length, 'Skill')} could not be read, left out: ${unread.map((skill) => skill.name).join(', ')}`,
      safety: { category: 'skills', code: 'skills_unresolved' },
    });
  }
  if (omitted.length > 0) {
    publishWarning({
      bus: opts.bus,
      phase: opts.phase,
      message: `${countNoun(omitted.length, 'skill')} over the skills budget, named by path: ${omitted.join(', ')}`,
      safety: { category: 'skills', code: 'skills_truncated' },
    });
  }
  if (sections.length === 0) return {};
  const carried = sections.map(({ skill }) => skill);
  const skillRoots = carried.filter((skill) => skill.scope === 'global').map(skillRoot);
  const rootBytes = sections.find((section) => section.rootBytes !== undefined)?.rootBytes;
  const skillsContext = buildSkillsSection(sections, false);
  return {
    skillsContext,
    skillDelivery: (runner, workspaceDir) => {
      const useWorkspaceRoot =
        rootBytes !== undefined &&
        runner.kind === 'cli' &&
        WORKSPACE_ROOT_TOOLS.has(runner.tool) &&
        readProjectFileBytesConfined(workspaceDir, ROOT_INSTRUCTIONS)?.equals(rootBytes) === true;
      return useWorkspaceRoot ? buildSkillsSection(sections, true) : skillsContext;
    },
    ...(skillRoots.length > 0 && { skillRoots }),
    skillIds: carried.map((skill) => skill.id),
  };
}

export async function createRunSkills(opts: Parameters<typeof buildSkillsContext>[0]) {
  let selected = opts.selected;
  let current = await buildSkillsContext(opts);
  return {
    get current() {
      return current;
    },
    get hasOverride() {
      return selected !== undefined;
    },
    async update(
      next: SkillSelection | undefined,
      phase: Phase,
      trigger: 'park' | 'answer',
    ): Promise<boolean> {
      const selection = next ?? selected;
      if (
        trigger === 'answer' &&
        isDeepStrictEqual(
          new Set(selectionIds(selection, opts.persisted)),
          new Set(selectionIds(selected, opts.persisted)),
        )
      ) {
        selected = selection;
        return false;
      }
      const previous = current;
      current = await buildSkillsContext({ ...opts, selected: selection, phase });
      const changed = selected !== selection || previous.skillsContext !== current.skillsContext;
      selected = selection;
      return changed;
    },
  };
}
