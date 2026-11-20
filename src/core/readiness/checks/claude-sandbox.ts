import { resolveBareCommandOnPath } from '../../../lib/process/command-path.js';
import { absolutePathEntries } from '../../../lib/process/spawn/child-env.js';
import { resolveImplementerProfiles } from '../../config/accessors/implementer-profiles.js';
import type { Config } from '../../schemas/config.js';
import type { ReadinessCheck } from '../types.js';

/** What Claude Code's sandbox needs on Linux. macOS ships `sandbox-exec`, so it needs nothing. */
const LINUX_SANDBOX_PROGRAMS = ['bwrap', 'socat'] as const;

const SANDBOX_FIX =
  'Install bubblewrap and socat (for example `sudo apt-get install bubblewrap socat`), then run `splitbrief doctor` again. On Ubuntu 24.04 and later, bwrap also needs an AppArmor profile that allows user namespaces.';

/**
 * Whether `program` is on the PATH the seat finds it on. The seat's PATH keeps only absolute
 * entries, so a relative or empty entry, which resolves against the project, does not count.
 */
export function isOnSeatPath(
  program: string,
  projectDir: string,
  path: string | undefined = process.env['PATH'],
): boolean {
  const seatPath = absolutePathEntries(path);
  return seatPath !== '' && resolveBareCommandOnPath(program, projectDir, seatPath) !== null;
}

export function buildClaudeSandboxChecks(
  config: Config,
  host: Readonly<{ platform: NodeJS.Platform; isOnPath: (program: string) => boolean }>,
): ReadinessCheck[] {
  if (host.platform !== 'linux') return [];
  let profiles: ReturnType<typeof resolveImplementerProfiles>['profiles'];
  try {
    profiles = resolveImplementerProfiles(config).profiles;
  } catch {
    // The runner checks already report a broken profile setting.
    return [];
  }
  const hasClaudeBuild = profiles.some(
    (profile) => profile.config.kind === 'cli' && profile.config.tool === 'claude-code',
  );
  if (!hasClaudeBuild) return [];
  const missing = LINUX_SANDBOX_PROGRAMS.filter((program) => !host.isOnPath(program));
  const metadata = { tool: 'claude-code', required: [...LINUX_SANDBOX_PROGRAMS], missing };
  if (missing.length === 0) {
    return [
      {
        id: 'runners.sandbox.claude-code',
        severity: 'ok',
        summary: 'Claude Code sandbox programs bwrap and socat are on PATH.',
        metadata,
      },
    ];
  }
  return [
    {
      id: 'runners.sandbox.claude-code',
      severity: 'warning',
      summary: `Claude Code sandbox cannot start: ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not on PATH.`,
      details: ['Commands Claude Code permits can run without its OS sandbox.'],
      fix: SANDBOX_FIX,
      metadata,
    },
  ];
}
