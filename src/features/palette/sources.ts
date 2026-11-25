import type { Config } from '../../core/schemas/config.js';
import type { Phase } from '../../core/schemas/enums.js';
import type { Session } from '../../core/schemas/session.js';
import { sessionStatusWord } from '../../core/sessions/display.js';
import type { SkillMeta } from '../../core/skills/types.js';
import type { Screen } from '../../core/navigation/types.js';
import {
  findRuntimeCommand,
  runtimeCommandDescription,
  splitRuntimeCommandLine,
} from '../../core/runtime/commands/lookup.js';
import type { CommandGuardContext, RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { plannerSupportsImages } from '../../engine/providers/capabilities.js';
import { modelCacheStore } from '../../stores/discovery/model-cache/state.js';
import {
  isApplyUnfinishedAtRest,
  isOpenRunAtRest,
  routerStore,
} from '../../stores/navigation/router.js';
import { sessionSelectStore } from '../../stores/navigation/session-select.js';
import { skillsStore } from '../../stores/project/skills.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import type { WorkflowTask } from '../../core/run-view/briefs.js';
import { activeApply } from '../../engine/orchestrator/session-lifecycle/shutdown.js';
import { oneLineDisplayText } from '../../utils/display-text/sanitize.js';
import type {
  PaletteAction,
  PaletteCommandItem,
  PaletteInputs,
  PaletteSkillItem,
} from './results.js';

type PaletteSources = Omit<PaletteInputs, 'query' | 'mruIds'>;

interface BuildPaletteSourcesOptions {
  commands: RuntimeCommandDef[];
  screen: Screen;
  config: Config;
  phase: Phase;
  tasks: readonly WorkflowTask[];
  sessions: Session[];
  projectDir: string;
  onRuntimeCommand: (raw: string) => unknown;
  onSessionSelect: (session: Session, projectDir: string) => Promise<void>;
}

export function buildPaletteSources({
  commands,
  screen,
  config,
  phase,
  tasks,
  sessions,
  projectDir,
  onRuntimeCommand,
  onSessionSelect,
}: BuildPaletteSourcesOptions): PaletteSources {
  const skills = skillsStore.get();
  return {
    commandItems: buildCommandItems({
      commands,
      onRuntimeCommand,
      guardContext: {
        screen,
        phase,
        plannerSupportsImages: plannerSupportsImages(config, modelCacheStore),
        openRunAtRest: isOpenRunAtRest(routerStore.get()),
        applyUnfinished: isApplyUnfinishedAtRest(routerStore.get()),
        applying: activeApply() !== undefined,
      },
    }),
    skillItems: buildSkillItems(skills.available, skills.selected),
    taskItems: buildTaskItems(tasks, phase),
    sessionItems: buildSessionItems(sessions, projectDir, onSessionSelect),
    customItems: buildCustomItems(config, commands, onRuntimeCommand),
  };
}

/**
 * The argument grammar is its own cell, never fused into the description: fused, the row could only
 * cut the pair, and `/copy … [m…` reads as broken syntax. An option set too large to spell out
 * carries its own hint; the row's match target still spans both.
 */
function commandHint(command: RuntimeCommandDef): string | null {
  if (command.kind !== 'arg') return null;
  return command.args.kind === 'closed'
    ? (command.args.hint ?? `[${command.args.options.join('|')}]`)
    : command.args.hint;
}

function runAction(raw: string, onRuntimeCommand: (raw: string) => unknown): PaletteAction {
  return {
    kind: 'run',
    run: () => {
      void onRuntimeCommand(raw);
    },
  };
}

export function buildCommandItems({
  commands,
  onRuntimeCommand,
  guardContext,
}: {
  commands: RuntimeCommandDef[];
  onRuntimeCommand: (raw: string) => unknown;
  guardContext: CommandGuardContext;
}): PaletteCommandItem[] {
  const items: PaletteCommandItem[] = [];

  for (const command of commands) {
    if (command.hidden) continue;
    if (!command.validScreens.includes(guardContext.screen)) continue;
    if (command.guard?.(guardContext) !== undefined) continue;

    items.push({
      label: command.name,
      description: runtimeCommandDescription(command, guardContext.screen),
      hint: commandHint(command),
      shortcutId: command.shortcutId ?? null,
      category: command.category,
      action:
        command.kind === 'arg'
          ? { kind: 'prefill', text: `${command.name} ` }
          : runAction(command.name, onRuntimeCommand),
    });
  }

  return items;
}

function buildSkillItems(skills: SkillMeta[], selected: ReadonlySet<string>): PaletteSkillItem[] {
  return skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    label: `Skill · ${skill.name}`,
    description: skill.description,
    hint: selected.has(skill.id) ? 'attached' : null,
    category: null,
    action: {
      kind: 'run',
      run: () => {
        skillsStore.toggleSelected(skill.id);
      },
    },
  }));
}

function buildTaskItems(tasks: readonly WorkflowTask[], phase: Phase): PaletteSources['taskItems'] {
  if (phase !== 'implementing' && phase !== 'validating-task' && phase !== 'escalating') {
    return [];
  }

  return tasks.map((t) => ({
    id: t.id,
    title: t.title,
    action: () => {
      feedbackStore.setInfo(`Task ${t.id}: ${t.title}`);
    },
  }));
}

function buildSessionItems(
  sessions: Session[],
  projectDir: string,
  onSessionSelect: (session: Session, projectDir: string) => Promise<void>,
): PaletteSources['sessionItems'] {
  return sessions.slice(0, 10).map((s) => ({
    id: s.id,
    feature: oneLineDisplayText(s.feature),
    status: sessionStatusWord(s),
    action: async () => {
      await onSessionSelect(s, projectDir);
      const error = sessionSelectStore.get().error;
      if (error) feedbackStore.setTransientError(error);
    },
  }));
}

function buildCustomItems(
  config: Config,
  commands: RuntimeCommandDef[],
  onRuntimeCommand: (raw: string) => unknown,
): PaletteSources['customItems'] {
  const items: PaletteSources['customItems'] = [];
  for (const item of config.palette?.customActions ?? []) {
    const { name } = splitRuntimeCommandLine(item.command);
    if (findRuntimeCommand(commands, name) === null) continue;
    items.push({
      id: item.id,
      label: item.label,
      description: item.description ?? '',
      action: () => {
        void onRuntimeCommand(item.command);
      },
    });
  }
  return items;
}
