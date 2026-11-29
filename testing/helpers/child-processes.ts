import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';

/** Runs `run` and gives the arguments of each child process it started, the command left out. */
export async function childProcessArgs<T>(
  run: () => Promise<T>,
): Promise<{ result: T; args: string[][] }> {
  const spawned: ChildProcess[] = [];
  const onSpawn = (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'process' in message) {
      if (message.process instanceof ChildProcess) spawned.push(message.process);
    }
  };
  subscribe('child_process', onSpawn);
  try {
    const result = await run();
    return { result, args: spawned.map((child) => child.spawnargs.slice(1)) };
  } finally {
    unsubscribe('child_process', onSpawn);
  }
}
