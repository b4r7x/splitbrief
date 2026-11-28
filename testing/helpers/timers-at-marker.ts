import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Writes a preload for `node --import` and returns its path. In the child, the timers of `delayMs`
 * that are pending when `marker` appears fire once, at that moment. Every other timer, and every
 * timer armed after the marker, runs on the real clock. A timer up to one second shorter counts as
 * one of `delayMs`: an owner that measures from an earlier `Date.now()` arms only the rest.
 */
export function writeTimersAtMarkerPreload(
  dir: string,
  { delayMs, marker }: Readonly<{ delayMs: number; marker: string }>,
): string {
  const path = join(dir, 'timers-at-marker.mjs');
  writeFileSync(
    path,
    `import { existsSync } from 'node:fs';
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
const pending = new Map();
globalThis.setTimeout = (fire, ms, ...args) => {
  if (!(ms > ${delayMs - 1000} && ms <= ${delayMs})) return realSetTimeout(fire, ms, ...args);
  const run = () => {
    pending.delete(timer);
    fire(...args);
  };
  const timer = realSetTimeout(run, ms);
  pending.set(timer, run);
  return timer;
};
globalThis.clearTimeout = (timer) => {
  pending.delete(timer);
  realClearTimeout(timer);
};
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(marker)})) return;
  clearInterval(poll);
  Object.assign(globalThis, { setTimeout: realSetTimeout, clearTimeout: realClearTimeout });
  for (const [timer, run] of pending) {
    realClearTimeout(timer);
    run();
  }
}, 5);
poll.unref();
`,
  );
  return path;
}
