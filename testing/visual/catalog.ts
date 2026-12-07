import { FIRST_RAIL_BRIEF } from '#testing/helpers/events/rail-stage-click.js';
import { ACTIVE_OVERLAYS, ALL_SCREENS, type Screen } from '../../src/core/navigation/types.js';
import { formatPickerStatusLabel } from '../../src/core/readiness/cli-remediation.js';
import { BOOT_MANIFEST_TITLE, TOOL_CHECK_CANCELLED_TITLE } from '../../src/core/discovery/copy.js';
import {
  ScenarioDefinitionSchema,
  type CheckpointKind,
  type OverlaySurface,
  type ScenarioDefinition,
  type Surface,
} from './contracts/catalog.js';
import { viewport, type Viewport } from './contracts/geometry.js';
import { haltDiagnostics } from '../fixtures/seat-failure/halt-diagnostics.js';
import { CATALOG_SCHEMA_VERSION } from './contracts/schema-versions.js';

const CHECKPOINT_TIMEOUT_MS = 10_000;

export const VISUAL_CATALOG_VERSION = CATALOG_SCHEMA_VERSION;
export const VISUAL_FIXTURE_VERSION = 2;
export const REQUIRED_VIEWPORTS: readonly Viewport[] = Object.freeze([
  viewport({ cols: 120, rows: 40 }),
  viewport({ cols: 80, rows: 24 }),
  viewport({ cols: 60, rows: 18 }),
]);

export const HOME_COLD_DETECTING_VIEWPORTS: readonly Viewport[] = Object.freeze([
  viewport({ cols: 80, rows: 40 }),
  viewport({ cols: 120, rows: 40 }),
]);

// The build-progress block collapses onto two rows at 120 columns and wider, and the sidebar only paints
// past that breakpoint. One wide capture is what proves the two share the row budget.
export const WIDE_VIEWPORTS: readonly Viewport[] = Object.freeze([
  ...REQUIRED_VIEWPORTS,
  viewport({ cols: 160, rows: 45 }),
]);

// The confirm gate in one, two, three and five rows: five hold the title, a fact and the options,
// and no legend. At 40 columns its label takes two rows.
const APPROVAL_SHORT_VIEWPORTS: readonly Viewport[] = Object.freeze([
  viewport({ cols: 80, rows: 13 }),
  viewport({ cols: 80, rows: 12 }),
  viewport({ cols: 80, rows: 11 }),
  viewport({ cols: 80, rows: 10 }),
  viewport({ cols: 80, rows: 9 }),
  viewport({ cols: 80, rows: 8 }),
  viewport({ cols: 60, rows: 10 }),
  viewport({ cols: 40, rows: 20 }),
]);

/**
 * The run screen is the run's home live and at rest, so the gallery has to cover both: the stages
 * a moving run passes through, and every way a run can sit still on that same screen.
 */
export const REQUIRED_WORKFLOW_CHECKPOINT_IDS = [
  'idle',
  'planning',
  'implementation',
  'review',
  'question',
  'failure',
  'at-rest-paused',
  'at-rest-halted',
  'at-rest-waiting',
  'closed-complete',
  'closed-needs-attention',
  'closed-ended',
  'replayed',
] as const;

export const REQUIRED_WORKFLOW_CHECKPOINT_KINDS = [
  'idle',
  'planning',
  'implementation',
  'review',
  'question',
  'success',
  'failure',
] as const satisfies readonly CheckpointKind[];

interface CheckpointInput {
  readonly id: string;
  readonly title: string;
  readonly kind: CheckpointKind;
  readonly marker: string;
}

interface ElementInput {
  readonly id: string;
  readonly title: string;
  readonly required?: boolean;
}

interface ScenarioInput {
  readonly id: string;
  readonly title: string;
  readonly surface: Surface;
  readonly checkpoint: CheckpointInput | readonly CheckpointInput[];
  readonly elements: readonly ElementInput[];
  readonly viewports?: readonly Viewport[] | undefined;
}

function defineScenario(input: ScenarioInput): ScenarioDefinition {
  const checkpoints = 'id' in input.checkpoint ? [input.checkpoint] : input.checkpoint;
  return ScenarioDefinitionSchema.parse({
    id: input.id,
    title: input.title,
    surface: input.surface,
    fixtureVersion: VISUAL_FIXTURE_VERSION,
    viewports: input.viewports ?? REQUIRED_VIEWPORTS,
    checkpoints: checkpoints.map((checkpoint) => ({
      ...checkpoint,
      timeoutMs: CHECKPOINT_TIMEOUT_MS,
    })),
    elements: input.elements.map((element) => ({
      id: element.id,
      title: element.title,
      required: element.required ?? true,
    })),
  });
}

function screenSurface(screen: Screen): Surface {
  return { kind: 'screen', screen };
}

function overlaySurface(overlay: OverlaySurface, underlyingScreen: Screen): Surface {
  return { kind: 'overlay', overlay, underlyingScreen };
}

interface ScreenScenarioInput {
  readonly id: string;
  readonly title: string;
  readonly viewports?: readonly Viewport[] | undefined;
}

const HOME_SCENARIOS: readonly ScreenScenarioInput[] = [
  // The compact logo is 37 cells wide: at 41 columns the body holds it, at 40 the one-row wordmark
  // takes its slot instead of a wrapped logo.
  {
    id: 'home-empty',
    title: 'Home · empty project',
    viewports: [
      ...REQUIRED_VIEWPORTS,
      viewport({ cols: 41, rows: 18 }),
      viewport({ cols: 40, rows: 18 }),
    ],
  },
  { id: 'home-no-config', title: 'Home · no config' },
  { id: 'home-opencode-routes', title: 'Home · same model on different OpenCode routes' },
  { id: 'home-kilo-routes', title: 'Home · same model on different Kilo Code routes' },
  { id: 'home-reviewer', title: 'Home · reviewer seat configured' },
  { id: 'home-floor-collapsed', title: 'Home · one-token reviewer' },
  { id: 'home-cold', title: 'Home · detection still cold' },
  {
    id: 'home-cold-detecting',
    title: 'Home · first tool check running',
    viewports: HOME_COLD_DETECTING_VIEWPORTS,
  },
  { id: 'home-recent-cursor', title: 'Home · eight recent sessions and three Cursor seats' },
  { id: 'home-cold-failed', title: 'Home · first tool check failed', viewports: WIDE_VIEWPORTS },
  {
    id: 'home-cold-crew',
    title: 'Home · first discovery with a wide crew',
    viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
  },
  // The seat line wraps whole seats onto the rows the session list leaves; it never drops one.
  {
    id: 'home-wide-crew',
    title: 'Home · a wide crew at rest',
    viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 40, rows: 18 })],
  },
];

const SCREEN_SCENARIOS: Record<Screen, readonly ScenarioDefinition[]> = {
  home: [
    ...HOME_SCENARIOS.map((home) =>
      defineScenario({
        id: home.id,
        title: home.title,
        surface: screenSurface('home'),
        viewports: home.viewports,
        checkpoint: {
          id: 'ready',
          title: 'Ready for a feature',
          kind: 'ready',
          marker: 'Describe your feature…',
        },
        elements: [
          { id: 'header', title: 'Home header' },
          { id: 'hero', title: 'Home hero' },
          { id: 'composer', title: 'Feature composer' },
        ],
      }),
    ),
    // Only the REVIEW seat word says `None` on home, at every width of the seat block.
    defineScenario({
      id: 'home-review-none',
      title: 'Home · REVIEW set to None',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Ready for a feature with no review seat',
        kind: 'ready',
        marker: 'None',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-resume-completion',
      title: 'Home · /resume completion',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Resume command row',
        kind: 'ready',
        marker: 'Open Sessions',
      },
      elements: [
        { id: 'composer', title: 'Feature composer' },
        { id: 'completion', title: 'Command completion' },
      ],
    }),
    // The draft replaces the shared home placeholder, so this scenario waits on the open menu's
    // own footer instead of reusing the `Describe your feature…` marker.
    defineScenario({
      id: 'home-skills-completion',
      title: 'Home · /skills completion menu',
      surface: screenSurface('home'),
      // At 60x14 the menu has room for three skills, each cut to one row.
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 60, rows: 14 })],
      checkpoint: {
        id: 'ready',
        title: 'Skills completion open',
        kind: 'ready',
        marker: 'tab fill',
      },
      elements: [
        { id: 'composer', title: 'Feature composer' },
        { id: 'completion', title: 'Skills completion menu' },
      ],
    }),
    defineScenario({
      id: 'home-palette-prefill-draft',
      title: 'Home · a palette command filled in over a typed draft',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'The /crew prefill stands in front of the draft',
        kind: 'ready',
        marker: 'tab fill',
      },
      elements: [
        { id: 'composer', title: 'Feature composer' },
        { id: 'completion', title: 'Command argument menu' },
      ],
    }),
    defineScenario({
      id: 'home-palette-prefill-cleared',
      title: 'Home · the draft back after the palette command is cleared',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'The typed draft is back in the composer',
        kind: 'ready',
        marker: 'as it is',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-palette-prefill-refused',
      title: 'Home · the draft back after the palette command is refused',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'The reason, with the typed draft back and the command list closed',
        kind: 'ready',
        marker: 'Unknown seat: zzz',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-command-no-match',
      title: 'Home · a slash command that matches nothing',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Command list with no matching command',
        kind: 'ready',
        marker: 'no matching commands',
      },
      elements: [
        { id: 'composer', title: 'Feature composer' },
        { id: 'completion', title: 'Command completion' },
      ],
    }),
    defineScenario({
      id: 'home-command-typo-refused',
      title: 'Home · a mistyped command comes back with its reason',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'The reason, with the typed line back and the command list closed',
        kind: 'ready',
        marker: 'Did you mean /settings?',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-draft-long',
      title: 'Home · a draft longer than one row',
      surface: screenSurface('home'),
      checkpoint: [
        {
          id: 'ready',
          title: 'Wrapped draft with a hard-wrapped path',
          kind: 'ready',
          marker: 'label printer.',
        },
        {
          id: 'home-draft-multiline',
          title: 'Two lines in the draft before starting',
          kind: 'ready',
          marker: 'Keep the label printer.',
        },
        {
          id: 'home-draft-cleared',
          title: 'Draft cleared with Ctrl+C',
          kind: 'ready',
          marker: 'Describe your feature…',
        },
        {
          id: 'home-quit-armed',
          title: 'Quit confirmation after the draft clears',
          kind: 'ready',
          marker: 'Press ctrl+c again to quit',
        },
      ],
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-draft-path',
      title: 'Home · a pasted absolute path in the draft',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Draft holding an absolute path',
        kind: 'ready',
        marker: 'plan from this brief',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-draft-paste-fold',
      title: 'Home · Pasted text folded into one draft item',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Draft holding the fold of the pasted lines',
        kind: 'ready',
        marker: '[Pasted #1 +4 lines]',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    // A check running behind a live composer: the status borrows the hint's row and the draft the
    // operator submitted is still theirs to edit.
    defineScenario({
      id: 'home-preparing',
      title: 'Home · checking tools beside a live draft',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Check running beside the composer',
        kind: 'ready',
        marker: 'Checking tools',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    // A check past ten seconds names the tool and the wait on the same reserved row.
    defineScenario({
      id: 'home-preparing-slow',
      title: 'Home · a tool check past ten seconds',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Slow sign-in named beside the composer',
        kind: 'ready',
        marker: 'OpenCode CLI sign-in 12s',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-preparing-slow-provider',
      title: 'Home · an API provider model list past ten seconds',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list named by its provider beside the composer',
        kind: 'ready',
        marker: 'Ollama model list 12s',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-preparing-slow-long',
      title: 'Home · a slow tool check with a long name on a narrow terminal',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list named beside the composer, with no key',
        kind: 'ready',
        marker: 'CLI model list 12s',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
      // The CLI started this check before Home mounted, so the row has no cancel key.
      viewports: [
        viewport({ cols: 60, rows: 18 }),
        viewport({ cols: 68, rows: 20 }),
        viewport({ cols: 80, rows: 24 }),
      ],
    }),
    defineScenario({
      id: 'home-starting-slow-long',
      title: 'Home · a submitted start waiting on a slow tool check on a narrow terminal',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list shortened, esc cancel kept',
        kind: 'ready',
        marker: 'esc cancel',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
      viewports: [
        viewport({ cols: 60, rows: 18 }),
        viewport({ cols: 68, rows: 20 }),
        viewport({ cols: 80, rows: 24 }),
        viewport({ cols: 120, rows: 40 }),
      ],
    }),
    // The panel appears only when preparation needs an answer.
    defineScenario({
      id: 'home-preparation-failed',
      title: 'Home · session folder permission denied',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'Session folder failure with retry and back',
        kind: 'failure',
        marker: 'Could not create the session folder',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    // The composer carrying images inside its text: no separate attachment row, no extra height.
    defineScenario({
      id: 'home-preparation-blocked',
      title: 'Home · preparation needs a local server',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'Offline server prevents start',
        kind: 'failure',
        marker: 'Ollama is not reachable',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    // The same blocked start with a PLAN effort that OpenCode does not apply: the warning and its
    // fix line come from `buildRunnerChecks`, not from this catalog.
    defineScenario({
      id: 'home-preparation-setting-not-applied',
      title: 'Home · preparation names a setting that is not applied',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'Blocked start lists the effort warning',
        kind: 'failure',
        marker: 'the effort setting is not applied',
      },
      elements: [{ id: 'preparation-panel', title: 'Preparation problem panel' }],
    }),
    defineScenario({
      id: 'home-preparation-watchdog-warning',
      title: 'Home · preparation shows the REVIEW time limits',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'Blocked start shows the total time limit before the idle limit',
        kind: 'failure',
        marker: 'total time limit (30 ms) before its idle limit (5m 0s).',
      },
      elements: [{ id: 'preparation-panel', title: 'Preparation problem panel' }],
    }),
    defineScenario({
      id: 'home-preparation-isolation-blocked',
      title: 'Home · preparation blocked by workspace links',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'Isolation choices are visible',
        kind: 'failure',
        marker: 'alt+w',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    // The readiness blocker of a repository with no commits: its summary and fix line come from
    // `buildRepoChecks`, not from this catalog.
    defineScenario({
      id: 'home-preparation-no-commits',
      title: 'Home · preparation blocked by a repository with no commits',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'failure',
        title: 'The fix asks for a first commit',
        kind: 'failure',
        marker: 'Git repository has no commits yet.',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    // The trust panel a declared `shell` or `agent` runner opens on its first start.
    defineScenario({
      id: 'home-preparation-runner-trust',
      title: 'Home · trust a configured runner',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'review',
        title: 'Runner trust panel',
        kind: 'review',
        marker: 'Deny',
      },
      elements: [{ id: 'preparation-panel', title: 'Runner trust panel' }],
      // The question takes its own box across the page: at 42x30 the card needs more rows, at
      // 39x40 the card's legend does not fit.
      viewports: [
        ...WIDE_VIEWPORTS,
        viewport({ cols: 42, rows: 30 }),
        viewport({ cols: 39, rows: 40 }),
        viewport({ cols: 40, rows: 20 }),
      ],
    }),
    // The same panel when the trusted executable changed, as after an upgrade: it asks again.
    defineScenario({
      id: 'home-preparation-runner-trust-changed',
      title: 'Home · trust a changed runner executable',
      surface: screenSurface('home'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'review',
        title: 'Runner trust panel',
        kind: 'review',
        marker: 'Deny',
      },
      elements: [{ id: 'preparation-panel', title: 'Runner trust panel' }],
    }),
    defineScenario({
      id: 'home-draft-image',
      title: 'Home · a draft with images at the caret',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Draft holding two images',
        kind: 'ready',
        marker: '[image #2]',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    defineScenario({
      id: 'home-reference-completion',
      title: 'Home · @ reference completion menu',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Reference completion open',
        kind: 'ready',
        marker: 'tab/⏎ fill',
      },
      elements: [
        { id: 'composer', title: 'Feature composer' },
        { id: 'completion', title: 'Reference completion menu' },
      ],
    }),
    defineScenario({
      id: 'home-draft-outside-image',
      title: 'Home · draft with an outside image',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Outside image between draft text',
        kind: 'ready',
        marker: '[image #1]',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    ...(['not-found', 'not-a-file', 'too-large', 'unreadable', 'not-text'] as const).map((reason) =>
      defineScenario({
        id: `home-attachment-${reason}`,
        title: `Home · outside attachment refused: ${reason}`,
        surface: screenSurface('home'),
        checkpoint: {
          id: 'failure',
          title: `Draft retained after ${reason}`,
          kind: 'failure',
          marker: 'Cannot send:',
        },
        elements: [{ id: 'composer', title: 'Draft and attachment feedback' }],
      }),
    ),
    // A save message longer than one row wraps whole above the composer, sign-in command included.
    defineScenario({
      id: 'home-save-sign-in',
      title: 'Home · a save message that names the sign-in step',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Whole save message above the composer',
        kind: 'ready',
        marker: 'opencode auth login',
      },
      elements: [
        { id: 'hero', title: 'Home hero' },
        { id: 'composer', title: 'Save message and feature composer' },
      ],
    }),
    // A REVIEW save while the command line gives the session another tool: the line names the
    // seat the file holds and the tool the session keeps, whole above the composer.
    defineScenario({
      id: 'home-review-flag-save',
      title: 'Home · a REVIEW save while a flag gives the session another tool',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Whole save line above the composer',
        kind: 'ready',
        marker: 'from the command line',
      },
      elements: [{ id: 'composer', title: 'Save line and feature composer' }],
    }),
    // REVIEW is None in the file and the command line gives the session its tool: a fallback save
    // names REVIEW fallback None and the tool from the command line, never the fallback.
    defineScenario({
      id: 'home-review-none-fallback-save',
      title: 'Home · a REVIEW fallback save while REVIEW is None in the file',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Whole save line above the composer',
        kind: 'ready',
        marker: 'from the command line',
      },
      elements: [{ id: 'composer', title: 'Save line and feature composer' }],
    }),
    // The same save message while the first tool check runs: the check keeps its sign on screen.
    defineScenario({
      id: 'home-cold-detecting-save-sign-in',
      title: 'Home · a save message while the tools are checked',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Whole save message and the tool check above the composer',
        kind: 'ready',
        marker: 'opencode auth login',
      },
      elements: [{ id: 'header', title: 'Home header' }],
    }),
    // A quit that a draft left on a run could not be saved for: the cause and the whole file wrap
    // above the composer, and the line says a second quit leaves without it.
    defineScenario({
      id: 'home-draft-not-saved',
      title: 'Home · quitting with a draft that cannot be saved',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Cause, file and second-quit hint above the composer',
        kind: 'ready',
        marker: 'quit again leaves without it',
      },
      elements: [{ id: 'composer', title: 'Draft refusal and feature composer' }],
    }),
    // A leave with an empty composer over an old draft file the session folder keeps: it lands
    // home, and home names the file, the cause and when the text comes back.
    defineScenario({
      id: 'home-draft-not-removed',
      title: 'Home · an emptied draft whose old file stays',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Cause, file and restart note above the composer',
        kind: 'ready',
        marker: 'open that run',
      },
      elements: [{ id: 'composer', title: 'Draft note and feature composer' }],
    }),
    // A hand edit of config.yaml that does not load, read by home's refresh: named once, and the
    // crew stays as it was loaded.
    defineScenario({
      id: 'home-config-edit-refused',
      title: 'Home · a hand edit of the config that does not load',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Config error and kept-config note above the composer',
        kind: 'ready',
        marker: 'Configuration errors',
      },
      elements: [{ id: 'composer', title: 'Config error and feature composer' }],
    }),
    // The same message over a long draft: the logo and the session rows give way, the crew block
    // and the more row stay.
    defineScenario({
      id: 'home-save-long-draft',
      title: 'Home · a save message over a long draft and recent sessions',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'Crew block and more row above the save message and the draft',
        kind: 'ready',
        marker: 'opencode auth login',
      },
      elements: [
        { id: 'hero', title: 'Home hero' },
        { id: 'composer', title: 'Save message and long draft' },
        { id: 'heading', title: 'Home heading' },
      ],
    }),
    // No config over a long draft: the notice counts against the body, so the session list still
    // ends on its more row.
    defineScenario({
      id: 'home-no-config-long-draft',
      title: 'Home · no config over a long draft and recent sessions',
      surface: screenSurface('home'),
      checkpoint: {
        id: 'ready',
        title: 'No config notice and more row above the long draft',
        kind: 'ready',
        marker: 'label printer.',
      },
      elements: [
        { id: 'heading', title: 'Home heading' },
        { id: 'composer', title: 'Feature composer' },
      ],
    }),
    // A five-line draft while the first tool check runs: with no runs, the rows under the crew
    // still hold the check's box.
    defineScenario({
      id: 'home-cold-detecting-long-draft',
      title: 'Home · first tool check running over a five-line draft',
      surface: screenSurface('home'),
      viewports: [viewport({ cols: 80, rows: 24 })],
      checkpoint: {
        id: 'ready',
        title: 'Tool check box above the five-line draft',
        kind: 'ready',
        marker: 'scanner-screen.md first.',
      },
      elements: [
        { id: 'header', title: 'Home header' },
        { id: 'composer', title: 'Five-line draft' },
      ],
    }),
    ...(
      [
        ['home-recent-check-failed', 'Tool check failed', 'Tool check failed'],
        ['home-recent-selection-error', 'Selection refused during Apply', 'Apply is still writing'],
      ] as const
    ).map(([id, title, marker]) =>
      defineScenario({
        id,
        title,
        surface: screenSurface('home'),
        viewports: id === 'home-recent-check-failed' ? WIDE_VIEWPORTS : undefined,
        checkpoint: { id: 'ready', title, kind: 'ready', marker },
        elements: [{ id: 'composer', title: 'Feature composer' }],
      }),
    ),
    defineScenario({
      id: 'home-recent-sessions',
      title: 'Home · session rows show their latest stop time',
      surface: screenSurface('home'),
      checkpoint: [
        {
          id: 'ready',
          title: 'Recent sessions focused with latest stop times',
          kind: 'ready',
          marker: 'y copy',
        },
        {
          id: 'filter-one-row',
          title: 'Recent sessions filtered to one row',
          kind: 'ready',
          marker: '› signup',
        },
        {
          id: 'filter-no-rows',
          title: 'Recent sessions filtered to no row',
          kind: 'ready',
          marker: 'No matching sessions',
        },
      ],
      elements: [{ id: 'composer', title: 'Feature composer' }],
    }),
    // At rest this Home has no room to list a run; the focused list takes the wordmark for one.
    defineScenario({
      id: 'home-recent-focus-short',
      title: 'Home · recent sessions focused on a short terminal',
      surface: screenSurface('home'),
      viewports: [viewport({ cols: 80, rows: 16 })],
      checkpoint: {
        id: 'ready',
        title: 'Recent sessions focused under the wordmark',
        kind: 'ready',
        marker: 'Apply the image export',
      },
      elements: [{ id: 'composer', title: 'Feature composer' }],
    }),
  ],
  workflow: [
    defineScenario({
      id: 'workflow-idle',
      title: 'Workflow · idle',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'idle',
        title: 'Run waiting to continue planning',
        kind: 'idle',
        marker: 'Type a correction',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Workflow transcript' },
        { id: 'composer', title: 'Workflow composer' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning',
      title: 'Workflow · planning',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning',
        title: 'Active planning',
        kind: 'planning',
        marker: 'Keep the public API?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning-queued-before-steering',
      title: 'Workflow · PLAN message queued during a call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning',
        title: 'PLAN will read the queued message at its next call',
        kind: 'planning',
        marker: '1 queued for PLAN',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Queued message' },
        { id: 'composer', title: 'Workflow composer and queued count' },
      ],
    }),
    defineScenario({
      id: 'workflow-start-attached-files',
      title: 'Workflow · start with attached files',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'start-attached-files',
        title: 'The first request names the attached files',
        kind: 'planning',
        marker: 'Attached files',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Request and attached files' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-composer-outside-file',
      title: 'Workflow · composer message with an outside file',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'composer-outside-file',
        title: 'Mid-run message with attached text',
        kind: 'planning',
        marker: 'Attached files · 1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Message and attached file' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-composer-long-draft',
      title: 'Workflow · composer draft longer than one row',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'composer-long-draft',
        title: 'Wrapped draft with a hard-wrapped path',
        kind: 'planning',
        marker: 'label printer.',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-outside-file',
      title: 'Workflow · answered question with an outside file',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'question-outside-file',
        title: 'Answered question followed by its attachment',
        kind: 'planning',
        marker: 'Attached files · 1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Answered question and attached file' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning-path-notice',
      title: 'Workflow · plan seat names a path it cannot open',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning-path-notice',
        title: 'API path notice before planning',
        kind: 'planning',
        marker: 'cannot open',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-start-readiness-warning',
      title: 'Workflow · start with a readiness warning',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'start-readiness-warning',
        title: 'Checkout-mode warning under the request',
        kind: 'planning',
        marker: 'This run edits your checkout',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Request and its readiness warning' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-start-readiness-details',
      title: 'Workflow · checkout warning details',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'start-readiness-details',
        title: 'Expanded warning with paths and backup folder',
        kind: 'planning',
        marker: 'reverted/',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Request and its readiness warning' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-retired-allowed-paths',
      title: 'Workflow · retired approval path list',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'retired-allowed-paths',
        title: 'Startup notice names the key to remove',
        kind: 'planning',
        marker: 'approval.allowed_paths was retired',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Request and config notice' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-retired-allowed-paths',
      title: 'Workflow · retired approval path list at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-retired-allowed-paths',
        title: 'Config notice from the saved run',
        kind: 'ready',
        marker: 'approval.allowed_paths was retired',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-start-variant-not-applied',
      title: 'Workflow · start with a variant OpenCode does not send',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'start-variant-not-applied',
        title: 'The BUILD profile variant warning under the request',
        kind: 'planning',
        marker: 'variant',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Request and its variant warning' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-compiled',
      title: 'Workflow · plan compiled',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-compiled',
        title: 'The planning session writes plan.md and tasks.md from plan.json',
        kind: 'planning',
        marker: 'Plan ready',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-changed',
      title: 'Workflow · revised plan',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-changed',
        title: 'The operator’s requested plan change',
        kind: 'planning',
        marker: 'Plan changed',
      },
      elements: [{ id: 'transcript', title: 'Revised plan transcript' }],
    }),
    defineScenario({
      id: 'workflow-first-brief-after-plan',
      title: 'Workflow · first brief running after a real plan',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'first-brief-after-plan',
        title: 'The settled Plan and first running brief with no passed briefs',
        kind: 'implementation',
        marker: '0/3 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan ledger and running brief' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-brief-check-slow-provider',
      title: 'Workflow · an API seat check past ten seconds before a brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'brief-check-slow-provider',
        title: 'Slow model list named by its provider on the run byline',
        kind: 'implementation',
        marker: 'Ollama model list 12s',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation',
      title: 'Workflow · implementation activity',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 220, rows: 45 })],
      checkpoint: {
        id: 'implementation',
        title: 'Implementation activity',
        kind: 'implementation',
        marker: 'Inspecting deterministic fixture contract',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-cli-build-diff-expanded',
      title: 'Workflow · expanded CLI BUILD diff',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'cli-build-diff-expanded',
        title: 'Text changed by a CLI BUILD',
        kind: 'implementation',
        marker: 'ctrl+d to collapse',
      },
      elements: [{ id: 'transcript', title: 'Expanded BUILD diff' }],
    }),
    defineScenario({
      id: 'workflow-resuming',
      title: 'Workflow · a continued run before its first call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'resuming',
        title: 'The byline says the run is resuming, not paused',
        kind: 'implementation',
        marker: 'Resuming',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-resuming-apply-review-none',
      title: 'Workflow · a continued run after REVIEW moved to None at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'resuming-apply-review-none',
        title: 'The byline names Apply and the rail skips the review',
        kind: 'implementation',
        marker: 'Resuming Apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-queued',
      title: 'Workflow · a message queued for the running brief',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-queued',
        title: 'Message queued for BUILD',
        kind: 'implementation',
        marker: '1 queued for BUILD on T003',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Queued message transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-queue-argument',
      title: 'Workflow · queue argument completion',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'queue-argument',
        title: 'Queue clear argument offered',
        kind: 'implementation',
        marker: 'clear',
      },
      elements: [
        { id: 'composer', title: 'Workflow composer' },
        { id: 'completion', title: 'Queue argument menu' },
      ],
    }),
    // /sidebar hides the sidebar and shows it again, then /tasks runs; the row above the composer
    // keeps the key legend.
    defineScenario({
      id: 'workflow-sidebar-command',
      title: 'Workflow · sidebar shown again with /sidebar, then /tasks',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 160, rows: 45 })],
      checkpoint: {
        id: 'sidebar-command',
        title: 'Key legend above the composer after /sidebar and /tasks',
        kind: 'implementation',
        marker: 'Inspecting deterministic fixture contract',
      },
      elements: [
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-delivered',
      title: 'Workflow · a message delivered to the running brief',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-delivered',
        title: 'Message delivered to BUILD',
        kind: 'implementation',
        marker: 'Delivered',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Delivered message transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-steerable',
      title: 'Workflow · a message delivered during the running BUILD call',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-steerable',
        title: 'Mid-call delivery to BUILD',
        kind: 'implementation',
        marker: 'Delivered',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Mid-call delivery transcript' },
        { id: 'composer', title: 'Steerable workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-crew-wide',
      title: 'Workflow · a wide crew during implementation',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
      checkpoint: {
        id: 'implementation',
        title: 'Implementation with wrapped seats',
        kind: 'implementation',
        marker: 'Inspecting deterministic fixture contract',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-crew-wide-review-none',
      title: 'Workflow · a wide crew with REVIEW set to None',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: [
        {
          id: 'crew-wide-review-none',
          title: 'Implementation with REVIEW None',
          kind: 'implementation',
          marker: 'Inspecting deterministic fixture contract',
        },
        {
          id: 'crew-wide-review-none-end',
          title: 'The None row after the last brief',
          kind: 'success',
          marker: 'Review · none · no seat reviewed this run',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-crew-kilo',
      title: 'Workflow · a Kilo Code crew on two routes of one model',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation',
        title: 'Implementation with routed seats',
        kind: 'implementation',
        marker: 'Inspecting deterministic fixture contract',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-crew-claude-resolved',
      title: 'Workflow · Claude Code seats after their calls named the models they run',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation',
        title: 'Implementation with resolved seat models',
        kind: 'implementation',
        marker: 'Inspecting deterministic fixture contract',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'activity', title: 'Implementation activity block' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult',
      title: 'Workflow · planner consult during the build',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult',
        title: 'The planner answers a consult on the running brief',
        kind: 'implementation',
        marker: 'answering the consult on T901',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult-rewrite',
      title: 'Workflow · the planner rewrites a failed brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult-rewrite',
        title:
          'The rewrite answer row, and the rewritten brief continues on the files of the failed attempt',
        kind: 'implementation',
        marker: 'rewrote T901',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult-split',
      title: 'Workflow · the planner splits a failed brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult-split',
        title:
          'The split answer row, and the first child continues on the files of the failed attempt',
        kind: 'implementation',
        marker: 'split into T904',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult-answered',
      title: 'Workflow · after consult guidance and before BUILD retries',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult-answered',
        title: 'Both activity lines show the gap before BUILD starts',
        kind: 'implementation',
        marker: 'Between calls',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'composer', title: 'Activity byline' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult-guided',
      title: 'Workflow · BUILD runs the attempt the consult guided',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult-guided',
        title: 'BUILD works on the brief after the consult answer, and no row waits on the consult',
        kind: 'implementation',
        marker: 'working on T901',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-consult-continued',
      title: 'Workflow · Continue takes up a consult-guided brief that a stop cut',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-consult-continued',
        title: "The continued brief is BUILD's, and no row waits on the consult",
        kind: 'implementation',
        marker: 'Run continued',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-checks-continued',
      title: 'Workflow · Continue takes up a brief that a stop cut during its check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-checks-continued',
        title: "The continued brief is BUILD's, and the byline does not say it validates",
        kind: 'implementation',
        marker: 'Run continued',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-brief-check',
      title: 'Workflow · a brief running its own check after its BUILD call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-brief-check',
        title: 'The screen names the check the brief runs and offers no running BUILD call',
        kind: 'implementation',
        marker: 'T901 check K2',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-brief-check-own-id',
      title: 'Workflow · a brief check whose id starts with the brief id',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-brief-check-own-id',
        title: 'The check row names the brief once',
        kind: 'implementation',
        marker: 'Check T901-K2',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-brief-check-base-wait',
      title: 'Workflow · a brief check waits for the same command at the run base',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-brief-check-base-wait',
        title: 'The activity line names the base command the brief check waits on, with its clock',
        kind: 'implementation',
        marker: 'Base re-run V2',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-base-rerun',
      title: 'Workflow · the project gate runs at the run base beside the build',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-base-rerun',
        title: 'The counts line names the base command and its clock; the brief keeps the activity',
        kind: 'implementation',
        marker: 'Base re-run V1',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief and base re-run' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-base-rerun-long-command',
      title: 'Workflow · the long base command keeps its verdict and clock on one row',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'base-rerun-long-command',
        title:
          'The long base check keeps its verdict and clock on one row at both requested widths',
        kind: 'implementation',
        marker: 'Base re-run V5',
      },
      viewports: [viewport({ cols: 140, rows: 40 }), viewport({ cols: 120, rows: 40 })],
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief and long base re-run' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-check-timed-out',
      title: 'Workflow · a fix check that reaches its time limit',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'check-timed-out',
        title: 'The fix check row names the timeout as its cause and keeps its clock',
        kind: 'implementation',
        marker: 'timed out',
      },
      viewports: [viewport({ cols: 120, rows: 40 })],
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Running brief and fix check' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-fix-consult',
      title: 'Workflow · planner consult on a fix task',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-fix-consult',
        title: 'The planner answers the consult of a fix task the review wrote',
        kind: 'implementation',
        marker: 'answering the consult on T904',
      },
      elements: [
        { id: 'header', title: 'Build progress' },
        { id: 'transcript', title: 'Fix brief with the planner consult row' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-extracted-code',
      title: 'Workflow · extracted-code output stays plain',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-extracted-code',
        title: 'Plain file bundle output',
        kind: 'implementation',
        marker: 'file-bundle-v1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Extracted-code transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-narration',
      title: 'Workflow · a Claude Code build call narrating between tool calls',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-narration',
        title: 'Build narration around a tool call',
        kind: 'implementation',
        marker: 'BUILD activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-native-build-final-text',
      title: 'Workflow · Copilot BUILD final answer',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'native-build-final-text',
        title: 'Final answer in the BUILD transcript',
        kind: 'implementation',
        marker: 'The greeting now keeps its final newline.',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-subagent-text',
      title: 'Workflow · a build sub-agent speaking after a held key prefix',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-subagent-text',
        title: 'Sub-agent text after the main word it interrupted',
        kind: 'implementation',
        marker: 'BUILD activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-parallel-subagents',
      title: 'Workflow · two build sub-agents speaking at the same time',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-parallel-subagents',
        title: 'The text of each sub-agent on its own rows',
        kind: 'implementation',
        marker: 'BUILD activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-command-code',
      title: 'Workflow · a Command Code build call reading, editing and running a command',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-command-code',
        title: 'Command Code tool rows with their file and command',
        kind: 'implementation',
        marker: 'BUILD activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-continuous-transcript',
      title: 'Workflow · completed briefs retain their body before the running brief',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
      checkpoint: {
        id: 'continuous-transcript',
        title: 'Plan and two completed briefs before T003',
        kind: 'implementation',
        marker: 'T003 Test the receiving flow',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Continuous transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-adjacent-narration',
      title: 'Workflow · two build messages without a tool call between them',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-adjacent-narration',
        title: 'Adjacent build narration',
        kind: 'implementation',
        marker: 'I run the two brief checks now.',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-fenced-handback',
      title: 'Workflow · a build hand-back fenced as a json code block',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-fenced-handback',
        title: 'Fenced hand-back report',
        kind: 'implementation',
        marker: 'src/row.ts',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-handback-unclosed-quote',
      title: 'Workflow · a build hand-back whose prose leaves a quote open',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-handback-unclosed-quote',
        title: 'Hand-back report after an unclosed quote',
        kind: 'implementation',
        marker: 'src/row.ts',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'activity', title: 'Implementation activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-fix',
      title: 'Workflow · the fix task the review appended',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-fix',
        title: 'Review fix task',
        kind: 'implementation',
        marker: '3/4 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar', required: false },
      ],
    }),
    defineScenario({
      id: 'workflow-review-fix-cycles',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · settled review cycles and their fix briefs',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-fix-cycles',
        title: 'Settled ledger above the live review',
        kind: 'implementation',
        marker: '4/4 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review cycle transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-after-fix-brief',
      title: 'Workflow · review between the fix brief and the next call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-after-fix-brief',
        title: 'The fix brief passed and the next review is starting',
        kind: 'review',
        marker: 'Review · reviewing changes',
      },
      elements: [{ id: 'composer', title: 'Review activity after the fix brief' }],
    }),
    defineScenario({
      id: 'workflow-review-stuck-planner',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · a stuck review answered by the planner',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-stuck-planner',
        title: 'The planner row between the stuck review and fix cycle 2',
        kind: 'implementation',
        marker: 'review stuck after',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Stuck review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-rejected-rerun',
      title: 'Workflow · a brief rerun after a reject in part, in the same window',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'rejected-rerun',
        title: 'Each block painted once after the reject',
        kind: 'implementation',
        marker: 'Register the bounded fixture projection',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Rerun transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-apply-rereview',
      title: 'Workflow · the review again after Apply met checkout changes',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'apply-rereview',
        title: 'The merged review reads as a re-run after the one fix cycle',
        kind: 'implementation',
        marker: 'Final review after 1 fix cycle, re-run',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Re-review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-complete-after-fix-tasks',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · complete after the review appended a fix task',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'complete-after-fix-tasks',
        title: 'A passed review reads its stages, never done',
        kind: 'implementation',
        marker: 'Final review passed',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-review-fix-no-change',
      title: 'Workflow · a fix brief that needed no change',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'review-fix-no-change',
        title: 'Review fix verified without a change',
        kind: 'implementation',
        marker: 'no change needed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-resumed-kept-work',
      title: 'Workflow · a continued brief that kept the work from before the stop',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'resumed-kept-work',
        title: 'Continued brief verified its kept files',
        kind: 'implementation',
        marker: "kept the interrupted attempt's work",
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-resumed-cut-brief',
      title: 'Workflow · a cut brief that continues where the stop left it, in one SPLITBRIEF row',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'resumed-cut-brief',
        title: 'Cut brief continued with one SPLITBRIEF row',
        kind: 'implementation',
        marker: 'continues where the stop left it',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review',
      title: 'Workflow · final review running',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review',
        title: 'Final review',
        kind: 'implementation',
        marker: '3/3 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-findings',
      title: 'Workflow · final review with blocking findings and set aside',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review-findings',
        title: 'Final review with blocking findings and set aside',
        kind: 'review',
        marker: 'Blocking F1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-plan-check',
      title: 'Workflow · final review running after its plan check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review-plan-check',
        title: 'Final review heading above the plan check',
        kind: 'implementation',
        marker: 'Plan check K1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-plan-check-running',
      title: 'Workflow · a plan check running before the review call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review-plan-check-running',
        title: 'The plan check, its command and its clock in the build block and the byline',
        kind: 'review',
        marker: 'Review · Plan check K1',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Review transcript with the running plan check' },
        { id: 'composer', title: 'Review stage, plan check and clock' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-checks-fold',
      title: 'Workflow · a passed final review whose 37 checks fold into one group',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: [
        {
          id: 'final-review-checks-fold',
          title: 'Every check green: the group header counts them and the fold hides every row',
          kind: 'ready',
          marker: '+37 checks · ctrl+o',
        },
        {
          id: 'final-review-checks-fold-expanded',
          title: 'The group opened with ctrl+o: every check row under the header',
          kind: 'ready',
          marker: 'Ready to apply',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript with the check group' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-checks-failed',
      title: 'Workflow · a failed final review whose check group keeps its red rows',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'final-review-checks-failed',
        title: 'A failed plan check and a check not run stay under the folded passes',
        kind: 'ready',
        marker: '+35 passed · ctrl+o',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript with the check group' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-checks-running',
      title: 'Workflow · a final review whose checks still run',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'final-review-checks-running',
        title: 'The live group shows its last three rows under the earlier ones folded',
        kind: 'review',
        marker: '+11 earlier · ctrl+o',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript with the running check group' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-checks-base',
      title: 'Workflow · a passed final review whose check group holds re-runs at the run base',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'final-review-checks-base',
        title: 'A pre-existing red and its red re-run at the run base stay under the folded passes',
        kind: 'ready',
        marker: '+5 passed · ctrl+o',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript with the check group' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-answering-again',
      title: 'Workflow · reviewer asked again after an answer that broke its contract',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-answering-again',
        title: 'Second reviewer call after a refused answer, with no row for the refusal',
        kind: 'implementation',
        marker: 'answering again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-verify',
      title: 'Workflow · the review verifying its claims',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-verify',
        title: 'One verify check passed and a second one running',
        kind: 'review',
        marker: 'Verify K2',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Review transcript with the verify rows' },
        { id: 'composer', title: 'Review stage, verify check and clock' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-verify-pre-existing',
      title: 'Workflow · verify checks that fail before the run too',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-verify-pre-existing',
        title: 'A pre-existing verify check and one with a new failure',
        kind: 'review',
        marker: 'Verify V2',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Review transcript with the split verify rows' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-long-call-fold-expanded',
      title: 'Workflow · diff open after a long tool call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'long-call-fold-expanded',
        title: 'Diff remains visible after the transcript reaches its limit',
        kind: 'implementation',
        marker: 'Keep this line visible',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Transcript with the open diff' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-verify-rerun',
      title: 'Workflow · final review re-run before any fix brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-verify-rerun',
        title: 'A failed final review and its passing re-run in the same cycle',
        kind: 'implementation',
        marker: 'Final review re-run passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript with its re-run' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    ...(['', '-settled'] as const).map((suffix) =>
      defineScenario({
        id: `workflow-review-task-cadence${suffix}`,
        title: `Workflow · task reviews${suffix === '' ? ' running' : ' at rest'}`,
        surface: screenSurface('workflow'),
        checkpoint: {
          id: `review-task-cadence${suffix}`,
          title:
            suffix === ''
              ? 'Task review running after the second brief'
              : 'Task and final reviews replayed at rest',
          kind: 'implementation',
          marker: suffix === '' ? 'Review T002' : 'Final review after 1 fix cycle passed',
        },
        viewports: WIDE_VIEWPORTS,
        elements: [
          { id: 'header', title: 'Workflow header' },
          { id: 'transcript', title: 'Task review transcript' },
          { id: 'composer', title: 'Workflow composer' },
          { id: 'sidebar', title: 'Workflow sidebar', required: false },
        ],
      }),
    ),
    defineScenario({
      id: 'workflow-review-task-out-of-scope',
      title: 'Workflow · task review with only out-of-scope notes',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-task-out-of-scope',
        title: 'Task review passed with out-of-scope notes',
        kind: 'implementation',
        marker: 'Review T001 passed',
      },
      viewports: WIDE_VIEWPORTS,
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Task review transcript' },
        { id: 'composer', title: 'Workflow composer' },
        { id: 'sidebar', title: 'Workflow sidebar', required: false },
      ],
    }),
    defineScenario({
      id: 'workflow-review-settled-passed',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · terminal Review passed',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-settled-passed',
        title: 'Settled terminal Review',
        kind: 'implementation',
        marker: 'Final review passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Settled Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-settled-set-aside',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · Review passed with a red check set aside',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-settled-set-aside',
        title: 'Settled Review with a set-aside check',
        kind: 'implementation',
        marker: 'Set aside V2.1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Settled Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-resumed',
      title: 'Workflow · review continued after interruption',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 120, rows: 60 })],
      checkpoint: {
        id: 'review-resumed',
        title: 'Two review attempts',
        kind: 'implementation',
        marker: 'Run continued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review attempts' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-after-pause',
      title: 'Workflow · final review running after a pause before it',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-after-pause',
        title: 'Final review running after the run continued',
        kind: 'implementation',
        marker: 'Final review',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-verdict-only',
      title: 'Workflow · reviewer answers after a question',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-verdict-only',
        title: 'Reviewer verdict',
        kind: 'implementation',
        marker: 'reviewing changes',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Review activity' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-check-crash',
      title: 'Workflow · review continued after a check crash',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-check-crash',
        title: 'Review attempts',
        kind: 'implementation',
        marker: 'Run continued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review attempts' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-continuous-transcript-ready',
      title: 'Workflow · ready run retains plan and reviewer check rows',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
      checkpoint: {
        id: 'continuous-transcript-ready',
        title: 'Plan, two completed briefs and Final review passed at rest',
        kind: 'success',
        marker: 'Apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Continuous ready transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-settled-failed',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · terminal Review failed',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-settled-failed',
        title: 'Settled terminal Review',
        kind: 'implementation',
        marker: 'Final review failed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Settled Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-settled-unverified',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · terminal Review failed with unverified criteria',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-settled-unverified',
        title: 'Settled terminal Review with unverified criteria',
        kind: 'implementation',
        marker: 'Final review failed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Settled Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-corrected',
      viewports: WIDE_VIEWPORTS,
      title: 'Workflow · skipped brief and a corrected review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-corrected',
        title: 'Each finished brief and review has its own row',
        kind: 'implementation',
        marker: 'Final review re-run passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Settled brief and review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    ...(['summary', 'compaction'] as const).map((role) =>
      defineScenario({
        id: `workflow-review-${role}`,
        title: `Workflow · ${role} during Review`,
        surface: screenSurface('workflow'),
        checkpoint: {
          id: `review-${role}`,
          title: 'Actual running step',
          kind: 'implementation',
          marker: role === 'summary' ? 'Review · Summary' : 'Review · Compaction',
        },
        elements: [
          { id: 'header', title: 'Workflow header' },
          { id: 'transcript', title: 'Review transcript' },
          { id: 'composer', title: 'Workflow composer' },
        ],
      }),
    ),
    defineScenario({
      id: 'workflow-review-checks-off',
      title: 'Workflow · final review with End-of-run checks off',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-checks-off',
        title: 'The off row above the running review',
        kind: 'implementation',
        marker: 'End-of-run checks',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-none-end',
      title: 'Workflow · a run with REVIEW None ends on one row',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-none-end',
        title: 'The None row after the last brief',
        kind: 'success',
        marker: 'Review · none',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Build transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-apply-recheck-review-none',
      title: 'Workflow · the merged result checked again with REVIEW None',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'apply-recheck-review-none',
        title: 'The checks of the merged result, with no review stage',
        kind: 'implementation',
        marker: 'Checking the merged result',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Recheck transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-apply-recheck-words-refused',
      title: 'Workflow · words typed for Apply on the rechecked merged result',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'apply-recheck-words-refused',
        title: 'The reason, with the typed words back in the composer',
        kind: 'implementation',
        marker: 'Apply takes no message',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Recheck transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-retry',
      title: 'Workflow · retried brief',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation-retry',
        title: 'Retried brief',
        kind: 'implementation',
        marker: 'attempt 7',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-after-retry',
      title: 'Workflow · the brief after a retried one',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-after-retry',
        title: 'Next brief after a retried brief',
        kind: 'implementation',
        marker: 'Register the bounded fixture projection',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-validation',
      title: 'Workflow · gate verdicts of a session from before reviewer checks',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'validation',
        title: 'Validation verdicts',
        kind: 'implementation',
        marker: 'lint pre-existing failure',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Validation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-touched-not-suggested',
      title: 'Workflow · a brief that also changed unsuggested files',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'touched-not-suggested',
        title: 'Touched, not suggested',
        kind: 'implementation',
        marker: 'also changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-between-briefs',
      title: 'Workflow · the composer between two briefs',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'between-briefs',
        title: 'One brief completed, the next not started',
        kind: 'implementation',
        marker: 'Message BUILD on T902',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-check-refused',
      title: 'Workflow · a plan check the command policy refused',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-check-refused',
        title: 'A refused plan check row with its reason',
        kind: 'implementation',
        marker: 'T901 check K2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-check-not-run',
      title: 'Workflow · a plan check that did not run, with no command to name',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-check-not-run',
        title: 'A not-run plan check row with its reason and no empty command slot',
        kind: 'implementation',
        marker: 'T901 check K4',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-check-missing-program',
      title: 'Workflow · a plan check whose test script calls a program that is not installed',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-check-missing-program',
        title: 'A not-run plan check row with its command and the shell message',
        kind: 'implementation',
        marker: 'T901 check K4',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-check-no-test-file',
      title: 'Workflow · a plan check that failed because its test file is missing',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-check-no-test-file',
        title: 'A failed plan check row with its reason and no empty command slot',
        kind: 'implementation',
        marker: 'T901 check K4',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-brief-check-unran-red',
      title: 'Workflow · a brief check that failed because its test file is missing',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'brief-check-unran-red',
        title: 'A failed brief check row shows the reason after failed',
        kind: 'implementation',
        marker: 'the workspace has no test file',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-check-pre-existing',
      title: 'Workflow · a plan check red only for a failure already red at the run base',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-check-pre-existing',
        title: 'A neutral plan check row counts the pre-existing failure, and the brief completes',
        kind: 'implementation',
        marker: 'pre-existing',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-completed-orphan-rows',
      title: 'Workflow · completed briefs retain run-level and boundary rows',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'completed-orphan-rows',
        title: 'Earlier brief content stays above the live brief',
        kind: 'implementation',
        marker: '1/3 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-task-rows-context-fit',
      title: 'Workflow · brief rows show files and seats',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'task-rows-context-fit',
        title: 'Brief rows show their files and seats',
        kind: 'implementation',
        marker: 'T903',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planner-commands-refused',
      title: 'Workflow · a test command not taken from the planner',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planner-commands-refused',
        title: 'Refused planner command',
        kind: 'planning',
        marker: 'The test checks do not take',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-fix-narrow-rail',
      title: 'Workflow · inserted review fixes in the narrow rail',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 22, rows: 45 }),
        viewport({ cols: 160, rows: 45 }),
        ...REQUIRED_VIEWPORTS,
      ],
      checkpoint: [
        {
          id: 'review-fix-narrow-rail',
          title: 'Inserted review fix running with build progress',
          kind: 'implementation',
          marker: '4/7 briefs passed',
        },
        {
          id: 'review-fix-narrow-rail-stop',
          title: 'Inserted review fix with stop options open',
          kind: 'implementation',
          marker: 'Stop options',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-task-statuses',
      title: 'Workflow · escalated, failed and skipped briefs',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 160, rows: 45 }), viewport({ cols: 80, rows: 24 })],
      checkpoint: {
        id: 'task-statuses',
        title: 'Sidebar status column',
        kind: 'implementation',
        marker: '1/7 briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-escalated',
      title: 'Workflow · escalated brief',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation-escalated',
        title: 'Escalated brief',
        kind: 'implementation',
        marker: '1 escalated',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-review',
      title: 'Workflow · review approval',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review',
        title: 'Review approval',
        kind: 'review',
        marker: 'Change a package manifest:',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'approval-panel', title: 'Approval panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-long',
      title: 'Workflow · plan card over a plan longer than its pane',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 40 })],
      checkpoint: {
        id: 'plan-card-long-plan',
        title: 'Plan card over a long plan',
        kind: 'review',
        marker: 'Approve plan',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'approval-panel', title: 'Plan card panel' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-subagent-row',
      title: 'Workflow · review subagent row',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-subagent-row',
        title: 'Review subagent row',
        kind: 'review',
        marker: 'spawn_agent',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'activity', title: 'Review activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm',
      title: 'Workflow · destructive confirm gate',
      surface: screenSurface('workflow'),
      viewports: [
        ...REQUIRED_VIEWPORTS,
        viewport({ cols: 120, rows: 16 }),
        viewport({ cols: 120, rows: 14 }),
        viewport({ cols: 120, rows: 12 }),
      ],
      checkpoint: {
        id: 'approval-confirm',
        title: 'Confirm gate',
        kind: 'review',
        marker: 'Destructive action:',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'approval-panel', title: 'Confirm panel' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-package',
      title: 'Workflow · package manifest confirmation',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'approval-confirm',
        title: 'Package manifest confirmation',
        kind: 'review',
        marker: 'Change a package manifest',
      },
      elements: [{ id: 'approval-panel', title: 'Confirm panel' }],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-over-draft',
      title: 'Workflow · confirm gate that opens over a typed correction',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, ...APPROVAL_SHORT_VIEWPORTS],
      checkpoint: {
        id: 'approval-confirm-over-draft',
        title: 'Confirm gate with the keys left in the composer',
        kind: 'review',
        marker: 'Destructive action:',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-reason',
      title: 'Workflow · confirm gate in its reason step',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, ...APPROVAL_SHORT_VIEWPORTS],
      checkpoint: {
        id: 'approval-confirm-reason',
        title: 'Confirm gate that asks for a reason',
        kind: 'review',
        marker: 'Destructive action:',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-draft-deleted',
      title: 'Workflow · confirm gate after the correction is deleted',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'approval-confirm-draft-deleted',
        title: 'Confirm gate back over a blank composer',
        kind: 'review',
        marker: 'tab/⏎ back to the actions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'approval-panel', title: 'Confirm panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-words-stay',
      title: 'Workflow · trust gate over words no seat can queue',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'approval-confirm-words-stay',
        title: 'Runner trust gate with the words left in the composer',
        kind: 'review',
        marker: 'tab back to the actions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'approval-panel', title: 'Trust panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-word-nudge',
      title: 'Workflow · trust gate that answers a typed word and ⏎ with its nudge',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'approval-confirm-word-nudge',
        title: 'Runner trust gate that asks for a row',
        kind: 'review',
        marker: '⏎ trusts this runner',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'approval-panel', title: 'Trust panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-short',
      title: 'Workflow · destructive confirm gate in a short terminal',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 120, rows: 40 }),
        viewport({ cols: 80, rows: 24 }),
        viewport({ cols: 60, rows: 18 }),
        viewport({ cols: 80, rows: 11 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 9 }),
        viewport({ cols: 80, rows: 8 }),
        viewport({ cols: 60, rows: 10 }),
        viewport({ cols: 40, rows: 20 }),
      ],
      checkpoint: {
        id: 'approval-confirm-short',
        title: 'Confirm gate with the marked row in view',
        kind: 'review',
        marker: 'Destructive action:',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-no-room',
      title: 'Workflow · destructive confirm gate with no room for its Confirm row',
      surface: screenSurface('workflow'),
      // One panel row cannot hold Confirm beside the whole warning word and its page keys, and two
      // panel rows leave no readable page of the facts beside Confirm.
      viewports: [
        viewport({ cols: 44, rows: 10 }),
        viewport({ cols: 48, rows: 10 }),
        viewport({ cols: 31, rows: 13 }),
      ],
      checkpoint: {
        id: 'approval-confirm-no-room',
        title: 'Confirm gate that shows no option row',
        kind: 'review',
        marker: 'Waiting for your answer',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-long-path',
      title: 'Workflow · confirm gate for a long path in a short terminal',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 60, rows: 9 }),
        viewport({ cols: 60, rows: 11 }),
        viewport({ cols: 60, rows: 13 }),
        viewport({ cols: 60, rows: 14 }),
        viewport({ cols: 60, rows: 15 }),
        viewport({ cols: 80, rows: 11 }),
        // Three panel rows: the title cut to one row, the first line of the path and Confirm,
        // with r and Deny out of view.
        viewport({ cols: 37, rows: 13 }),
      ],
      checkpoint: {
        id: 'approval-confirm-long-path',
        title: 'Confirm gate that names a long path',
        kind: 'review',
        marker: 'src/features/workflow',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-approval-confirm-secret',
      title: 'Workflow · CI or secret file confirm gate',
      surface: screenSurface('workflow'),
      viewports: [
        ...REQUIRED_VIEWPORTS,
        viewport({ cols: 120, rows: 16 }),
        viewport({ cols: 120, rows: 14 }),
        viewport({ cols: 120, rows: 12 }),
      ],
      checkpoint: {
        id: 'approval-confirm-secret',
        title: 'Secret file confirm gate',
        kind: 'review',
        marker: 'Change a CI or secret file:',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'approval-panel', title: 'Confirm panel' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-short',
      title: 'Workflow · plan card in a short terminal',
      surface: screenSurface('workflow'),
      viewports: [
        ...REQUIRED_VIEWPORTS,
        viewport({ cols: 80, rows: 12 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 9 }),
        viewport({ cols: 80, rows: 8 }),
        viewport({ cols: 60, rows: 10 }),
      ],
      checkpoint: {
        id: 'plan-card-short',
        title: 'Plan card with the marked row in view',
        kind: 'review',
        marker: 'Approve plan',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-plan-card',
      title: 'Workflow · plan card',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card',
        title: 'Plan card',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-edited',
      title: 'Workflow · plan card after an edit of plan.json',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-edited',
        title: 'The card opens again over the revised plan',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-external-editor',
      title: 'Workflow · plan.json open in a graphical editor',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-external-editor',
        title: 'The card waits for the editor to close',
        kind: 'review',
        marker: 'Waiting for your answer · Plan',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-commenting',
      title: 'Workflow · plan card with a change request in the composer',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-commenting',
        title: 'Plan card while typing a change request',
        kind: 'review',
        marker: 'Request changes (type what to change)',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-typed-command',
      title: 'Workflow · plan card with a command word typed in the composer',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-typed-command',
        title: 'Plan card while a command word is typed',
        kind: 'review',
        marker: 'Edit plan.json',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-usage-refused',
      title: 'Workflow · /end given an argument at the waiting plan card',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-usage-refused',
        title: 'The reason, with the whole line back over the waiting card',
        kind: 'failure',
        marker: 'takes no argument',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-steer-row',
      title: 'Workflow · the /steer row at the waiting plan card',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-steer-row',
        title: 'The whole /steer description on the command list',
        kind: 'review',
        marker: 'Send a correction now',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-request-empty',
      title: 'Workflow · plan card with an empty change request',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-request-empty',
        title: 'Plan card before the change request is typed',
        kind: 'review',
        marker: 'Request changes (type what to change)',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-over-draft',
      title: 'Workflow · plan card that opened over a draft',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-over-draft',
        title: 'Plan card while the draft keeps the keys',
        kind: 'review',
        marker: 'tab back to the actions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-over-approve',
      title: 'Workflow · plan card that opened over the word approve',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-over-approve',
        title: 'Plan card while ⏎ on the draft approves the plan',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // The confirmation the plan card raises waits over the words typed during its review phase.
    defineScenario({
      id: 'workflow-plan-card-confirm-words',
      title: 'Workflow · words typed under the plan card confirmation',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-confirm-words',
        title: 'The confirmation, the words back in the composer and the note naming it',
        kind: 'question',
        marker: 'Confirm or deny the prompt first',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-repairing',
      title: 'Workflow · repairing the plan',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-repairing',
        title: 'Planner repairs the plan',
        kind: 'planning',
        marker: 'Repairing the plan…',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-repaired',
      title: 'Workflow · revised plan passes its checks',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-repaired',
        title: 'Revised plan passes',
        kind: 'planning',
        marker: 'The revised plan passes its checks.',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-review-none',
      title: 'Workflow · plan card naming the checks REVIEW None does not run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-review-none',
        title: 'Plan card with the REVIEW None note',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // A plan whose render checks have no validation.render: the card opens with the note.
    defineScenario({
      id: 'workflow-plan-card-render-note',
      title: 'Workflow · plan card naming render checks with no render command',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-render-note',
        title: 'Plan card with the render note',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // A plan with a render check and a review seat that cannot see images: one neutral note.
    defineScenario({
      id: 'workflow-plan-card-no-image-reviewer',
      title: 'Workflow · plan card naming a review seat that cannot see the renders',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-no-image-reviewer',
        title: 'Plan card with the review seat note',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // Two run checks under different ids run one command: the confirms line names it once.
    defineScenario({
      id: 'workflow-plan-card-shared-command',
      title: 'Workflow · plan card whose checks share one command',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-shared-command',
        title: 'Plan card with one command under two check ids',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // plan.md in a run's session folder: the frame title names it project-relative and shortens
    // the middle of the path, never its base name.
    defineScenario({
      id: 'workflow-plan-card-session-path',
      title: 'Workflow · plan card naming plan.md in a long session folder',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-card-session-path',
        title: 'Plan card with a session plan path',
        kind: 'review',
        marker: 'Approve plan and start the build',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan transcript' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // A project gate of 10 commands, 4 of them vitest commands that name their files, at each
    // size that a plan card scenario uses. The short sizes hold no whole panel, so the header is
    // the one element.
    defineScenario({
      id: 'workflow-plan-card-long-gate',
      title: 'Workflow · plan card with a project gate of 10 commands',
      surface: screenSurface('workflow'),
      viewports: [
        ...WIDE_VIEWPORTS,
        viewport({ cols: 80, rows: 12 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 9 }),
        viewport({ cols: 80, rows: 8 }),
        viewport({ cols: 60, rows: 10 }),
      ],
      checkpoint: {
        id: 'plan-card-long-gate',
        title: 'Plan card with a long project gate',
        kind: 'review',
        marker: 'Approve plan',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-question-short',
      title: 'Workflow · clarification question in a short terminal',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 80, rows: 13 }),
        viewport({ cols: 80, rows: 11 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 60, rows: 12 }),
      ],
      checkpoint: {
        id: 'question-short',
        title: 'Clarification question with the marked row in view',
        kind: 'question',
        marker: 'Reviewer/planner seat',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-planner-question-short',
      title: 'Workflow · planner question in a panel of few rows',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 80, rows: 12 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 9 }),
      ],
      checkpoint: {
        id: 'planner-question-short',
        title: 'Planner question that keeps what it asks and the marked row',
        kind: 'question',
        marker: 'Which seat',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-planner-question-free-short',
      title: 'Workflow · free-text planner question in a panel of few rows',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 9 }),
        viewport({ cols: 80, rows: 8 }),
      ],
      checkpoint: {
        id: 'planner-question-free-short',
        title: 'Free-text planner question with its question and field in view',
        kind: 'question',
        marker: 'Which file or module',
      },
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-question',
      title: 'Workflow · clarification question',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'question',
        title: 'Clarification question',
        kind: 'question',
        marker: 'Question 1 of 3',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Question transcript' },
        { id: 'question-panel', title: 'Question panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-default',
      title: 'Workflow · a free-text question with its default',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'question-default',
        title: 'The default row and the row that opens an empty answer',
        kind: 'question',
        marker: 'Question 1 of 1',
      },
      elements: [
        { id: 'question-panel', title: 'Question panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-input',
      title: 'Workflow · answer inside the question',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: [
        {
          id: 'question-input',
          title: 'Inline answer and separate instruction',
          kind: 'question',
          marker: 'Question 1 of 2',
        },
        {
          id: 'question-input-multiline',
          title: 'Two lines in the answer before sending',
          kind: 'question',
          marker: 'Keep the public API.',
        },
      ],
      elements: [
        { id: 'question-panel', title: 'Question panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-overflow',
      title: 'Workflow · revisiting a long answer',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'question-overflow',
        title: 'Previous answer with overflowing option',
        kind: 'question',
        marker: 'Question 2 of 3',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Question panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planner-reply',
      title: 'Workflow · ordinary planner reply',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planner-reply',
        title: 'Waiting for scope',
        kind: 'question',
        marker: 'Which module should change?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planner reply' },
        { id: 'composer', title: 'Reply composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-answered',
      title: 'Workflow · answered structured questions',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'question-answered',
        title: 'Answered structured questions',
        kind: 'question',
        marker: 'Simplify/clean up existing code',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Answered questions transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-replied',
      title: 'Workflow · a round answered in the composer after Esc',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'question-replied',
        title: 'The round and the reply in one answered block',
        kind: 'question',
        marker: 'Answered · 2 questions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Answered round with the reply' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-question-unanswered',
      title: 'Workflow · a planner round left open with Esc',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'question-unanswered',
        title: 'The open round above the composer that takes the reply',
        kind: 'question',
        marker: 'Unanswered · 2 questions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Unanswered round' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-consult-answer-default',
      title: 'Workflow · consult default accepted with Enter',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'consult-answer-default',
        title: 'Consult answer in its brief',
        kind: 'question',
        marker: 'You → memory',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Consult answer transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-consult-guard-question',
      title: 'Workflow · the guard question on a failed rewrite',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'consult-guard-question',
        title: 'The guard names the added criterion and offers two choices for the original brief',
        kind: 'question',
        marker: 'adds C4',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Running brief transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-consult-answer-typed',
      title: 'Workflow · typed consult answer',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'consult-answer-typed',
        title: 'Consult answer in its brief',
        kind: 'question',
        marker: 'You → redis',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Consult answer transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-paused-mid-brief',
      title: 'Workflow · parked mid-brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'paused-mid-brief',
        title: 'Parked mid-brief',
        kind: 'question',
        marker: 'Stopped at T',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-paused-cut-seat',
      title: 'Workflow · parked mid-brief on a seat saved over',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'paused-cut-seat',
        title: 'Parked mid-brief, BUILD saved over',
        kind: 'question',
        marker: 'Stopped at T',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-paused-boundary',
      title: 'Workflow · parked at a brief boundary',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'paused-boundary',
        title: 'Parked at a boundary',
        kind: 'question',
        marker: 'Stopped before T902',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-paused-before-task-review',
      title: 'Workflow · parked before a task review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-paused',
        title: 'Parked before a task review',
        kind: 'question',
        marker: 'Stopped before the review',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-paused-before-completion',
      title: 'Workflow · parked before completion',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-paused',
        title: 'Parked before completion',
        kind: 'question',
        marker: 'Stopped before completion',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-selection-copy',
      title: 'Workflow · selection copied at a gate',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'selection-copy',
        title: 'Selection copy receipt',
        kind: 'ready',
        marker: 'Copied (native)',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-quit-hint',
      title: 'Workflow · quit confirmation',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'quit-hint',
        title: 'Quit confirmation',
        kind: 'ready',
        marker: 'Press ctrl+c again to quit',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-draft-not-removed',
      title: 'Workflow · an emptied draft whose old file stays',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'draft-not-removed',
        title: 'Draft note at the transcript tail',
        kind: 'ready',
        marker: 'Could not remove the old draft',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-run-lock-not-released',
      title: 'Workflow · a stop that cannot release the run lock',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 140, rows: 40 })],
      checkpoint: {
        id: 'run-lock-not-released',
        title: 'Run lock not released',
        kind: 'ready',
        marker: 'Could not release the run lock',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-stop-failed-over-draft',
      title: 'Workflow · a failed stop over typed words',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'stop-failed-over-draft',
        title: 'Stop failed byline with the sheet closed over the draft',
        kind: 'ready',
        marker: 'Stop failed',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-draft-not-saved',
      title: 'Workflow · leaving with a draft that cannot be saved',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'draft-not-saved',
        title: 'Draft not saved',
        kind: 'ready',
        marker: 'Draft not saved',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-stopping',
      title: 'Workflow · stopping',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'stopping',
        title: 'Stopping the run',
        kind: 'implementation',
        marker: 'Finishing cleanup and saving',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-stop-steer-refused',
      title: 'Workflow · a /steer line refused while the run stops',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'stop-steer-refused',
        title: 'The reason, with the whole /steer line back in the composer',
        kind: 'implementation',
        marker: 'Finish stopping before steering',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-stopping-review',
      title: 'Workflow · stopping the final review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'stopping-review',
        title: 'Stopping the final review',
        kind: 'review',
        marker: 'Stopping the review',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-paused',
      title: 'Workflow · a paused run at rest',
      surface: screenSurface('workflow'),
      checkpoint: [
        {
          id: 'at-rest-paused',
          title: 'Paused run at rest',
          kind: 'ready',
          marker: 'Stopped at',
        },
        {
          id: 'at-rest-draft-cleared',
          title: 'Saved draft cleared with Ctrl+C',
          kind: 'ready',
          marker: 'Stopped at',
        },
        {
          id: 'at-rest-quit-armed',
          title: 'Quit confirmation after the saved draft clears',
          kind: 'ready',
          marker: 'Press ctrl+c again to quit',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-queued',
      title: 'Workflow · a reopened run with an unread message',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-queued',
        title: 'The count excludes a message already read by REVIEW',
        kind: 'ready',
        marker: '1 queued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer and queued count' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-quick',
      title: 'Workflow · an old quick run paused at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-paused',
        title: 'An old quick run at rest; continuing it runs one planning session',
        kind: 'ready',
        marker: 'a correction or ⏎ to continue',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-halted',
      title: 'Workflow · a halted run at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-halted',
        title: 'Halted run at rest',
        kind: 'ready',
        marker: 'Seat down · Quota spent on Ollama',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-prompt-too-large',
      title: 'Workflow · a run halted on a BUILD prompt too large for the tool, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-prompt-too-large',
        title: 'Prompt-too-large halt at rest',
        kind: 'ready',
        marker: 'Seat down',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-seat-wait',
      title: 'Workflow · a run waiting for a seat reset, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-seat-wait',
        title: 'Run waiting for the reset of the tool it halted on',
        kind: 'ready',
        marker: 'Waiting for OpenAI Codex CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer and seat-wait byline' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-seat-moved',
      title: 'Workflow · a run waiting for a seat reset whose seat moved, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-seat-moved',
        title: 'Run waiting for a seat reset whose seat moved',
        kind: 'ready',
        marker: 'type a correction or ⏎ to continue',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-seat-wait-elsewhere',
      title: 'Workflow · a run another process holds in a seat wait, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-seat-wait-elsewhere',
        title: 'Run another process holds, waiting for a seat reset',
        kind: 'ready',
        marker: 'Waiting for OpenAI Codex CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer and seat-wait byline' },
      ],
    }),
    defineScenario({
      id: 'workflow-live-seat-wait',
      title: 'Workflow · a running workflow waiting for a seat reset',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'live-seat-wait',
        title: 'Running workflow waiting for a seat reset',
        kind: 'implementation',
        marker: 'briefs passed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'activity', title: 'Implementation activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning-seat-wait',
      title: 'Workflow · planning waiting for a PLAN seat reset',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning-seat-wait',
        title: 'Planning waits for the reset of the PLAN tool',
        kind: 'planning',
        marker: 'Waiting for Claude Code',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-seat-wait',
      title: 'Workflow · the final review waiting for a REVIEW seat reset',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review-seat-wait',
        title: 'The final review waits for the reset of the REVIEW tool',
        kind: 'review',
        marker: 'Waiting for OpenAI Codex CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning-seat-retry',
      title: 'Workflow · planning retries a PLAN call after a network or server failure',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning-seat-retry',
        title: 'Planning shows the PLAN retry on the status line',
        kind: 'planning',
        marker: 'retry 2 of 10',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-seat-retry',
      title: 'Workflow · implementation retries a BUILD call after a network or server failure',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'build-seat-retry',
        title: 'Implementation shows the BUILD retry on the status line',
        kind: 'implementation',
        marker: 'retry 2 of 10',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-seat-retry',
      title: 'Workflow · the final review retries a REVIEW call after a network or server failure',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'final-review-seat-retry',
        title: 'The final review shows one trim warning and the REVIEW retry on the status line',
        kind: 'review',
        marker: 'retry 2 of 10',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-halted-chosen',
      title: 'Workflow · a halted run killed after its action was chosen',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-halted-chosen',
        title: 'Halted run at rest with its action chosen',
        kind: 'ready',
        marker: '⏎ to try again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-apply-conflict',
      title: 'Workflow · a run whose Apply halted on conflicts, at rest',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-apply-conflict',
        title: 'Apply halt at rest',
        kind: 'ready',
        marker: 'Apply found 2 conflicting files',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-typed-words',
      title: 'Workflow · words typed for a chosen Apply action, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-typed-words',
        title: 'Restore backup refuses the typed words',
        kind: 'failure',
        marker: 'takes no message',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    ...(
      [
        ['at-rest-follower', 'Watching a live run', 'Viewing live'],
        [
          'at-rest-follower-waiting',
          'Waiting for an answer in the owning terminal',
          'Waiting for an answer in another terminal',
        ],
        [
          'at-rest-follower-stale',
          'Watching the last saved activity',
          'Viewing last saved activity',
        ],
      ] as const
    ).map(([id, title, marker]) =>
      defineScenario({
        id: `workflow-${id}`,
        title: `Workflow · ${title}`,
        surface: screenSurface('workflow'),
        checkpoint: { id, title, kind: 'ready', marker },
        elements: [
          { id: 'header', title: 'Workflow header' },
          { id: 'transcript', title: 'Saved activity' },
          { id: 'composer', title: 'Workflow composer' },
        ],
      }),
    ),
    defineScenario({
      id: 'workflow-at-rest-closed-elsewhere',
      title: 'Workflow · a paused run that another process ended',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-closed-elsewhere',
        title: 'The screen follows the ended run without input',
        kind: 'failure',
        marker: 'visual-at-rest-closed-elsewhere',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-crashed-build',
      title: 'Workflow · a run whose process went away during a brief',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-crashed-build',
        title: 'The cut BUILD call reads as interrupted',
        kind: 'ready',
        marker: 'interrupted',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-failed-unsaved',
      title: 'Workflow · a failed run whose session folder took no new file',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-failed-unsaved',
        title: 'The run reads failed with the save cause',
        kind: 'ready',
        marker: 'Stopped by an error',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-plan-unsaved',
      title: 'Workflow · a plan the session folder could not save',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-plan-unsaved',
        title: 'The run reads failed with the plan.json save cause',
        kind: 'ready',
        marker: 'Stopped by an error',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-crashed-review',
      title: 'Workflow · a run whose process went away during the final review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-crashed-review',
        title: 'The cut REVIEW call reads as interrupted',
        kind: 'ready',
        marker: 'interrupted',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-crashed-apply',
      title: 'Workflow · a run whose process went away during Apply',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-crashed-apply',
        title: 'The run takes no typed words before Apply',
        kind: 'ready',
        marker: '/ for a command',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-crashed-review-check',
      title: 'Workflow · a run whose process went away during a reviewer check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-crashed-review-check',
        title: 'The reviewer check and the final review read as stopped',
        kind: 'ready',
        marker: 'Final review stopped',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-question',
      title: 'Workflow · a run parked at a question round',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-question',
        title: 'Run waiting at its questions',
        kind: 'question',
        marker: 'Unanswered · 2 questions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript and open round' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-waiting-gate',
      title: 'Workflow · a run parked at a gate',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-waiting',
        title: 'Run waiting at a gate',
        kind: 'ready',
        marker: 'Waiting at the',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-complete',
      title: 'Workflow · closed after completion',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-complete',
        title: 'Closed completed run',
        kind: 'success',
        marker: 'visual-closed-complete',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-complete-review-none',
      title: 'Workflow · closed after a run with REVIEW None',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-complete-review-none',
        title: 'Closed run with no review',
        kind: 'success',
        marker: 'visual-closed-none',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-to-apply-review-none',
      title: 'Workflow · a workspace with REVIEW None waiting to apply',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-to-apply-review-none',
        title: 'Ready to apply with no review',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-to-apply',
      title: 'Workflow · a reviewed workspace waiting to apply',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 60, rows: 12 })],
      checkpoint: {
        id: 'ready-to-apply',
        title: 'Ready to apply',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-seat-moved-auto',
      title: 'Workflow · a ready run whose BUILD seat moved to an automatic model',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'ready-seat-moved-auto',
        title: 'Ready to apply, the moved seat named by its tool',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-seat-moved-model-line',
      title: 'Workflow · a ready run whose moved BUILD seat keeps the model line beside the rail',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 100, rows: 30 })],
      checkpoint: {
        id: 'ready-seat-moved-model-line',
        title: 'Ready to apply, the whole crew named by its models',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-crew-saved',
      title: 'Workflow · a ready run after another crew was saved',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
      checkpoint: {
        id: 'ready-crew-saved',
        title: 'Ready to apply, named by the crew that built it',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-applying',
      title: 'Workflow · a ready run while its Apply writes to the checkout',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-applying',
        title: 'Apply running',
        kind: 'ready',
        marker: 'Applying to your checkout',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-applying-home-queued',
      title: 'Workflow · Esc during Apply waits for it before going home',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-applying-home-queued',
        title: 'Home queued behind Apply',
        kind: 'ready',
        marker: 'Returns home',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-applying-quit-queued',
      title: 'Workflow · Ctrl+C during Apply waits for it before quitting',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-applying-quit-queued',
        title: 'Quit queued behind Apply',
        kind: 'ready',
        marker: 'Quits when',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-applying-closed',
      title: 'Workflow · applied, while Apply still releases the run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-applying-closed',
        title: 'Run closed, Apply still releasing it',
        kind: 'success',
        marker: 'visual-closed-applied',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-applying-closed-quit-queued',
      title: 'Workflow · applied, with a quit waiting for Apply to release the run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-applying-closed-quit-queued',
        title: 'Run closed, quit queued behind Apply',
        kind: 'success',
        marker: 'visual-closed-applied',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-other-process-applying',
      title: 'Workflow · a ready run another process applies',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-other-process-applying',
        title: 'Apply running in another process',
        kind: 'ready',
        marker: 'Running in another terminal',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-at-rest-other-process-applying-clock',
      title: 'Workflow · a ready run another process applies, with its Apply clock',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'at-rest-other-process-applying-clock',
        title: 'Apply clock of another process',
        kind: 'ready',
        marker: 'Applying to your checkout',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-composer-focus',
      title: 'Workflow · a ready run with the composer focused',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-composer-focus',
        title: 'Composer holds the keyboard',
        kind: 'ready',
        marker: 'tab back to the actions',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-slash-command',
      title: 'Workflow · a slash command typed over the result menu',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-slash-command',
        title: 'Composer takes the slash command',
        kind: 'ready',
        marker: '/settings',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-typed-words',
      title: 'Workflow · a typed word and ⏎ at the result menu',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 140, rows: 40 })],
      checkpoint: {
        id: 'ready-typed-words',
        title: 'The feedback line says how to choose an action',
        kind: 'ready',
        marker: 'Ready to apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-empty-diff',
      title: 'Workflow · close a run with no changed files',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-empty-diff',
        title: 'No changes to show',
        kind: 'ready',
        marker: 'Close run',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-external-editor',
      title: 'Workflow · run diff open in an external editor',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'external-editor',
        title: 'Waiting for the editor to close',
        kind: 'ready',
        marker: 'run.patch open in cursor.',
      },
      elements: [{ id: 'activity', title: 'External editor notice' }],
    }),
    defineScenario({
      id: 'workflow-external-editor-macos',
      title: 'Workflow · run diff open in the macOS text editor',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'external-editor-macos',
        title: 'Waiting for the editor app to quit',
        kind: 'ready',
        marker: 'run.patch open in open.',
      },
      elements: [{ id: 'activity', title: 'External editor notice' }],
    }),
    defineScenario({
      id: 'workflow-external-pager',
      title: 'Workflow · run diff handed to the pager, before the pager draws over it',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'external-pager',
        title: 'Return hint the TUI writes as it hands the terminal to the pager',
        kind: 'ready',
        marker: 'Press q to return.',
      },
      elements: [{ id: 'activity', title: 'Pager return instruction' }],
    }),
    defineScenario({
      id: 'workflow-ready-override',
      title: 'Workflow · a reviewed workspace accepted as is',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-override',
        title: 'Ready to apply as is',
        kind: 'ready',
        marker: 'Ready to apply as is',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-override-confirm',
      title: 'Workflow · Apply as is asks once, with a finding written on two lines',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-override-confirm',
        title: 'Apply as is confirmation',
        kind: 'ready',
        marker: 'Apply with 2 open findings?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-red-check',
      title: 'Workflow · a reviewed workspace accepted as is with red checks',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-red-check',
        title: 'Ready to apply as is, the red checks counted first',
        kind: 'ready',
        marker: 'Ready to apply as is · 2 red checks · 2 open findings',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-red-check-confirm',
      title: 'Workflow · Apply as is asks once and names the red checks first',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-red-check-confirm',
        title: 'Apply as is confirmation with the red checks',
        kind: 'ready',
        marker: 'Apply with 2 red checks and 2 open findings?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-planner-accept-confirm',
      title: 'Workflow · Apply as is after the planner accepted a review without progress',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-planner-accept-confirm',
        title: 'Apply as is confirmation after the planner accepted the findings',
        kind: 'ready',
        marker: 'Apply with 2 open findings?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-planner-accept-long-note',
      title: 'Workflow · Apply as is with a planner note taller than the terminal',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-planner-accept-long-note',
        title: 'Apply as is confirmation after the planner accepted the findings',
        kind: 'ready',
        marker: 'Apply with 2 open findings?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-ready-planner-accept-short',
      title: 'Workflow · Apply as is confirmation in a short terminal',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready-planner-accept-short',
        title: 'Apply as is confirmation with its rows in view',
        kind: 'ready',
        marker: 'Apply as is',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
      viewports: [
        viewport({ cols: 80, rows: 14 }),
        viewport({ cols: 80, rows: 12 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 60, rows: 12 }),
      ],
    }),
    defineScenario({
      id: 'workflow-closed-applied',
      title: 'Workflow · applied to the checkout',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-applied',
        title: 'Applied run',
        kind: 'success',
        marker: 'visual-closed-applied',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-pre-existing',
      title: 'Workflow · closed after a review that saw a pre-existing red',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-pre-existing',
        title: 'The closed ledger names the reviewer check red at the run base too',
        kind: 'success',
        marker: 'visual-closed-pre-existing',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-summary',
      title: 'Workflow · a long applied run as a summary',
      surface: screenSurface('workflow'),
      // At 80x16 the summary keeps its Crew row one row above the boundary that drops it.
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 80, rows: 16 })],
      checkpoint: [
        {
          id: 'closed-summary',
          title: 'The summary closes the transcript: one row per stage and three of 65 files',
          kind: 'success',
          marker: 'visual-closed-summary',
        },
        {
          id: 'closed-summary-expanded',
          title: 'The whole record opened with ctrl+o: every brief, note and file',
          kind: 'success',
          marker: 'collapse',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Transcript and closed run summary' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-fix-cycle',
      title: 'Workflow · closed after failed reviews and two fix cycles',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-fix-cycle',
        title: 'The closed summary counts the reviews that failed before the review of record',
        kind: 'success',
        marker: 'visual-closed-fix-cycle',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-set-aside',
      title: 'Workflow · closed after a review that set a red check aside',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-set-aside',
        title: 'The closed ledger names the red check the review set aside, with its reason',
        kind: 'success',
        marker: 'visual-closed-set-aside',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-undone',
      title: 'Workflow · Apply undone',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-undone',
        title: 'Apply undone',
        kind: 'success',
        marker: 'Apply undone',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-undo-conflicts',
      title: 'Workflow · Apply undone with later edits kept',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-undo-conflicts',
        title: 'Undo conflicts kept',
        kind: 'success',
        marker: 'visual-closed-undo-conflicts',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-discarded',
      title: 'Workflow · discarded with its changes in run.patch',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-discarded',
        title: 'Discarded run',
        kind: 'failure',
        marker: 'visual-closed-discarded',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-rejected',
      title: 'Workflow · a checkout run rejected in part, then closed by a second reject',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-rejected',
        title: 'Each reject is on record, and the closed run claims no run.patch',
        kind: 'failure',
        marker: 'visual-closed-rejected',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reject rows and closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-complete-needs-attention',
      title: 'Workflow · closed and needing attention',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-needs-attention',
        title: 'Closed run needing attention',
        kind: 'success',
        marker: 'visual-closed-needs-attention',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-planner-accept',
      title: 'Workflow · closed after the planner accepted the open findings',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-planner-accept',
        title: "The closed ledger names the accept and the planner's note under the review",
        kind: 'success',
        marker: 'visual-closed-planner-accept',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-red-check-accept',
      title: 'Workflow · closed after you accepted a run with a red check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-red-check-accept',
        title: 'The closed ledger names the accept and its red check under the review',
        kind: 'success',
        marker: 'visual-closed-red-check-accept',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-decided-skip',
      title: 'Workflow · closed after the run skipped a brief the planner could not do',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-decided-skip',
        title:
          "The closed summary counts the skipped brief, the transcript names the planner's reason",
        kind: 'success',
        marker: 'visual-closed-decided-skip',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended',
      title: 'Workflow · ended by the user',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'closed-ended',
        title: 'Ended run',
        kind: 'failure',
        marker: 'visual-closed-ended',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Transcript and closed run summary' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended-empty',
      title: 'Workflow · ended without changes',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended-empty',
        title: 'Ended run without a patch',
        kind: 'failure',
        marker: 'visual-closed-ended-empty',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended-workspace',
      title: 'Workflow · a worktree run ended inside a brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended-workspace',
        title: 'Ended mid-brief with its changes in run.patch',
        kind: 'failure',
        marker: 'visual-closed-ended-workspace',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Stop notices and closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended-moved-workspace',
      title: 'Workflow · a worktree run ended after the project folder moved',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended-moved-workspace',
        title: 'Ended with its foreign workspace kept and its changes in run.patch',
        kind: 'failure',
        marker: 'visual-closed-ended-moved-workspace',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Stop notices and closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-queued',
      title: 'Workflow · ended with a pending BUILD message',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended',
        title: 'Ended run with pending-message history',
        kind: 'failure',
        marker: 'visual-closed-queued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Pending-message history and closed run ledger' },
        { id: 'composer', title: 'Closed run composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended-review',
      title: 'Workflow · ended after a failed review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended-review',
        title: 'Ended failed review',
        kind: 'failure',
        marker: 'visual-ended-review',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-review-no-verdict',
      title: 'Workflow · ended after a final review that returned no verdict',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-review-no-verdict',
        title: 'Ended review without a verdict',
        kind: 'failure',
        marker: 'visual-closed-review-no-verdict',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-ended-review-workspace',
      title: 'Workflow · a worktree run ended after a failed review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-ended-review-workspace',
        title: 'Ended failed review with its result in run.patch',
        kind: 'failure',
        marker: 'visual-ended-review-workspace',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-seat-moved',
      title: 'Workflow · closed after the build seat moved tools',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-seat-moved',
        title: 'Closed run whose build seat moved',
        kind: 'success',
        marker: 'visual-closed-seat-moved',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-closed-mixed-workers',
      title: 'Workflow · closed after briefs used mixed workers',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'closed-mixed-workers',
        title: 'Closed run with mixed workers',
        kind: 'success',
        marker: 'visual-closed-mixed-workers',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Closed run ledger' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-rail-click-first-build',
      title: 'Workflow · first brief after clicking Build',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 120, rows: 24 })],
      checkpoint: {
        id: 'rail-click-first-build',
        title: 'First Build brief',
        kind: 'ready',
        marker: FIRST_RAIL_BRIEF,
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'First Build brief' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-replayed-history',
      title: 'Workflow · history replayed from the run log',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'replayed',
        title: 'Replayed run history',
        kind: 'ready',
        marker: 'Stopped at',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-gates-approved',
      title: 'Workflow · gates approved, replayed from the run log',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'gates-approved',
        title: 'Replayed run past its approved gates',
        kind: 'ready',
        marker: 'T002',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-gate-stopped',
      title: 'Workflow · stopped at a gate, replayed from the run log',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'gate-stopped',
        title: 'Run stopped while a gate was open',
        kind: 'ready',
        marker: 'Stopped at the plan',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-retained-workspace',
      title: 'Workflow · kept workspace notice',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'retained-workspace',
        title: 'Kept run workspace notice',
        kind: 'failure',
        marker: 'Workspace kept',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Workspace notice' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-moved-project-run',
      title: 'Workflow · a run continued after its project folder moved',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'moved-project-run',
        title: 'The folder the run started in, and what to do',
        kind: 'failure',
        marker: 'This run started in',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Moved project error' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-project-gone-at-rest',
      title: 'Workflow · a run at rest whose project folder moved away under the screen',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'project-gone-at-rest',
        title: 'The transcript stays, and the footer says that the project folder is gone',
        kind: 'failure',
        marker: 'The project folder',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Moved project error' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-project-gone-draft',
      title: 'Workflow · a draft typed on a run at rest whose project folder moved away',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'project-gone-draft',
        title: 'The draft warning names the project folder that is gone',
        kind: 'failure',
        marker: 'Draft not saved',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Draft warning' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-moved-project-skip',
      title: 'Workflow · Skip brief refused at a halt after the project folder moved',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'moved-project-skip',
        title: 'The notice names the original folder, and the panel offers End run',
        kind: 'failure',
        marker: 'This run started in',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Workflow transcript' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-cli-stop-continued',
      title: 'Workflow · a brief continued after a stop cut its CLI call',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 120, rows: 60 })],
      checkpoint: {
        id: 'cli-stop-continued',
        title: 'The cut calls read as stops, the brief carries the live mark',
        kind: 'implementation',
        marker: 'Run continued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Stopped calls and continuation' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-failure',
      title: 'Workflow · failure and cancellation',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'failure',
        title: 'Terminal failure and cancellation',
        kind: 'failure',
        marker: 'Synthetic runner failure: bounded fixture',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Failure transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-usage-limit',
      title: 'Workflow · quota halt and seat swap',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery',
        title: 'Usage-limit recovery menu',
        kind: 'question',
        marker: 'Change BUILD tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-usage-limit-seat-saved',
      title: 'Workflow · BUILD saved to another tool while its quota halt waits',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery',
        title: 'The reset clock stays in the halt title, off the saved seat',
        kind: 'question',
        marker: 'Change BUILD tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-empty-enter',
      title: 'Workflow · empty Enter in the composer at a halt',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-empty-enter',
        title: 'The feedback line names what the composer takes',
        kind: 'question',
        marker: 'Change BUILD tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // A typed word names no action: the ⏎ after it takes no row and says how to choose one.
    defineScenario({
      id: 'workflow-recovery-typed-words',
      title: 'Workflow · a typed word and ⏎ at a halt',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 140, rows: 40 })],
      checkpoint: {
        id: 'recovery-typed-words',
        title: 'The feedback line says how to choose an action',
        kind: 'question',
        marker: 'Change BUILD tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-balance-spent',
      title: 'Workflow · a spent balance on BUILD',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 200, rows: 50 })],
      checkpoint: {
        id: 'recovery',
        title: 'Balance recovery menu',
        kind: 'question',
        marker: 'Seat down · Balance spent on deepseek (OpenCode CLI)',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-cursor-refusal',
      title: 'Workflow · Cursor refuses the BUILD model on the account',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery',
        title: 'Cursor account refusal recovery menu',
        kind: 'question',
        marker: 'Seat down · Access refused by',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-build-retry-signed-out',
      title: 'Workflow · BUILD signs out during a retry',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery',
        title: 'BUILD sign-out recovery menu',
        kind: 'question',
        marker: 'Seat down · Signed out of Claude Code CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-build-retry-approval-denied',
      title: 'Workflow · protected write denied during a BUILD retry',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-short',
        title: 'Approval denial recovery menu',
        kind: 'question',
        marker: 'Try again',
      },
      elements: [{ id: 'question-panel', title: 'Recovery menu panel' }],
    }),
    defineScenario({
      id: 'workflow-recovery-route-signed-out',
      title: 'Workflow · a BUILD route with no credential',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery',
        title: 'Signed-out route recovery menu',
        kind: 'question',
        marker: 'Seat down · OpenCode CLI has no credential',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    ...[
      {
        id: 'workflow-recovery-model-not-listed',
        title: 'Workflow · a BUILD model the tool does not list',
        checkpointId: 'recovery',
        marker: 'Seat down · Model not listed by OpenCode CLI',
      },
      {
        id: 'workflow-recovery-model-refused',
        title: 'Workflow · a BUILD model refused with no credential listing read',
        checkpointId: 'recovery',
        marker: 'Seat down · Model refused by OpenCode CLI',
      },
      {
        id: 'workflow-recovery-review-model-not-listed',
        title: 'Workflow · a REVIEW model the tool does not list, with no other tool',
        checkpointId: 'recovery-model-pick',
        marker: 'Seat down · Model not listed by OpenCode CLI',
      },
    ].map(({ id, title, checkpointId, marker }) =>
      defineScenario({
        id,
        title,
        surface: screenSurface('workflow'),
        viewports: WIDE_VIEWPORTS,
        checkpoint: {
          id: checkpointId,
          title: 'Model refusal recovery menu',
          kind: 'question',
          marker,
        },
        elements: [
          { id: 'header', title: 'Workflow header' },
          { id: 'question-panel', title: 'Recovery menu panel' },
          { id: 'composer', title: 'Workflow composer' },
        ],
      }),
    ),
    ...[
      {
        id: 'workflow-recovery-no-fallback',
        title: 'Workflow · BUILD halt with no fallback',
        checkpoint: 'recovery-no-fallback',
      },
      {
        id: 'workflow-recovery-fallback-used',
        title: 'Workflow · BUILD fallback already used in this run',
        checkpoint: 'recovery-fallback-used',
      },
      {
        id: 'workflow-recovery-fallback-not-installed',
        title: 'Workflow · BUILD fallback tool is not installed',
        checkpoint: 'recovery-fallback-not-installed',
      },
    ].map((input) =>
      defineScenario({
        id: input.id,
        title: input.title,
        surface: screenSurface('workflow'),
        viewports:
          input.id === 'workflow-recovery-fallback-used' ? WIDE_VIEWPORTS : REQUIRED_VIEWPORTS,
        checkpoint: {
          id: input.checkpoint,
          title: input.title,
          kind: 'question',
          marker: 'Change BUILD tool',
        },
        elements: [
          { id: 'header', title: 'Workflow header' },
          { id: 'question-panel', title: 'Recovery menu panel' },
          { id: 'composer', title: 'Workflow composer' },
        ],
      }),
    ),
    ...haltDiagnostics.map(({ id }) =>
      defineScenario({
        id: `workflow-recovery-sign-in-${id}`,
        title: `Workflow · sign-in halt with a ${id} diagnostic`,
        surface: screenSurface('workflow'),
        checkpoint: {
          id: 'recovery-sign-in',
          title: 'Sign-in recovery menu',
          kind: 'question',
          marker: 'Try again',
        },
        elements: [{ id: 'question-panel', title: 'Recovery menu panel' }],
      }),
    ),
    defineScenario({
      id: 'workflow-recovery-plan-seat',
      title: 'Workflow · quota halt on the plan seat',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery-plan',
        title: 'Plan-seat usage-limit recovery menu',
        kind: 'question',
        marker: 'Change PLAN tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-checks',
      title: 'Workflow · a plan that still fails its checks after one repair',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-checks',
        title: 'Plan checks halt recovery menu',
        kind: 'question',
        marker: 'Send a correction',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-questions',
      title: 'Workflow · a planner that still asks questions after two rounds',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-questions',
        title: 'Plan questions halt recovery menu',
        kind: 'question',
        marker: 'Send a correction',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-seat',
      title: 'Workflow · quota halt on the review seat',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-review',
        title: 'Review-seat usage-limit recovery menu',
        kind: 'question',
        marker: 'Change REVIEW tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-input-too-large',
      title: "Workflow · PLAN refused a brief's consult as too long",
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery-plan-input-too-large',
        title: 'Planner input refusal recovery menu',
        kind: 'question',
        marker: 'Change PLAN tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-output-limit',
      title: 'Workflow · PLAN answer cut at the output token limit',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery-plan-output-limit',
        title: 'Planner output-token limit recovery menu',
        kind: 'question',
        marker: 'output token limit',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // The same halt while a plan correction waits: the last detail says that it goes again.
    defineScenario({
      id: 'workflow-recovery-plan-correction-again',
      title: 'Workflow · PLAN halt while a plan correction waits',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-correction-again',
        title: 'Planner halt that names the stored plan correction',
        kind: 'question',
        marker: 'Your plan correction goes again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // A long third round of questions while a plan correction waits: no question is cut without
    // a mark, and the line of the correction stays.
    defineScenario({
      id: 'workflow-recovery-plan-questions-long',
      title: 'Workflow · a long third round of planner questions while a plan correction waits',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-questions-long',
        title: 'Plan questions halt with 8 questions and the stored plan correction',
        kind: 'question',
        marker: 'Which store keeps the greeting?',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-hint-seat',
      title: "Workflow · quota halt on a brief's hint",
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-hint',
        title: 'Hint usage-limit recovery menu',
        kind: 'question',
        marker: 'Change PLAN tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-swapped',
      title: 'Workflow · plan seat moved to another tool',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-swapped',
        title: 'Plan-seat swap in the transcript',
        kind: 'planning',
        marker: 'continued',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Recovery transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-seat-switched',
      title: 'Workflow · BUILD seat moved automatically to its fallback',
      surface: screenSurface('workflow'),
      viewports: [
        ...WIDE_VIEWPORTS,
        viewport({ cols: 64, rows: 20 }),
        viewport({ cols: 56, rows: 18 }),
      ],
      checkpoint: [
        {
          id: 'seat-switched',
          title: 'Seat switch row in the transcript',
          kind: 'implementation',
          marker: 'BUILD  OpenCode CLI',
        },
        {
          id: 'seat-switched-expanded-recovery',
          title: 'Recovery details expanded with ctrl+d',
          kind: 'implementation',
          marker: 'ctrl+d to collapse',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-consult-quota-fallback',
      title: 'Workflow · PLAN seat moved automatically to its fallback after a consult usage limit',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: [
        {
          id: 'consult-quota-fallback',
          title: 'The consult usage limit folded into one Recovery row',
          kind: 'implementation',
          marker: 'Recovery  Usage limit on Google Antigravity CLI',
        },
        {
          id: 'consult-quota-fallback-expanded-recovery',
          title: 'Recovery details expanded with ctrl+d',
          kind: 'implementation',
          marker: 'ctrl+d to collapse',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Consult transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-seat-crew-changed',
      title: 'Workflow · BUILD seat changed in the crew before a continue',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'seat-crew-changed',
        title: 'Crew change row in the transcript',
        kind: 'implementation',
        marker: 'crew changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    // BUILD and REVIEW moved in the crew, REVIEW to a tool that cannot see images, with a render check.
    defineScenario({
      id: 'workflow-seat-review-no-image',
      title: 'Workflow · REVIEW seat changed in the crew to a tool that cannot see the renders',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'seat-review-no-image',
        title: 'Crew change row and the review seat note',
        kind: 'implementation',
        marker: 'cannot see images',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-spent-b2-replay',
      title: 'Workflow · historical spent-balance smoke replay',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 200, rows: 50 }), viewport({ cols: 60, rows: 18 })],
      checkpoint: [
        {
          id: 'spent-b2-replay',
          title: 'Both historical briefs completed after the automatic switch',
          kind: 'implementation',
          marker: 'Recovery  Balance spent on OpenCode CLI',
        },
        {
          id: 'spent-b2-replay-t001-activity',
          title: 'T001 activity and disclosure',
          kind: 'implementation',
          marker: 'BUILD activity  5 updates',
        },
        {
          id: 'spent-b2-replay-t001-completion',
          title: 'T001 completion source and test files',
          kind: 'implementation',
          marker: 'src/text.js · test/text.test.js',
        },
        {
          id: 'spent-b2-replay-t002-activity',
          title: 'T002 activity and disclosure',
          kind: 'implementation',
          marker: 'BUILD activity  4 updates',
        },
        {
          id: 'spent-b2-replay-t002-completion',
          title: 'T002 completion source and test files',
          kind: 'implementation',
          marker: 'src/preview.js · test/preview.test.js',
        },
      ],
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-seat-switched-manual',
      title: 'Workflow · BUILD seat changed manually',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'seat-switched-manual',
        title: 'Manual seat switch row in the transcript',
        kind: 'implementation',
        marker: 'BUILD  OpenCode CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-seat-switched-balance',
      title: 'Workflow · spent balance switches BUILD to the same-name fallback',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'seat-switched-balance',
        title: 'Automatic balance switch and restarted brief',
        kind: 'implementation',
        marker: 'BUILD  OpenCode CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-activity',
      title: 'Workflow · plan activity beside the seat that ran it',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 220, rows: 45 })],
      checkpoint: {
        id: 'plan-activity',
        title: 'Plan activity batch',
        kind: 'planning',
        marker: 'PLAN activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'activity', title: 'Plan activity block' },
        { id: 'sidebar', title: 'Workflow sidebar' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-short',
      title: 'Workflow · halt menu with four actions in a short terminal',
      surface: screenSurface('workflow'),
      viewports: [
        viewport({ cols: 80, rows: 15 }),
        viewport({ cols: 80, rows: 13 }),
        viewport({ cols: 80, rows: 11 }),
        viewport({ cols: 80, rows: 10 }),
        viewport({ cols: 80, rows: 8 }),
        viewport({ cols: 80, rows: 7 }),
        viewport({ cols: 60, rows: 11 }),
      ],
      checkpoint: [
        {
          id: 'recovery-short',
          title: 'Halt menu with the marked row in view',
          kind: 'question',
          marker: 'Try again',
        },
        {
          id: 'recovery-short-skip-brief',
          title: 'Halt menu with Skip brief selected',
          kind: 'question',
          marker: 'Skip brief',
        },
      ],
      elements: [{ id: 'header', title: 'Workflow header' }],
    }),
    defineScenario({
      id: 'workflow-recovery-retry-exhausted',
      title: 'Workflow · a brief that could not be landed',
      surface: screenSurface('workflow'),
      viewports: [
        ...REQUIRED_VIEWPORTS,
        viewport({ cols: 140, rows: 16 }),
        viewport({ cols: 140, rows: 14 }),
        viewport({ cols: 140, rows: 12 }),
      ],
      checkpoint: {
        id: 'retry-exhausted',
        title: 'Retry-exhausted recovery menu',
        kind: 'question',
        // At 60x18 the panel keeps the headline, the Task row and a mark that counts the cut lines.
        marker: 'Needs you · T901 failed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-unanswered-question',
      title: "Workflow · a planner's question nobody answered",
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'unanswered-question',
        title: 'Recovery menu that shows the unanswered question',
        kind: 'question',
        marker: 'Needs you · T901 needs your answer',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-long-question',
      title: 'Workflow · a panel too short for a long question keeps the whole question',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 100, rows: 20 })],
      checkpoint: {
        id: 'long-question',
        title: 'Recovery menu that keeps the whole question',
        kind: 'question',
        marker: 'Question: Projection',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-long-question-draft',
      title: 'Workflow · a long question above a two-row draft',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 60, rows: 18 })],
      checkpoint: {
        id: 'long-question-draft',
        title: 'Recovery menu with the whole question over a two-row draft',
        kind: 'question',
        marker: 'Question: Projection',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-masked-question',
      title: 'Workflow · a short panel keeps the whole question with a masked value',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'masked-question',
        title: 'Recovery menu that keeps a question with a masked value',
        kind: 'question',
        marker: 'Question: Deploy needs',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-open-quote',
      title: 'Workflow · a question with an open quote stays on the panel',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'open-quote',
        title: 'Recovery menu that keeps a question with an open quote',
        kind: 'question',
        marker: 'Question: The docs say',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-open-quote-title',
      title: 'Workflow · a task title with an open quote leaves the question on the panel',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'open-quote-title',
        title: 'Recovery menu that keeps the question under a task title with an open quote',
        kind: 'question',
        marker: 'Question: Should activity.ts',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-cannot',
      title: 'Workflow · the planner says a brief cannot be done',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'cannot',
        title: "Recovery menu that shows the planner's reason",
        kind: 'question',
        marker: 'Needs you · T901: the planner says it cannot be done',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-many-files',
      title: 'Workflow · a halt on a brief with many long paths',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'many-files',
        title: 'Retry-exhausted menu whose Files row keeps one row',
        kind: 'question',
        marker: 'Needs you · T901 failed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-slash-draft',
      title: 'Workflow · a slash command typed beside the recovery menu',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-slash-draft',
        title: 'Recovery menu legend over a command draft',
        kind: 'question',
        marker: 'Needs you · T901 failed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-steer-refused',
      title: 'Workflow · a /steer line refused at a halt that takes no typed correction',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-steer-refused',
        title: 'The reason, with the whole /steer line back in the composer',
        kind: 'failure',
        marker: 'This halt takes no typed correction',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-command-image-refused',
      title: 'Workflow · a command line that holds an image',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'command-image-refused',
        title: 'The reason, with the command line and its image kept',
        kind: 'failure',
        marker: 'A command sends no image',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-slash-list',
      title: 'Workflow · the command list opened beside the recovery menu',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-slash-list',
        title: 'Command list over the recovery menu',
        kind: 'question',
        marker: 'tab fill',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-context-window',
      title: 'Workflow · a review request is larger than the context window',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-context-window',
        title: 'The halt shows how much context the call needs',
        kind: 'question',
        marker: 'The call needs 412,096 tokens',
      },
      elements: [{ id: 'question-panel', title: 'Recovery panel' }],
    }),
    defineScenario({
      id: 'workflow-review-fix-question',
      title: 'Workflow · choose whether to start another fix round',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-fix-question',
        title: 'Review fix round decision',
        kind: 'question',
        marker: 'One more fix round',
      },
      elements: [{ id: 'question-panel', title: 'Review fix round decision' }],
    }),
    defineScenario({
      id: 'workflow-recovery-review-failed',
      title: 'Workflow · a checkout final review that failed after its repair cycles',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-failed',
        title: 'Review-failed recovery menu',
        kind: 'question',
        marker: 'Review again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-failed-review-none',
      title: 'Workflow · a failed final review after a move to REVIEW None',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-failed-review-none',
        title: 'Review-failed recovery menu with REVIEW None',
        kind: 'question',
        marker: 'Continue',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-fix-again',
      title: 'Workflow · a failed final review answered with Review again and a note',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-fix-again',
        title: 'Review again and its note in the transcript',
        kind: 'review',
        marker: 'Review again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Review transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-apply-conflict',
      title: 'Workflow · a run continued onto its Apply halt',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'recovery-apply-conflict',
        title: 'Apply-conflict recovery menu',
        kind: 'question',
        marker: 'Files docs/readme.md',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-apply-conflict-sentence',
      title: 'Workflow · a sentence typed as the answer to an Apply halt',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-apply-conflict-sentence',
        title: 'The refusal, with the sentence back in the composer',
        kind: 'failure',
        marker: 'This halt takes no typed correction',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-resumed-apply-partial',
      title: 'Workflow · Apply stopped part way after the run resumed into it',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-resumed-apply-partial',
        title: 'Apply-partial recovery menu after the resume',
        kind: 'question',
        marker: 'Re-run Apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-build-prompt-too-large',
      title: 'Workflow · a BUILD prompt larger than the tool takes',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-build-prompt-too-large',
        title: 'BUILD prompt limit recovery menu',
        kind: 'question',
        marker: 'Change BUILD tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-apply-partial-words',
      title: 'Workflow · an Apply halt with typed words in the composer',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 30 })],
      checkpoint: {
        id: 'recovery-apply-partial-words',
        title: 'Apply-partial recovery menu with typed words in the composer',
        kind: 'question',
        marker: 'takes no message',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-contract',
      title: 'Workflow · a final review contract halt with two errors',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 30 })],
      checkpoint: {
        id: 'recovery-review-contract',
        title: 'Review contract halt with multiple errors',
        kind: 'question',
        marker: 'Seat down · The reviewer seat',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Workflow transcript' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-prompt-too-large',
      title: 'Workflow · a final review prompt larger than the review tool takes',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-review-prompt-too-large',
        title: 'Review input limit recovery menu',
        kind: 'question',
        marker: 'Change REVIEW tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-unverified',
      title: 'Workflow · a final review that left criteria unverified',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-unverified',
        title: 'Review-unverified recovery menu',
        kind: 'question',
        marker: 'Review again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-no-image',
      title: 'Workflow · a final review that failed only on renders its seat could not see',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-no-image',
        title: 'Review-seat-without-images recovery menu',
        kind: 'question',
        marker: 'Try again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-question',
      title: 'Workflow · a final review question nobody answered',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-question',
        title: 'Review-question recovery menu',
        kind: 'question',
        marker: 'Decide for me',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-red-check',
      title: 'Workflow · a final review that fails on a red reviewer check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-red-check',
        title: 'Review-failed recovery menu with Accept as is beside a red check',
        kind: 'question',
        marker: 'Accept as is',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-task-review-no-progress',
      title: 'Workflow · a task review stuck on the same blockers that the planner cannot fix',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'task-review-no-progress',
        title: 'Task-review no-progress recovery menu',
        kind: 'question',
        marker: 'Review again',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-checks-missing-program',
      title: 'Workflow · a check that cannot run because a program is missing',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-checks-missing-program',
        title: 'Required-checks recovery menu that says to install the program',
        kind: 'question',
        marker: 'Install what is missing',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-checks-unrunnable',
      title: 'Workflow · a check that cannot run because a setting is missing',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-checks-unrunnable',
        title: 'Required-checks recovery menu that says to fix the named cause',
        kind: 'question',
        marker: 'Fix the cause below',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-none-in-place',
      title: 'Workflow · a final-review halt in place that moved to REVIEW None',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-review-none-in-place',
        title: 'The rail of a run in place with REVIEW None, with no Apply stage',
        kind: 'question',
        marker: 'Fix the cause below',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-left-isolation',
      title: 'Workflow · an implementer that left its isolation directory',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'left-isolation',
        title: 'Left-isolation recovery menu',
        kind: 'question',
        marker: 'Seat down · T901 left the isolation directory',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-left-isolation-in-place',
      title: 'Workflow · an implementer that wrote outside your checkout',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'left-isolation',
        title: 'Checkout mode left-isolation recovery menu',
        kind: 'question',
        marker: 'Seat down · T901 wrote outside your checkout',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-checkout-changed',
      title: 'Workflow · a checkout whose git state changed during an implementer call',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'checkout-changed',
        title: 'Checkout-changed recovery menu',
        kind: 'question',
        marker: 'Needs you · Repository changed under T901',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-timeout',
      title: 'Workflow · a PLAN call past its timeout',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-timeout',
        title: 'Plan-seat timeout recovery menu',
        kind: 'question',
        marker: 'Change PLAN tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-claude-planner-mutation',
      title: 'Workflow · Claude Code changed a project file during planning',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'claude-planner-mutation',
        title: 'Planning stopped after a file change',
        kind: 'question',
        marker: 'Change PLAN tool',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-plan-runner-check-failed',
      title: 'Workflow · a PLAN tool that changed during the run and failed its new check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-plan-runner-check-failed',
        title: 'Plan-seat changed-tool check recovery menu',
        kind: 'question',
        marker: 'Seat down · OpenAI Codex CLI changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-review-runner-check-failed-drift',
      title: 'Workflow · a REVIEW tool that changed again after its new check passed',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-review-runner-check-failed-drift',
        title: 'Review-seat second-change check recovery menu',
        kind: 'question',
        marker: 'Seat down · OpenAI Codex CLI changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-repeated-timeout',
      title: 'Workflow · a BUILD seat that timed out twice on one brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'repeated-timeout',
        title: 'Repeated-timeout recovery menu',
        kind: 'question',
        marker: 'Seat down · Two timeouts in a row',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-runner-check-failed',
      title: 'Workflow · a BUILD tool that changed during the run and failed its new check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'runner-check-failed',
        title: 'Changed-tool check recovery menu',
        kind: 'question',
        marker: 'Seat down · Google Antigravity CLI changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-runner-check-failed-drift',
      title: 'Workflow · a BUILD tool that changed again after its new check passed',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'runner-check-failed-drift',
        title: 'Second-change check recovery menu',
        kind: 'question',
        marker: 'Seat down · Google Antigravity CLI changed',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-resolved-retry',
      title: 'Workflow · a checkout halt resolved with Try again',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-resolved-retry',
        title: 'Halt and Try again folded above the retry',
        kind: 'implementation',
        marker: 'back to pending',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-resolved-skip',
      title: 'Workflow · a checkout consult halt on the last brief resolved with Skip brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-resolved-skip',
        title: 'Skip brief outcome followed by the partial restore warning',
        kind: 'implementation',
        marker: 'Skip brief',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-resolved-dependency-skip',
      title: 'Workflow · a dependency halt after a skipped brief resolved with Skip brief',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-resolved-dependency-skip',
        title:
          'Dependency halt and Skip brief folded into one Recovery row under the skipped brief',
        kind: 'implementation',
        marker: 'Dependency blocked',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-recovery-resolved-apply-retry',
      title: 'Workflow · an Apply halt resolved with Re-run Apply',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'recovery-resolved-apply-retry',
        title: 'Apply halt and Re-run Apply folded into one Recovery row',
        kind: 'implementation',
        marker: 'Re-run Apply',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    // The Re-run Apply above, while it writes: live, in the process that drives the run.
    defineScenario({
      id: 'workflow-live-applying',
      title: 'Workflow · a live Re-run Apply while it writes to the checkout',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'live-applying',
        title: 'Live Apply running',
        kind: 'implementation',
        marker: 'Applying to your checkout',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-live-applying-home-queued',
      title: 'Workflow · Esc during a live Apply waits for it before going home',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'live-applying-home-queued',
        title: 'Home queued behind a live Apply',
        kind: 'implementation',
        marker: 'Returns home',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // The same halt read back later: the transcript rows the halt wrote and the byline naming it.
    defineScenario({
      id: 'workflow-at-rest-left-isolation',
      title: 'Workflow · a run halted outside its isolation directory, at rest',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'at-rest-left-isolation',
        title: 'Left-isolation halt at rest',
        kind: 'ready',
        marker: 'Seat down',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Replayed transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-api-context-insufficient',
      title: 'Workflow · a packet the plan seat was never given',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'api-context',
        title: 'Insufficient-context recovery menu',
        kind: 'question',
        marker: 'Nothing was sent to PLAN',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-context-insufficient',
      title: 'Workflow · review context recovery',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-context',
        title: 'The review seat needs more context',
        kind: 'question',
        marker: 'Nothing was sent to REVIEW',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-call-failed',
      title: 'Workflow · review call recovery',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-call-failed',
        title: 'A review timeout offers Try again without a seat remedy',
        kind: 'question',
        marker: 'Review call timed out',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-task-review-call-failed',
      title: 'Workflow · a task review call that reached no verdict',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'task-review-call-failed',
        title: 'A failed task review call names that review and offers Try again',
        kind: 'question',
        marker: 'Review T901 reached no verdict',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'question-panel', title: 'Recovery menu panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    // Re-entering a run at rest: the run keeps the screen and its byline row states the check.
    defineScenario({
      id: 'workflow-continuing',
      title: 'Workflow · checking tools to continue a run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Check running beside the composer',
        kind: 'ready',
        marker: 'Checking tools',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-continuing-slow',
      title: 'Workflow · a tool check past ten seconds while continuing a run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Slow sign-in named on the byline',
        kind: 'ready',
        marker: 'OpenCode CLI sign-in 12s',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-continuing-slow-provider',
      title: 'Workflow · an API provider model list past ten seconds while continuing a run',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list named by its provider on the byline',
        kind: 'ready',
        marker: 'Ollama model list 12s',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-continuing-slow-long',
      title: 'Workflow · a slow tool check with a long name on a narrow terminal',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list shortened, esc cancel kept',
        kind: 'ready',
        marker: 'esc cancel',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
      viewports: [
        viewport({ cols: 60, rows: 18 }),
        viewport({ cols: 68, rows: 20 }),
        viewport({ cols: 80, rows: 24 }),
        viewport({ cols: 120, rows: 40 }),
      ],
    }),
    defineScenario({
      id: 'workflow-continue-repo-runner-blocked',
      title: 'Workflow · a continue blocked by a repo-local runner',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'failure',
        title: 'Repo-local planner needs the grant',
        kind: 'failure',
        marker: 'PLAN could not start',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    defineScenario({
      id: 'workflow-continue-isolation-blocked',
      title: 'Workflow · preparation blocked by workspace links',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'failure',
        title: 'Isolation choices are visible',
        kind: 'failure',
        marker: 'alt+w',
      },
      elements: [{ id: 'preparation-notice', title: 'Preparation notice above the composer' }],
    }),
    defineScenario({
      id: 'workflow-continue-runner-trust',
      title: 'Workflow · a continue waiting on the runner trust panel',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review',
        title: 'Runner trust panel',
        kind: 'review',
        marker: 'Trust and run a configured runner:',
      },
      elements: [{ id: 'preparation-panel', title: 'Runner trust panel' }],
    }),
    ...[
      { id: 'workflow-command-argument', title: 'Command argument completion' },
      { id: 'workflow-copy-target-completion', title: 'Copy target completion' },
    ].map(({ id, title }) =>
      defineScenario({
        id,
        title: `Workflow · ${title.toLowerCase()}`,
        surface: screenSurface('workflow'),
        checkpoint: { id: 'ready', title, kind: 'ready', marker: '/copy' },
        elements: [
          { id: 'composer', title: 'Workflow composer' },
          { id: 'completion', title: `${title} menu` },
        ],
      }),
    ),
    defineScenario({
      id: 'workflow-removed-command',
      title: 'Workflow · a removed command points at its replacement',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Removed command answered',
        kind: 'ready',
        marker: 'was removed',
      },
      elements: [{ id: 'composer', title: 'Workflow composer' }],
    }),
    defineScenario({
      id: 'workflow-planning-claude-frames',
      title: 'Workflow · a Claude Code plan call and its system frames',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planning-claude-frames',
        title: 'Plan activity after the system frames',
        kind: 'planning',
        marker: 'src/engine/streaming/parse-stream-json.ts',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'activity', title: 'Plan activity block' },
      ],
    }),
    // A table cell and an indented code line each hold a path that the wrap cuts: no piece links.
    defineScenario({
      id: 'workflow-planning-cut-paths',
      title: 'Workflow · plan narration with a path cut in a table cell and in a code line',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 60, rows: 18 })],
      checkpoint: {
        id: 'planning-cut-paths',
        title: 'Cut paths in a table cell and an indented code line',
        kind: 'planning',
        marker: 'npx vitest run',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-planner-session-expired',
      title:
        'Workflow · a planner thread that expired, asked again on a fresh one with no row of its own',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'planner-session-expired',
        title: 'Expired thread asked again on a fresh session',
        kind: 'planning',
        marker: 'Reading the export module',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-usage-limit',
      title: 'Workflow · a planning call past 75 percent of its weekly usage',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'plan-usage-limit',
        title: 'Usage warning shown once in the planning transcript',
        kind: 'planning',
        marker: "You've used 75%",
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
        { id: 'activity', title: 'Plan activity block' },
      ],
    }),
    defineScenario({
      id: 'workflow-output-limit-warning',
      title: 'Workflow · a planning call reads a tool output over the record limit',
      surface: screenSurface('workflow'),
      viewports: [viewport({ cols: 120, rows: 40 }), viewport({ cols: 160, rows: 45 })],
      checkpoint: {
        id: 'output-limit-warning',
        title: 'The Read row shows and the limit note stays off the screen',
        kind: 'planning',
        marker: 'docs/ARCHITECTURE.md',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Planning transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-silent',
      title: 'Workflow · a silent seat mid-brief, on a stream that reports tools when done',
      surface: screenSurface('workflow'),
      viewports: [...WIDE_VIEWPORTS, viewport({ cols: 220, rows: 45 })],
      checkpoint: {
        id: 'implementation-silent',
        title: 'Silence stated once, in the build block, with the stream hint',
        kind: 'implementation',
        marker: 'tools report when done',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-tool-running',
      title: 'Workflow · a seat silent while its tool runs',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-tool-running',
        title: 'The silence names the running tool in the build block',
        kind: 'implementation',
        marker: 'running npx vitest run',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-streamed-targets',
      title: 'Workflow · tool inputs that stream in deltas keep their targets',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-streamed-targets',
        title: 'The open Read row keeps its path and the Task row its subagent',
        kind: 'implementation',
        marker: 'Explore',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-shell-wrapper',
      title: 'Workflow · codex shell commands in the activity rows',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-shell-wrapper',
        title: 'Shell commands in the transcript and build progress',
        kind: 'implementation',
        marker: 'pnpm-lock.yaml',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Shell command transcript' },
        { id: 'activity', title: 'Shell command activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-tool-details',
      title:
        'Workflow · read ranges, edit line counts and command descriptions in the activity rows',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-tool-details',
        title: 'Each activity row tells its call apart',
        kind: 'implementation',
        marker: 'Count the action flags',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Tool call transcript' },
        { id: 'activity', title: 'Tool call activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-search-folders',
      title: 'Workflow · search rows that name their folder and glob',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-search-folders',
        title: 'Each Search row names its folder and glob',
        kind: 'implementation',
        marker: 'renewalWindow · src/loans/rules',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Tool call transcript' },
        { id: 'activity', title: 'Tool call activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-read-paths',
      title: 'Workflow · Read rows that name each file of the call',
      surface: screenSurface('workflow'),
      viewports: REQUIRED_VIEWPORTS,
      checkpoint: {
        id: 'implementation-read-paths',
        title: 'Each Read row names its file and its line range',
        kind: 'implementation',
        marker: 'src/a.ts:12-41 · src/b.ts:12-41',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Tool call transcript' },
        { id: 'activity', title: 'Tool call activity block' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-silent-bare',
      title: 'Workflow · a silent seat with no open tool and no stream hint',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'implementation-silent-bare',
        title: 'The silence alone, in the build block',
        kind: 'implementation',
        marker: 'No output for',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-render-running',
      title: 'Workflow · plan renders collected before the review',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-render-running',
        title: 'Two settled renders and a third render running for twelve seconds',
        kind: 'review',
        marker: 'Render workflow-review',
      },
      elements: [
        { id: 'header', title: 'Workflow header and build progress' },
        { id: 'transcript', title: 'Passed briefs and plan render checks' },
        { id: 'composer', title: 'Review stage, render scenario and clock' },
      ],
    }),
    // In a real run, the ten-minute pre-review `npm test` read `Implementing… 10:02`.
    defineScenario({
      id: 'workflow-review-check-running',
      title: 'Workflow · a reviewer check ten minutes in',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'review-check-running',
        title: 'The reviewer check, its command and its clock in the byline and the build block',
        kind: 'review',
        marker: 'Reviewer check V2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-check-reused',
      title: 'Workflow · a command that ran once serves two plan checks and a reviewer check',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'review-check-reused',
        title: 'Reused check rows show when the command ran in place of a clock',
        kind: 'review',
        marker: 'reused,',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Plan checks and reviewer checks' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-pause-requested',
      title: 'Workflow · pause requested during a reviewer check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-pause-requested',
        title: 'The pause keeps the review stage, command and clock',
        kind: 'review',
        marker: 'Review · Reviewer check V2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-planning-seat-change',
      title: 'Workflow · a seat saved while the plan is made',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'planning-seat-change',
        title: 'Planning goes on and the legend names when the seat changes',
        kind: 'planning',
        marker: 'Seat changes after the next brief',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-plan-card-seat-change',
      title: 'Workflow · a seat saved while the plan card waits',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'plan-card-seat-change',
        title: 'The plan card keeps waiting for an answer',
        kind: 'review',
        marker: 'Waiting for your answer',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'approval-panel', title: 'Plan card panel' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-seat-change',
      title: 'Workflow · a seat saved under the running brief',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation-seat-change',
        title: 'The brief runs on and the legend names when the seat changes',
        kind: 'implementation',
        marker: 'Seat changes after',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-shell-seat',
      title: 'Workflow · a custom shell BUILD seat under the running brief',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation-shell-seat',
        title: 'Every surface names the seat Custom Shell',
        kind: 'implementation',
        marker: 'Custom Shell',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-implementation-shell-seat-resolved',
      title: 'Workflow · a custom shell BUILD seat that runs Claude Code names the model it ran',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'implementation-shell-seat-resolved',
        title: 'Every surface names the seat Custom Shell',
        kind: 'implementation',
        marker: 'Custom Shell',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'transcript', title: 'Implementation transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-build-brief-check-seat-change',
      title: 'Workflow · a seat saved while the brief runs its check between attempts',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'build-brief-check-seat-change',
        title: 'The brief keeps its seat during its checks',
        kind: 'implementation',
        marker: 'T901 check K2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-final-review-seat-change',
      title: 'Workflow · a seat saved in the final review',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'final-review-seat-change',
        title: 'The review runs on and the legend names the next review or fix brief',
        kind: 'implementation',
        marker: 'Seat changes at the next review',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-resumed-review-fix-seat',
      title: 'Workflow · the first fix after a resumed task review',
      surface: screenSurface('workflow'),
      viewports: WIDE_VIEWPORTS,
      checkpoint: {
        id: 'resumed-review-fix-seat',
        title: 'The fix brief starts on the saved BUILD seat',
        kind: 'implementation',
        marker: 'OpenAI Codex CLI',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'sidebar', title: 'Workflow sidebar' },
        { id: 'transcript', title: 'Implementation transcript' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-check-long-command',
      title: 'Workflow · a reviewer check with a command longer than the byline',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-check-long-command',
        title: 'The label and the clock survive; only the command is cut',
        kind: 'review',
        marker: 'Reviewer check V2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-legacy-suite',
      title: 'Workflow · a session from before reviewer checks replays its full-suite stages',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-legacy-suite',
        title: 'Full-suite rows with no check id keep their own words',
        kind: 'review',
        marker: 'Pre-review suite',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Full-suite transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-red-gate',
      title: 'Workflow · the reviewer answers a red reviewer check',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-red-gate',
        title: 'A refused, a red and a skipped check, then the reviewer activity and byline',
        kind: 'review',
        marker: 'REVIEW activity',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reviewer checks and reviewer activity' },
        { id: 'composer', title: 'Reviewer identity' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-base-rerun',
      title: 'Workflow · a red reviewer check waits for the run base',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-base-rerun',
        title: 'The base command the review waits on in the byline, build block and transcript',
        kind: 'review',
        marker: 'Base re-run',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reviewer checks transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-base-mixed',
      title: 'Workflow · a red with new and pre-existing failures stops the reviewer checks',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-base-mixed',
        title: 'The reviewer check row counts the new and the pre-existing failures',
        kind: 'review',
        marker: 'pre-existing',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reviewer checks transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-base-not-verified',
      title: 'Workflow · a red reviewer check not verified at the run base',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-base-not-verified',
        title:
          'The reviewer check row counts the failure not verified at the run base and says why',
        kind: 'review',
        marker: 'Reviewer check V1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reviewer checks transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-review-base-rejected',
      title: 'Workflow · the reviewer rejects a red check not verified at the run base',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'review-base-rejected',
        title: 'The reviewer check row quotes the error line and the review passes with its note',
        kind: 'review',
        marker: 'Reviewer check V1',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Reviewer checks transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-fix-check-running',
      title: 'Workflow · a fix brief runs the red reviewer check again',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'fix-check-running',
        title: 'The fix check, its command and its clock in the transcript and the build block',
        kind: 'implementation',
        marker: 'Fix check V2',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Fix brief transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-fix-check-done',
      title: 'Workflow · a fix check shows which carried failures remain',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'fix-check-done',
        title: 'A fix check with a carried failure left, the retry, then all carried failures gone',
        kind: 'implementation',
        marker: '1 of 2 failures gone',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Fix brief transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-fix-check-stopped-continued',
      title: 'Workflow · a stopped fix check after continuation',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'fix-check-stopped-continued',
        title: 'The interrupted check stays stopped while the implementer retries the brief',
        kind: 'implementation',
        marker: 'Fix check V2 · npm test · stopped',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Stopped check and brief retry' },
        { id: 'composer', title: 'Continued build status' },
      ],
    }),
    defineScenario({
      id: 'workflow-fix-check-off',
      title: 'Workflow · a fix check left out while End-of-run checks are off',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'fix-check-off',
        title: 'The fix brief names the reviewer check it does not run',
        kind: 'implementation',
        marker: 'Fix check V2 · off',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Fix brief transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-fix-check-red-then-verify',
      title: 'Workflow · a fix brief check still fails, then one verify after a repaired consult',
      surface: screenSurface('workflow'),
      checkpoint: {
        id: 'fix-check-red-then-verify',
        title: 'The failed render row of the fix brief, then one verify row and no refusal row',
        kind: 'implementation',
        marker: 'PLAN → T904: verify',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Fix brief transcript' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-attempt-reverted',
      title: 'Workflow · a call during which the git state changed puts its files back',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 40 })],
      checkpoint: {
        id: 'attempt-reverted',
        title: 'The neutral row after the git change halt names the files put back',
        kind: 'implementation',
        marker: 'attempt reverted: 2 files',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Git change halt and revert row' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
    defineScenario({
      id: 'workflow-attempt-reverted-checkout',
      title:
        'Workflow · a call during which the git state changed in the project checkout puts its files back',
      surface: screenSurface('workflow'),
      viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 40 })],
      checkpoint: {
        id: 'attempt-reverted-checkout',
        title: 'The revert row names where the replaced files are saved',
        kind: 'implementation',
        marker: 'attempt reverted: 2 files',
      },
      elements: [
        { id: 'header', title: 'Workflow header' },
        { id: 'transcript', title: 'Git change halt and revert row' },
        { id: 'composer', title: 'Workflow composer' },
      ],
    }),
  ],
  setup: [
    defineScenario({
      id: 'setup-no-config-detecting',
      title: 'Setup · first tool check',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Roll call of the tools under check',
        kind: 'ready',
        marker: 'sign-in 12s',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-tool-check-cancelled',
      title: 'Setup · cancelled tool check',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Retry after cancelling the first tool check',
        kind: 'ready',
        marker: TOOL_CHECK_CANCELLED_TITLE,
      },
      elements: [{ id: 'setup-panel', title: 'Setup panel' }],
    }),
    defineScenario({
      id: 'setup-starting-slow-provider',
      title: 'Setup · a start waiting on an API provider model list',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list named by its provider on the crew panel',
        kind: 'ready',
        marker: 'Ollama model list 12s',
      },
      elements: [{ id: 'setup-panel', title: 'Setup panel' }],
    }),
    defineScenario({
      id: 'setup-starting-slow-long',
      title: 'Setup · a start waiting on a slow tool check on a narrow terminal',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Slow model list shortened on the crew panel, esc cancel kept',
        kind: 'ready',
        marker: 'esc cancel',
      },
      elements: [{ id: 'setup-panel', title: 'Setup panel' }],
      viewports: [
        viewport({ cols: 60, rows: 18 }),
        viewport({ cols: 68, rows: 20 }),
        viewport({ cols: 80, rows: 24 }),
        viewport({ cols: 120, rows: 40 }),
      ],
    }),
    defineScenario({
      id: 'setup-no-config-cached-refresh',
      title: 'Setup · remembered tools before first save',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Waiting for a fresh crew proposal',
        kind: 'ready',
        marker: 'Next: choose your crew.',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-no-config-cached-failure',
      title: 'Setup · remembered tools after a failed refresh',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Choose a crew from remembered tools',
        kind: 'ready',
        marker: 'remembered results',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-initial',
      title: 'Setup · crew selection',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Crew setup ready',
        kind: 'ready',
        marker: 'Set up your crew',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-preparation-blocked',
      title: 'Setup · preparation blocked',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'failure',
        title: 'Preparation blocker shown in Setup',
        kind: 'failure',
        marker: 'ctrl+d details',
      },
      elements: [{ id: 'setup-panel', title: 'Setup panel' }],
    }),
    defineScenario({
      id: 'setup-preparation-isolation-blocked',
      title: 'Setup · preparation blocked by workspace links',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'failure',
        title: 'Isolation choices are visible',
        kind: 'failure',
        marker: 'alt+w',
      },
      elements: [{ id: 'setup-panel', title: 'Setup panel' }],
    }),
    defineScenario({
      id: 'setup-saved',
      title: 'Setup · saved crew',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Crew save confirmed',
        kind: 'ready',
        marker: 'Saved Claude crew, Codex review',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-saved-ignore-rule',
      title: 'Setup · first save adds the ignore rule',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Ignore rule reported',
        kind: 'ready',
        marker: '.gitignore',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-unavailable-seat',
      title: 'Setup · unavailable build seat',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Unavailable seat shown',
        kind: 'ready',
        marker: 'Choose a ready tool and model',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-config-only-tool',
      title: 'Setup · a tool that calls a provider set up in its config',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Crew setup ready',
        kind: 'ready',
        marker: 'Set up your crew',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-signed-out-tools',
      title: 'Setup · tools not signed in',
      surface: screenSurface('setup'),
      checkpoint: [
        { id: 'ready', title: 'Signed-out tools named', kind: 'ready', marker: 'Sign in to' },
        {
          id: 'focused-preset',
          title: 'The focused crew names what its tools need',
          kind: 'ready',
          marker: 'change the seats listed above',
        },
      ],
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-first-run-signed-out',
      title: 'Setup · first run with tools not signed in',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Seats and Continue in view',
        kind: 'ready',
        marker: 'Sign in to',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-crew-reason-states',
      title: 'Setup · a crew whose tools need two different steps',
      surface: screenSurface('setup'),
      checkpoint: [
        {
          id: 'ready',
          title: 'Each seat names its tool, with its status on the row under it',
          kind: 'ready',
          marker: '⏎ change seat',
        },
        {
          id: 'focused-preset',
          title: 'The focused crew counts the state that does not fit',
          kind: 'ready',
          marker: 'Needs sign-in · +1 more',
        },
      ],
      viewports: [viewport({ cols: 39, rows: 24 })],
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-api-endpoint-override',
      title: 'Setup · ready endpoint override',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Ready invocation and persisted crew',
        kind: 'ready',
        marker: 'Ollama · Custom Coder',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-persisted-api-unavailable',
      title: 'Setup · unavailable persisted endpoint',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'An override cannot authorize an unavailable saved endpoint',
        kind: 'ready',
        marker: 'Unavailable',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-custom-api',
      title: 'Setup · ready custom API connection',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Custom API crew ready',
        kind: 'ready',
        marker: 'Custom Coder',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
    defineScenario({
      id: 'setup-custom-api-unavailable',
      title: 'Setup · custom API missing the selected model',
      surface: screenSurface('setup'),
      checkpoint: {
        id: 'ready',
        title: 'Missing custom model blocks Continue',
        kind: 'ready',
        marker: 'Unavailable',
      },
      elements: [
        { id: 'header', title: 'Setup header' },
        { id: 'setup-panel', title: 'Setup panel' },
      ],
    }),
  ],
};

interface OverlayScenarioInput {
  readonly id: string;
  readonly title: string;
  readonly marker: string;
  readonly viewports?: readonly Viewport[];
}

interface OverlayGroupInput {
  readonly overlay: OverlaySurface;
  readonly underlyingScreen: Screen;
  readonly panelTitle: string;
  readonly checkpointTitle: string;
  readonly scenarios: readonly OverlayScenarioInput[];
}

function overlayGroup(input: OverlayGroupInput): readonly ScenarioDefinition[] {
  return input.scenarios.map((scenario) =>
    defineScenario({
      id: scenario.id,
      title: scenario.title,
      surface: overlaySurface(input.overlay, input.underlyingScreen),
      checkpoint: {
        id: 'ready',
        title: input.checkpointTitle,
        kind: 'ready',
        marker: scenario.marker,
      },
      elements: [{ id: 'overlay-panel', title: input.panelTitle }],
      viewports: scenario.viewports,
    }),
  );
}

const PICKER_TITLE_MARKER = 'tool, model, effort';

const OVERLAY_SCENARIOS: Record<OverlaySurface, readonly ScenarioDefinition[]> = {
  'feedback-details': [
    defineScenario({
      id: 'overlay-feedback-details',
      title: 'Workflow · run lock notice details',
      surface: overlaySurface('feedback-details', 'workflow'),
      checkpoint: {
        id: 'ready',
        title: 'Full run lock notice',
        kind: 'ready',
        marker: 'Notice details',
      },
      elements: [{ id: 'overlay-panel', title: 'Notice details panel' }],
    }),
  ],
  'preparation-details': [
    defineScenario({
      id: 'home-preparation-failed-details',
      title: 'Home · session folder error details',
      surface: overlaySurface('preparation-details', 'home'),
      checkpoint: {
        id: 'failure',
        title: 'The expanded failure shows the filesystem diagnostic',
        kind: 'failure',
        marker: 'EACCES',
      },
      elements: [{ id: 'overlay-panel', title: 'Preparation problem panel' }],
    }),
  ],
  help: [
    defineScenario({
      id: 'overlay-help',
      title: 'Overlay · help',
      surface: overlaySurface('help', 'workflow'),
      checkpoint: [
        {
          id: 'ready',
          title: 'Help ready',
          kind: 'ready',
          marker: 'Help · commands & shortcuts',
        },
        {
          id: 'composer-shortcuts',
          title: 'Help scrolled to composer shortcuts',
          kind: 'ready',
          marker: 'Type @ at the start',
        },
      ],
      elements: [{ id: 'overlay-panel', title: 'Help panel' }],
    }),
    ...overlayGroup({
      overlay: 'help',
      underlyingScreen: 'workflow',
      panelTitle: 'Help panel',
      checkpointTitle: 'Help ready',
      scenarios: [
        {
          id: 'overlay-help-details',
          title: 'Overlay · help over a brief with a diff, at the end of the list',
          marker: 'Show or hide details',
        },
      ],
    }),
    ...overlayGroup({
      overlay: 'help',
      underlyingScreen: 'home',
      panelTitle: 'Help panel',
      checkpointTitle: 'Resume command row',
      scenarios: [
        { id: 'home-resume-help', title: 'Home · /resume in Help', marker: 'Open Sessions' },
      ],
    }),
    defineScenario({
      id: 'overlay-help-legacy-settings',
      title: 'Overlay · help with Settings on a legacy terminal',
      surface: overlaySurface('help', 'home'),
      checkpoint: {
        id: 'ready',
        title: 'Help shows the Settings command',
        kind: 'ready',
        marker: '/settings',
      },
      elements: [{ id: 'overlay-panel', title: 'Help panel' }],
    }),
  ],
  'command-palette': [
    ...overlayGroup({
      overlay: 'command-palette',
      underlyingScreen: 'home',
      panelTitle: 'Command palette panel',
      checkpointTitle: 'Resume command row',
      scenarios: [
        {
          id: 'home-resume-palette',
          title: 'Home · /resume in the command palette',
          marker: 'Open Sessions',
        },
      ],
    }),
    ...overlayGroup({
      overlay: 'command-palette',
      underlyingScreen: 'workflow',
      panelTitle: 'Command palette panel',
      checkpointTitle: 'Command palette ready',
      scenarios: [
        {
          id: 'overlay-command-palette',
          title: 'Overlay · command palette',
          marker: 'Type a command…',
        },
        {
          id: 'overlay-command-palette-copy',
          title: 'Overlay · command palette filtered to /copy',
          marker: '[message|command]',
        },
        {
          id: 'overlay-command-palette-session-task',
          title: 'Overlay · command palette session row of a task written on several lines',
          marker: 'Add generated JSON',
        },
        {
          id: 'overlay-command-palette-typed-name',
          title: 'Overlay · command palette with a command name typed after /copy was used',
          marker: 'Browse past sessions',
        },
        {
          id: 'overlay-command-palette-typed-name-no-skills',
          title: 'Overlay · command palette with sessions typed and no skills installed',
          marker: 'Browse past sessions',
        },
        {
          id: 'overlay-command-palette-typed-skill',
          title:
            'Overlay · command palette with a skill name typed after a session of that word was opened',
          marker: 'Skill · verify',
        },
        {
          id: 'overlay-command-palette-attached-skill',
          title: 'Overlay · command palette with an attached and a detached skill typed',
          marker: 'attached',
        },
        {
          id: 'overlay-command-palette-typed-activity',
          title: 'Overlay · command palette with /activity typed on the workflow screen',
          marker: 'Expand',
        },
      ],
    }),
  ],
  skills: overlayGroup({
    overlay: 'skills',
    underlyingScreen: 'home',
    panelTitle: 'Skills panel',
    checkpointTitle: 'Skills ready',
    scenarios: [
      {
        id: 'overlay-skills',
        title: 'Overlay · skills · no skills found',
        marker: 'No skills found',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'overlay-skills-list',
        title: 'Overlay · skills',
        marker: 'Skills',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'overlay-skills-long',
        title: 'Overlay · skills with descriptions longer than a row',
        marker: 'Skills',
      },
    ],
  }),
  settings: overlayGroup({
    overlay: 'settings',
    underlyingScreen: 'home',
    panelTitle: 'Settings panel',
    checkpointTitle: 'Settings ready',
    scenarios: [
      { id: 'overlay-settings', title: 'Overlay · settings', marker: 'Settings' },
      {
        id: 'overlay-settings-opencode-routes',
        title: 'Overlay · settings · same model on different OpenCode routes',
        marker: 'Fallback',
      },
      {
        id: 'overlay-settings-crew-full',
        title: 'Overlay · settings · full crew',
        marker: 'Settings',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'overlay-settings-antigravity-low',
        title: 'Overlay · settings · Antigravity low effort seat',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-fallback-none',
        title: 'Overlay · settings · no fallbacks',
        marker: 'Fallback',
      },
      {
        id: 'overlay-settings-fallback-review-none',
        title: 'Overlay · settings · no REVIEW fallback while REVIEW is None',
        marker: 'Fallback',
      },
      {
        id: 'overlay-settings-fallback-set',
        title: 'Overlay · settings · configured fallbacks',
        marker: 'Fallback',
      },
      {
        id: 'overlay-settings-fallback-needs-sign-in',
        title: 'Overlay · settings · a ready fallback tool whose route needs a sign-in',
        marker: formatPickerStatusLabel({ state: 'unauthenticated' }),
      },
      {
        id: 'overlay-settings-fallback-host-model',
        title: 'Overlay · settings · an automatic fallback with a configured provider',
        marker: 'OpenCode CLI · auto',
      },
      {
        id: 'overlay-settings-fallback-catalog',
        title: 'Overlay · settings · matching crew and fallback catalog names',
        marker: 'Fallback',
      },
      {
        id: 'overlay-settings-fallback-filtered',
        title: 'Overlay · settings · filtered to fallback',
        marker: 'fallback',
      },
      {
        id: 'overlay-settings-inherited-effort',
        title: 'Overlay · settings · effort inherited by the reviewer',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-crew-kilo-command-code',
        title: 'Overlay · settings · Kilo plan seat, Command Code build seat',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-claude-alias',
        title: 'Overlay · settings · Claude alias plan seat',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-crew-api-twin',
        title: 'Overlay · settings · API build seat named after a CLI tool',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-api-implementer',
        title: 'Overlay · settings · API build seat context length',
        marker: 'Context length',
      },
      {
        id: 'overlay-settings-floor-full',
        title: 'Overlay · settings · full crew at the floor',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-filtered',
        title: 'Overlay · settings · filtered to context length',
        marker: 'Context length',
      },
      {
        id: 'overlay-settings-filter-plan',
        title: 'Overlay · settings · filtered to plan',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-filter-approval',
        title: 'Overlay · settings · filtered to plan approval',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-filter-workflow',
        title: 'Overlay · settings · filtered to the workflow section',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-end-checks',
        title: 'Overlay · settings · the End-of-run checks toggle',
        marker: 'End-of-run checks',
      },
      {
        id: 'overlay-settings-review-none',
        title: 'Overlay · settings · read-only rows while REVIEW is None',
        marker: 'Review cadence',
      },
      {
        id: 'overlay-settings-review-none-locked-enter',
        title: 'Overlay · settings · Enter on a read-only row while REVIEW is None',
        // The notice may wrap the reason, so the marker is the opening words of its first row.
        marker: 'Read-only while REVIEW',
      },
      {
        id: 'overlay-settings-end-checks-off',
        title: 'Overlay · settings · End-of-run checks turned off',
        marker: 'End-of-run checks',
      },
      {
        id: 'overlay-settings-saved',
        title: 'Overlay · settings · a toggle saved',
        marker: 'Saved End-of-run checks',
      },
      {
        id: 'overlay-settings-saved-during-run',
        title: 'Overlay · settings · a toggle saved while a run is open',
        marker: 'applies at the next run',
      },
      {
        id: 'overlay-settings-error-path',
        title: 'Overlay · settings · a change refused after an external edit',
        marker: 'Config changed on disk',
      },
      {
        id: 'overlay-settings-saved-route-sign-in',
        title: 'Overlay · settings · a saved route with no credential',
        marker: 'has no credential for opencode',
      },
      {
        id: 'overlay-settings-seat-saved-final-review',
        title: 'Overlay · settings · a seat saved in the final review',
        marker: 'seat changes at the next review',
      },
      {
        id: 'overlay-settings-isolation-checkout',
        title: 'Overlay · settings · build seat working in your checkout',
        marker: 'Settings',
      },
      {
        id: 'overlay-settings-prompt-budget-codex',
        title: 'Overlay · settings · prompt budget of a Codex build seat from its listing',
        marker: 'auto (500K)',
      },
      {
        id: 'overlay-settings-prompt-budget-auto-seat',
        title: 'Overlay · settings · prompt budget of an automatic BUILD seat',
        marker: 'auto (272K)',
      },
      {
        id: 'overlay-settings-seat-saved-effort-cleared',
        title: 'Overlay · settings · PLAN seat saved on OpenCode while the plan card waits',
        marker: 'cleared:',
      },
    ],
  }).concat(
    defineScenario({
      id: 'overlay-settings-invalid-number',
      title: 'Overlay · settings · an invalid number keeps the edit open',
      surface: overlaySurface('settings', 'home'),
      checkpoint: {
        id: 'settings-invalid-number',
        title: 'The refused edit stays open',
        kind: 'failure',
        marker: 'Invalid Context length: enter a number',
      },
      elements: [{ id: 'overlay-panel', title: 'Settings panel' }],
    }),
  ),
  'planner-picker': overlayGroup({
    overlay: 'planner-picker',
    underlyingScreen: 'home',
    panelTitle: 'Planner picker panel',
    checkpointTitle: 'Planner picker ready',
    scenarios: [
      {
        id: 'overlay-planner-picker',
        title: 'Overlay · planner picker',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-shell',
        title: 'Overlay · planner picker · configured shell command',
        marker: 'output · ./plan.sh',
      },
      {
        id: 'overlay-planner-picker-catalog',
        title: 'Overlay · planner picker · OpenCode catalog',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-claude-effort',
        title: 'Overlay · planner picker · Claude alias effort ladder',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-claude-effort-set',
        title: 'Overlay · planner picker · Claude alias effort set',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-claude-effort-returned',
        title: 'Overlay · planner picker · Claude alias effort after the cursor returns',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-provider-expanded-empty',
        title: 'Overlay · planner picker · routes with no signed-in provider',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-provider-expanded-unreadable',
        title: 'Overlay · planner picker · routes with unknown sign-in',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-routes-model-list-unread',
        title: 'Overlay · planner picker · a route whose model list was not read',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-config-only-tool',
        title: 'Overlay · planner picker · a tool that calls a provider set up in its config',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-routes-unchecked',
        title: 'Overlay · planner picker · an untrusted-tool card',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-first-discovery',
        title: 'Overlay · planner picker · first tool check',
        marker: BOOT_MANIFEST_TITLE,
      },
      {
        id: 'overlay-planner-picker-slow-check',
        title: 'Overlay · planner picker · slow sign-in check',
        marker: 'sign-in 12s',
      },
      {
        id: 'overlay-planner-picker-remembered',
        title: 'Overlay · planner picker · remembered models during tool checks',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-cold',
        title: 'Overlay · planner picker · models.dev lane pending',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-no-listing',
        title: 'Overlay · planner picker · tool without model listing',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-kilo',
        title: 'Overlay · planner picker · Kilo Code catalog sections',
        marker: PICKER_TITLE_MARKER,
        // At 105 columns the longest free model name needs a few cells more than its row has.
        viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 105, rows: 40 })],
      },
      {
        id: 'overlay-planner-picker-kilo-free',
        title: 'Overlay · planner picker · Kilo free routes named apart',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-kilo-routes',
        title: 'Overlay · planner picker · a Kilo model expanded to its routes',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-malformed',
        title: 'Overlay · planner picker · malformed probe output',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-command-failed',
        title: 'Overlay · planner picker · model listing command failed',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-command-failed-stale',
        title: 'Overlay · planner picker · failed command with stale models',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-claude',
        title: 'Overlay · planner picker · Claude Code alias rows',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-claude-custom-twin',
        title: 'Overlay · planner picker · custom row holding an alias full id',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-unlisted-seat',
        title: 'Overlay · planner picker · seat on a tool the picker does not offer',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-command-code',
        title: 'Overlay · planner picker · Command Code native rows',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-codex',
        title: 'Overlay · planner picker · OpenAI Codex models',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-codex-ultra',
        title: 'Overlay · planner picker · Codex row expanded on ultra effort',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-command-code-cache',
        title: 'Overlay · planner picker · Command Code DeepSeek row from the catalog cache',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-antigravity',
        title: 'Overlay · planner picker · Antigravity medium effort model',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-antigravity-listed',
        title: 'Overlay · planner picker · Antigravity high effort model',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-antigravity-signed-out',
        title: 'Overlay · planner picker · Antigravity signed out',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-antigravity-low',
        title: 'Overlay · planner picker · Antigravity saved low effort model',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-opencode-filter',
        title: 'Overlay · planner picker · OpenCode filter on one model family',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-custom-filter',
        title: 'Overlay · planner picker · filter on the name a custom model row shows',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-planner-picker-cursor',
        title: 'Overlay · planner picker · Cursor Agent families',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-cursor-expanded',
        title: 'Overlay · planner picker · Cursor family axes expanded',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-cursor-haiku-expanded',
        title: 'Overlay · planner picker · Cursor family with a thinking-off name',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-custom-model-no-children',
        title: 'Overlay · planner picker · Cursor saved custom model from the crew row',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-opencode-expanded',
        title: 'Overlay · planner picker · OpenCode routes and axes expanded',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-opencode-expanded-drafted',
        title: 'Overlay · planner picker · OpenCode axis drafted',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-openrouter-route',
        title: 'Overlay · planner picker · an OpenRouter route named by its account',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-tool-order',
        title: 'Overlay · planner picker · tool order',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-tool-order-filter',
        title: 'Overlay · planner picker · filtered tool order',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-signed-out-tool',
        title: 'Overlay · planner picker · a tool that is not signed in',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-signed-out-probe-timeout',
        title: 'Overlay · planner picker · a signed-out tool whose model listing timed out',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-version-timeout-signed-out',
        title: 'Overlay · planner picker · a signed-out tool whose version probe timed out',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-version-timeout-signed-in',
        title: 'Overlay · planner picker · a signed-in tool whose version probe timed out',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-signed-out-stale',
        title: 'Overlay · planner picker · a signed-out tool with rows from an earlier listing',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-ready-stale',
        title: 'Overlay · planner picker · a signed-in tool with rows from an earlier listing',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-older-tool',
        title: 'Overlay · planner picker · an older tool whose listing did not run',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-older-tool-stale',
        title: 'Overlay · planner picker · an older tool with rows from an earlier listing',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-unread-version',
        title: 'Overlay · planner picker · a tool whose version cannot be read',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-picker-tool-not-installed',
        title: 'Overlay · planner picker · a tool that is not installed',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-tool-unverified',
        title: 'Overlay · planner picker · a tool whose version is unverified',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-tool-unverified-auth',
        title: 'Overlay · planner picker · a compatible tool whose sign-in is unknown',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-tool-incompatible',
        title: 'Overlay · planner picker · a tool with an incompatible version',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-tool-untrusted',
        title: 'Overlay · planner picker · an untrusted tool inside the project',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-tool-disabled',
        title: 'Overlay · planner picker · a disabled tool',
        marker: PICKER_TITLE_MARKER,
        viewports: REQUIRED_VIEWPORTS,
      },
      {
        id: 'overlay-picker-custom-model',
        title: 'Overlay · planner picker · custom model entry',
        marker: 'Custom model · PLAN',
      },
      {
        id: 'overlay-picker-custom-model-claude',
        title: 'Overlay · planner picker · custom model entry, Claude Code ids',
        marker: 'Model id for Claude Code',
      },
      {
        id: 'overlay-picker-custom-model-kilo',
        title: 'Overlay · planner picker · custom model entry, Kilo Code ids',
        marker: 'Model id for Kilo Code',
      },
      {
        id: 'overlay-picker-custom-command',
        title: 'Overlay · planner picker · custom command entry, a typed command on three rows',
        marker: 'prompts/plan.md',
      },
      {
        id: 'overlay-picker-save-refused',
        title: 'Overlay · planner picker · a save the config refused',
        marker: 'Failed to save config',
      },
      {
        id: 'overlay-picker-local-connection',
        title: 'Overlay · planner picker · local server connection',
        marker: 'Local server · PLAN',
      },
    ],
  }),
  'implementer-picker': overlayGroup({
    overlay: 'implementer-picker',
    underlyingScreen: 'home',
    panelTitle: 'Implementer picker panel',
    checkpointTitle: 'Implementer picker ready',
    scenarios: [
      {
        id: 'overlay-implementer-picker',
        title: 'Overlay · implementer picker',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-implementer-picker-claude',
        title: 'Overlay · implementer picker · Claude Code build seat',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-implementer-picker-opencode',
        title: 'Overlay · implementer picker · OpenCode build seat',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-implementer-picker-api-twin',
        title: 'Overlay · implementer picker · API build seat named after a CLI tool',
        marker: PICKER_TITLE_MARKER,
      },
      // The seat swap a quota halt offers opens this picker, on the tool it offered: the halt
      // names a tool, the picker names the model, and there is no third surface between them.
      {
        id: 'overlay-picker-seat-swap',
        title: 'Overlay · implementer picker · the tool a quota halt offered',
        marker: PICKER_TITLE_MARKER,
      },
      // The open row keeps the drafted variant and effort.
      {
        id: 'overlay-picker-seat-swap-expanded',
        title: 'Overlay · implementer picker · the offered tool with its model row open',
        marker: PICKER_TITLE_MARKER,
      },
    ],
  }),
  'reviewer-picker': overlayGroup({
    overlay: 'reviewer-picker',
    underlyingScreen: 'home',
    panelTitle: 'Reviewer picker panel',
    checkpointTitle: 'Reviewer picker ready',
    scenarios: [
      {
        id: 'overlay-reviewer-picker-inherited',
        title: 'Overlay · reviewer picker · inherited from the planner',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-reviewer-picker-none',
        title: 'Overlay · reviewer picker · None chosen',
        marker: 'No seat reviews',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'overlay-reviewer-picker-tool',
        title: 'Overlay · reviewer picker · tool chosen',
        marker: PICKER_TITLE_MARKER,
      },
      // REVIEW is None in the file while the command line shows its tool: an effort change stays
      // in the session, and the refusal asks for a tool to save it.
      {
        id: 'overlay-reviewer-picker-none-change',
        title: 'Overlay · reviewer picker · a settings change while REVIEW is None in the file',
        marker: 'Pick a tool',
      },
    ],
  }),
  'planner-fallback-picker': overlayGroup({
    overlay: 'planner-fallback-picker',
    underlyingScreen: 'home',
    panelTitle: 'Planner fallback picker panel',
    checkpointTitle: 'Planner fallback picker ready',
    scenarios: [
      {
        id: 'overlay-fallback-picker-current',
        title: 'Overlay · PLAN fallback · browsing another tool',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-fallback-picker-catalog',
        title: 'Overlay · PLAN fallback · catalog model name',
        marker: PICKER_TITLE_MARKER,
      },
    ],
  }),
  'implementer-fallback-picker': overlayGroup({
    overlay: 'implementer-fallback-picker',
    underlyingScreen: 'home',
    panelTitle: 'Implementer fallback picker panel',
    checkpointTitle: 'Implementer fallback picker ready',
    scenarios: [
      {
        id: 'overlay-fallback-picker',
        title: 'Overlay · BUILD fallback · browsing with None saved',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-fallback-picker-variant',
        title: 'Overlay · BUILD fallback · configured variant expanded',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-fallback-picker-same-seat',
        title: 'Overlay · BUILD fallback · current seat identity refused',
        // The byline notice wraps the refusal, so the marker is the opening words of its first row.
        marker: 'BUILD runs OpenAI Codex CLI',
      },
    ],
  }),
  'reviewer-fallback-picker': overlayGroup({
    overlay: 'reviewer-fallback-picker',
    underlyingScreen: 'home',
    panelTitle: 'Reviewer fallback picker panel',
    checkpointTitle: 'Reviewer fallback picker ready',
    scenarios: [
      {
        id: 'overlay-fallback-picker-inherited-review',
        title: 'Overlay · REVIEW fallback · inherited from PLAN',
        marker: PICKER_TITLE_MARKER,
      },
      {
        id: 'overlay-fallback-picker-custom-model',
        title: 'Overlay · REVIEW fallback · custom model entry while inheriting PLAN',
        marker: 'Custom fallback model · REVIEW',
      },
    ],
  }),
  'stop-sheet': overlayGroup({
    overlay: 'stop-sheet',
    underlyingScreen: 'workflow',
    panelTitle: 'Stop options panel',
    checkpointTitle: 'Stop sheet ready',
    scenarios: [
      {
        id: 'workflow-stop-sheet',
        title: 'Workflow · stop options',
        marker: 'Stop options',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'workflow-stop-sheet-short',
        title: 'Workflow · stop options in a short terminal',
        marker: 'Stop now',
        viewports: [
          viewport({ cols: 80, rows: 15 }),
          viewport({ cols: 80, rows: 14 }),
          viewport({ cols: 80, rows: 12 }),
          viewport({ cols: 80, rows: 10 }),
          viewport({ cols: 80, rows: 9 }),
          viewport({ cols: 60, rows: 12 }),
          viewport({ cols: 40, rows: 12 }),
          viewport({ cols: 40, rows: 10 }),
          viewport({ cols: 60, rows: 18 }),
        ],
      },
      {
        id: 'workflow-stop-sheet-seat-wait',
        title: 'Workflow · stop options while a seat waits for a long usage-limit reset',
        marker: 'Stop options',
      },
      {
        id: 'workflow-stop-menu-parked-gate',
        title: 'Workflow · parked at the plan gate',
        marker: 'Stopped at the plan',
      },
      {
        id: 'workflow-stop-menu-ended-gate',
        title: 'Workflow · ended at the plan gate',
        marker: 'Run closed',
      },
      {
        id: 'workflow-stop-menu-ended-rewound-gate',
        title: 'Workflow · ended after revising the plan',
        marker: 'Run closed',
        viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 60, rows: 40 })],
      },
      {
        id: 'workflow-stop-sheet-planning',
        title: 'Workflow · stop options before any brief',
        marker: 'keep the run open',
      },
      {
        id: 'workflow-stop-menu-parked',
        title: 'Workflow · parked options',
        marker: 'Back to sessions',
      },
      {
        id: 'workflow-stop-menu-parked-applying',
        title: 'Workflow · options while Apply is unfinished',
        marker: 'Back to sessions',
      },
      {
        id: 'workflow-stop-menu-parked-first-brief',
        title: 'Workflow · parked options before any change',
        marker: 'Back to sessions',
      },
      {
        id: 'workflow-stop-menu-quit-hint',
        title: 'Workflow · parked options · quit armed',
        marker: 'Press ctrl+c again to quit',
      },
      { id: 'workflow-stop-menu-failed', title: 'Workflow · failed stop', marker: 'Retry stop' },
      {
        id: 'workflow-stop-menu-pause',
        title: 'Workflow · pause option',
        marker: 'finish T002',
        viewports: WIDE_VIEWPORTS,
      },
      {
        id: 'workflow-stop-sheet-brief-start',
        title: 'Workflow · Stop options after the first brief starts, before it writes',
        marker: 'stop execution; keep the run open',
      },
      {
        id: 'workflow-stop-sheet-end-run-first-brief',
        title: 'Workflow · End run while the first brief runs',
        marker: 'stop execution; close this run',
      },
      {
        id: 'workflow-stop-sheet-end-run-retry',
        title: 'Workflow · End run during a retry of the first brief',
        marker: 'close this run; keep changes',
      },
      {
        id: 'workflow-stop-sheet-consult-after-an-empty-call',
        title: 'Workflow · Stop options during the consult after a first call that wrote nothing',
        marker: 'stop execution; keep the run open',
      },
      {
        id: 'workflow-stop-sheet-fix-inserted',
        title: 'Workflow · pause after an inserted review fix',
        marker: 'finish T006',
        viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 160, rows: 45 })],
      },
      {
        id: 'workflow-stop-sheet-after-continue',
        title: 'Workflow · stop options right after a continue',
        marker: 'finish T002',
      },
      {
        id: 'workflow-stop-sheet-after-revert',
        title: 'Workflow · stop options after a git change put the attempt back',
        marker: 'park the run',
      },
      {
        id: 'workflow-stop-sheet-after-denial',
        title: 'Workflow · stop options after a denial took back every write',
        marker: 'park the run',
      },
      {
        id: 'workflow-stop-sheet-typed-words',
        title: 'Workflow · a typed word and ⏎ at the stop options',
        marker: 'Typed words choose no action',
        viewports: [...REQUIRED_VIEWPORTS, viewport({ cols: 140, rows: 40 })],
      },
    ],
  }).concat(
    defineScenario({
      id: 'workflow-stop-sheet-recovery',
      title: 'Workflow · stop options at a recovery halt',
      surface: overlaySurface('stop-sheet', 'workflow'),
      checkpoint: {
        id: 'stop-sheet-recovery',
        title: 'Stop sheet ready',
        kind: 'ready',
        marker: 'Stop options',
      },
      elements: [{ id: 'overlay-panel', title: 'Stop options panel' }],
    }),
    defineScenario({
      id: 'workflow-stop-sheet-plan-long',
      title: 'Workflow · stop options over a plan longer than its pane',
      surface: overlaySurface('stop-sheet', 'workflow'),
      checkpoint: {
        id: 'stop-sheet-plan-long',
        title: 'Stop options over the plan card',
        kind: 'ready',
        marker: 'Stop options',
      },
      elements: [{ id: 'overlay-panel', title: 'Stop options panel' }],
    }),
    defineScenario({
      id: 'workflow-stop-menu-parked-over-draft',
      title: 'Workflow · parked options over a two-line draft',
      surface: overlaySurface('stop-sheet', 'workflow'),
      checkpoint: {
        id: 'stop-menu-parked-over-draft',
        title: 'Parked options with both draft lines in the composer',
        kind: 'ready',
        marker: 'Back to sessions',
      },
      elements: [{ id: 'overlay-panel', title: 'Stop options panel' }],
    }),
  ),
  sessions: overlayGroup({
    overlay: 'sessions',
    underlyingScreen: 'home',
    panelTitle: 'Sessions panel',
    checkpointTitle: 'Sessions ready',
    scenarios: [
      {
        id: 'overlay-sessions',
        title: 'Overlay · session rows show their latest stop time',
        marker: 'Sessions',
      },
      {
        id: 'overlay-sessions-refused-applying',
        title: 'Overlay · a pick refused while Apply writes names the reason first',
        marker: 'Apply is still writing',
      },
      {
        id: 'overlay-sessions-no-match',
        title: 'Overlay · a filter that matches no session',
        marker: 'No matching sessions',
      },
    ],
  }),
  editor: overlayGroup({
    overlay: 'editor',
    underlyingScreen: 'workflow',
    panelTitle: 'Editor frame',
    checkpointTitle: 'Editor ready',
    scenarios: [
      { id: 'overlay-editor', title: 'Overlay · editor', marker: 'Add greeting helper' },
      {
        id: 'overlay-editor-not-saved',
        title: 'Overlay · editor · a plan that fails its checks is not saved',
        marker: 'Not saved',
      },
      {
        id: 'overlay-editor-missing-context-file',
        title: 'Overlay · editor · a plan that reads a file that does not exist is not saved',
        marker: 'nor an earlier one writes.',
      },
      {
        id: 'overlay-editor-project-gone',
        title: 'Overlay · editor · a plan saved after the project folder moved away is not saved',
        marker: 'shop-moved is gone',
      },
    ],
  }),
};

function createCatalog(scenarios: readonly ScenarioDefinition[]): readonly ScenarioDefinition[] {
  const ids = new Set<string>();
  for (const scenario of scenarios) {
    if (ids.has(scenario.id)) {
      throw new Error(`Duplicate visual scenario ID: ${scenario.id}`);
    }
    ids.add(scenario.id);
  }
  return Object.freeze([...scenarios]);
}

export const VISUAL_CATALOG = createCatalog([
  ...ALL_SCREENS.flatMap((screen) => SCREEN_SCENARIOS[screen]),
  ...ACTIVE_OVERLAYS.flatMap((overlay) => OVERLAY_SCENARIOS[overlay]),
]);

const SCENARIO_BY_ID: ReadonlyMap<string, ScenarioDefinition> = new Map(
  VISUAL_CATALOG.map((scenario) => [scenario.id, scenario]),
);

export function listVisualScenarios(): readonly ScenarioDefinition[] {
  return VISUAL_CATALOG;
}

export function findVisualScenario(id: string): ScenarioDefinition | undefined {
  return SCENARIO_BY_ID.get(id);
}
