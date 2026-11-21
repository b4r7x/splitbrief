import { createElement } from 'react';
import { commandStartRecovery } from '../../../app/screens/home.js';
import { panelModel } from '../../../components/preparation-problem.js';
import { App } from '../../../app/root.js';
import { assertInteractiveTty, setupWorkflow } from '../../setup.js';
import { initStoresForTuiMount } from '../../bootstrap/init.js';
import { routerStore } from '../../../stores/navigation/router.js';
import { CHECKING_TOOLS_STAGE, preparationStore } from '../../../stores/navigation/preparation.js';
import { closeApprovalPrompt, openApprovalPrompt } from '../../../stores/prompts/approval.js';
import { readRunRecord } from '../../../core/sessions/run/record-io.js';
import {
  releasePreparedExecutionOwnership,
  type PreparationOutcome,
} from '../../../engine/runners/prepare-execution/prepared.js';
import { prepareStartOutcome } from './prepare.js';
import { preparedExecutionOrThrow } from '../../preparation.js';
import type { InteractiveDispatchArgs } from './types.js';
import { configStore } from '../../../stores/project/config.js';
import { skillsStore } from '../../../stores/project/skills.js';

export async function runInteractiveStart(args: InteractiveDispatchArgs): Promise<void> {
  const { deps, projectDir, feature, enrichedFeature, plannerContext, attachedInputs, opts } = args;
  const { skillSelection } = args;
  assertInteractiveTty('use --json or --plain');
  const { useFullscreen, useMouse, useHover, needsSetup } = await setupWorkflow({
    ...opts,
    project: projectDir,
  });
  const { awaitDiscovery } = await initStoresForTuiMount(projectDir, opts, {
    scanSkills: skillSelection === undefined,
  });
  if (skillSelection !== undefined) {
    skillsStore.setAvailable(skillSelection.available);
    skillsStore.setSelected(new Set(skillSelection.selected.map((skill) => skill.id)));
  }

  const unmountInk = new AbortController();
  const renderOptions = {
    fullscreen: useFullscreen,
    mouse: useMouse,
    hover: useHover,
    projectDir,
    unmountSignal: unmountInk.signal,
  };

  const mountInk = () => deps.renderApp(createElement(App), renderOptions);
  const finishBootstrap = () => awaitDiscovery;

  if (needsSetup) {
    routerStore.init({
      screen: 'setup',
      onComplete: feature ? 'workflow' : 'home',
      feature: enrichedFeature ?? feature,
      plannerContext,
      ...(attachedInputs !== undefined && { attachedInputs }),
      allowRepoRunners: opts.allowRepoRunners ?? false,
    });
    await Promise.all([mountInk(), finishBootstrap()]);
    return;
  }

  if (feature) {
    // Mount Ink on home before runner preparation finishes so cold-discovery
    // feedback is visible instead of a silent terminal during the first check.
    const requestedFeature = enrichedFeature ?? feature;
    routerStore.init({ screen: 'home' });
    const inkPromise = mountInk();
    // Restore Ink's alternate screen before printing a launch failure as prose.
    const releaseTerminal = async (): Promise<void> => {
      unmountInk.abort();
      await Promise.allSettled([inkPromise]);
    };
    let outcome: PreparationOutcome | undefined;
    let commandAttempt: number | undefined;
    function begin(isRetry: boolean): ReturnType<typeof preparationStore.submit> {
      const recovery = {
        retry: async () => {
          const state = preparationStore.get();
          if (state.kind !== 'blocked' && state.kind !== 'failed') return;
          if (state.attempt === launch.attempt) await begin(true).promise;
        },
        cancel: () => {
          if (preparationStore.cancel(launch.attempt)) closeApprovalPrompt();
        },
      };
      const launch = preparationStore.submit({
        origin: 'start',
        stage: CHECKING_TOOLS_STAGE,
        prepare: async (signal) => {
          const result = await prepareStartOutcome({
            projectDir,
            feature: requestedFeature,
            plannerContext,
            ...(attachedInputs !== undefined && { attachedInputs }),
            opts,
            transport: 'interactive',
            emitReadiness: () => {},
            // Ink owns the terminal. Runner trust is asked in Home's preparation panel.
            onTieredApproval: openApprovalPrompt,
            signal,
            ...(deps.prepareExecution !== undefined && { prepare: deps.prepareExecution }),
          });
          if (!isRetry) {
            outcome = result;
            if (
              !signal.aborted &&
              result.kind === 'blocked' &&
              panelModel(result)?.isolationRepair
            ) {
              commandStartRecovery.set(launch.attempt, recovery);
            }
          }
          return result;
        },
        onPrepared: (execution) => {
          releasePreparedExecutionOwnership(execution);
          routerStore.navigate({
            to: 'workflow',
            run: readRunRecord(execution.session.ref, configStore.reviewNone()),
            execution: { kind: 'local', prepared: execution },
          });
        },
        onAbandoned: closeApprovalPrompt,
      });
      if (commandAttempt !== undefined) commandStartRecovery.delete(commandAttempt);
      commandAttempt = launch.attempt;
      if (isRetry) commandStartRecovery.set(launch.attempt, recovery);
      return launch;
    }
    const launch = begin(false);
    // A start or continue submitted from the TUI while this one was checking owns the mount now,
    // so a superseded or cancelled attempt only settles; the coordinator has rolled its receipt back.
    const launchPromise = launch.promise.then(async () => {
      const state = preparationStore.get();
      if (state.kind !== 'blocked' && state.kind !== 'failed') return;
      if (state.attempt !== launch.attempt || commandStartRecovery.has(launch.attempt)) return;
      await releaseTerminal();
      if (outcome !== undefined && outcome.kind !== 'prepared') {
        preparedExecutionOrThrow(outcome, 'prose');
      }
      if (state.kind === 'failed') throw state.error;
    });
    try {
      await Promise.all([inkPromise, finishBootstrap(), launchPromise]);
    } finally {
      if (commandAttempt !== undefined) {
        preparationStore.cancel(commandAttempt);
        commandStartRecovery.delete(commandAttempt);
      }
    }
    return;
  }

  await Promise.all([mountInk(), finishBootstrap()]);
}
