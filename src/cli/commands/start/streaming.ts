import { ensureHeadlessConfig, setupWorkflow } from '../../setup.js';
import { resolveRunConfig } from '../../build-overrides.js';
import { ensureHooksTrusted } from '../../hook-trust-prompt.js';
import { workflowOptsToCLIOverrides } from '../../../core/config/runtime/overrides/from-options.js';
import { serializeReadinessReportJson } from '../../../core/readiness/json.js';
import { writeHeadlessJsonRecord } from '../../../engine/events/public-json.js';
import { releasePreparedExecutionOwnership } from '../../../engine/runners/prepare-execution/prepared.js';
import { loadRememberedCatalog } from '../../bootstrap/discovery.js';
import { matches } from '../../../utils/error.js';
import { toErrorMessage } from '../../../utils/format/errors.js';
import { withJsonInvocation } from '../../headless/invocation.js';
import { prepareStartExecution } from './prepare.js';
import type { RequiredFeatureDispatchArgs } from './types.js';

/**
 * `--json` and `--plain` are two renderings of one headless run, so they share
 * this dispatch. Only the JSON rendering writes the readiness record on stdout;
 * `preparedExecutionOrThrow` prints a blocker report on stderr for both.
 */
export async function runHeadlessStart(
  args: RequiredFeatureDispatchArgs & { mode: 'json' | 'plain' },
): Promise<void> {
  const { deps, projectDir, feature, enrichedFeature, plannerContext, attachedInputs, opts, mode } =
    args;
  const setup = await setupWorkflow({ ...opts, project: projectDir });
  const selectedSkills = args.skillSelection?.selected;
  let effectiveConfig: ReturnType<typeof resolveRunConfig>;
  try {
    const initialInvocation = setup.needsSetup
      ? await ensureHeadlessConfig({ projectDir, overrides: workflowOptsToCLIOverrides(opts) })
      : undefined;
    await loadRememberedCatalog(projectDir);
    effectiveConfig = initialInvocation ?? resolveRunConfig({ projectDir, opts });
  } catch (err) {
    if (
      mode !== 'json' ||
      !(matches('config-validation-failed')(err) || matches('config-invalid-override')(err))
    ) {
      throw err;
    }
    writeHeadlessJsonRecord({
      type: 'error',
      message: toErrorMessage(err, { preserveLineBreaks: true }),
    });
    process.exitCode = 1;
    return;
  }
  await ensureHooksTrusted({
    projectDir,
    hooks: effectiveConfig.config.hooks,
    allowHooks: opts.allowHooks ?? false,
  });
  await withJsonInvocation(mode === 'json', async (invocation) => {
    const execution = await prepareStartExecution({
      projectDir,
      feature: enrichedFeature ?? feature,
      plannerContext,
      ...(attachedInputs !== undefined && { attachedInputs }),
      opts,
      effectiveConfig,
      transport: 'headless',
      signal: invocation?.signal,
      emitReadiness: (report, ref) =>
        invocation?.open({ ref, report: serializeReadinessReportJson(report) }),
      ...(deps.prepareExecution !== undefined && { prepare: deps.prepareExecution }),
    });
    releasePreparedExecutionOwnership(execution);
    await deps.runHeadless({
      prepared: execution,
      invocationSignal: invocation?.signal,
      ...(mode === 'plain' && { plain: true }),
      ...(selectedSkills !== undefined && { selectedSkills }),
      ...(opts.onSeatDown !== undefined && { onSeatDown: opts.onSeatDown }),
      ...(opts.allowUnverifiedAuth === true && { allowUnverifiedAuth: true }),
      ...(opts.allowProtectedWrites === true && { allowProtectedWrites: true }),
    });
  });
}
