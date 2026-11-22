import type { Config } from '../../../../core/schemas/config.js';
import type { WorkflowState } from '../../../../core/schemas/workflow/state.js';
import { runInProcessScope } from '../../../../lib/process/registry.js';
import { countNoun } from '../../../../utils/pluralize.js';
import { boundEngineEventForConsumer } from '../../../events/bound.js';
import { createEventBus } from '../../../events/bus.js';
import { createJsonlSink } from '../../../events/sinks/jsonl.js';
import { createStdoutJsonSink } from '../../../events/sinks/stdout-json.js';
import { createStdoutTextSink } from '../../../events/sinks/stdout-text.js';
import { createLoggerSink } from '../../../events/sinks/logger.js';
import { createCallEvidenceSink } from '../../summary/call-evidence.js';
import type { EventBus } from '../../../events/types.js';
import { createHookSink } from '../../../hooks/sink.js';
import type { HookContext } from '../../../hooks/types.js';
import type { RunWorkflowOptions } from './options.js';

const runSinks = new WeakMap<
  EventBus,
  { unsubs: Array<() => void>; failureHooks: Set<Promise<void>> }
>();

export async function drainRunFailureHooks(bus: EventBus): Promise<void> {
  const pending = runSinks.get(bus)?.failureHooks;
  if (pending !== undefined) await Promise.all(pending);
}

export type AttachRunSinksInput = {
  opts: Pick<
    RunWorkflowOptions,
    'eventBus' | 'failureHookScope' | 'tuiSink' | 'headless' | 'plain' | '_eventSink' | 'signal'
  >;
  config: Config;
  projectDir: string;
  sessionId: string;
  getTrackedState?: (() => WorkflowState | undefined) | undefined;
};

/** Returns the run's bus with every configured sink subscribed; sinks from a prior run on the same bus are unsubscribed first. */
export function attachRunSinks(input: AttachRunSinksInput): EventBus {
  const { opts, config, projectDir, sessionId, getTrackedState } = input;
  const bus = opts.eventBus ?? createEventBus();
  const prev = runSinks.get(bus);
  if (prev) {
    for (const unsub of prev.unsubs) unsub();
  }
  const unsubs: Array<() => void> = [];
  const failureHooks = prev?.failureHooks ?? new Set<Promise<void>>();
  const { failureHookScope } = opts;
  if (opts.tuiSink) unsubs.push(bus.subscribe(opts.tuiSink));
  unsubs.push(
    bus.subscribe(
      createJsonlSink({
        projectDir,
        sessionId,
        onDegraded: (warning) => bus.publish(warning),
      }),
    ),
  );
  unsubs.push(bus.subscribe(createLoggerSink()));
  // The run's own per-call usage record, kept in memory so the summary reads what
  // the run observed rather than what reached the log in time.
  unsubs.push(bus.subscribe(createCallEvidenceSink({ projectDir, sessionId })));
  // `--plain` renders the same stream as text on the same stdout, so exactly one
  // of the two stdout sinks is ever installed.
  if (opts.headless) {
    unsubs.push(bus.subscribe(opts.plain ? createStdoutTextSink() : createStdoutJsonSink()));
    if (opts.plain === true) {
      unsubs.push(
        bus.subscribe((event) => {
          if (event.type === 'planner_attachments_dropped') {
            process.stderr.write(
              `${countNoun(event.count, 'image')} dropped: the planner takes no images.\n`,
            );
            return;
          }
          if (event.type !== 'warning' && event.type !== 'info') return;
          const bounded = boundEngineEventForConsumer(event, 'stdout-text');
          if (bounded.type === 'warning' || bounded.type === 'info')
            process.stderr.write(`${bounded.message}\n`);
        }),
      );
    }
  }
  if (opts._eventSink) unsubs.push(bus.subscribe(opts._eventSink));
  if (config.hooks)
    unsubs.push(
      bus.subscribe(
        createHookSink(
          config.hooks,
          (): HookContext => ({
            projectDir,
            workspaceDir: getTrackedState?.()?.workspace?.path ?? projectDir,
            sessionId,
            // A hook that fires after a stop, such as on_halt, runs to its end.
            ...(opts.signal?.aborted === false && { signal: opts.signal }),
          }),
          bus,
          failureHookScope === undefined
            ? undefined
            : (run) => {
                if (opts.signal?.aborted) {
                  void run();
                  return;
                }
                const pending = runInProcessScope(failureHookScope, run);
                failureHooks.add(pending);
                void pending.then(() => failureHooks.delete(pending));
              },
        ),
      ),
    );
  runSinks.set(bus, { unsubs, failureHooks });
  return bus;
}
