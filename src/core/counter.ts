import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync } from 'fs';
import { getAgentMaestroDir, getCounterPath } from './paths.js';

const prefixes: Record<string, string> = {
  task: 'TSK',
  handoff: 'HOF',
  decision: 'DEC',
  memory: 'MEM',
  message: 'MSG',
  ask: 'ASK',
};

export type CounterType = keyof typeof prefixes;

const COUNTER_LOCK_WAIT_MS = 10_000;
const COUNTER_STALE_LOCK_MS = 2_000;

export function getNextId(cwd: string, type: CounterType): string {
  const path = getCounterPath(cwd);
  const lock = `${path}.lock`;
  mkdirSync(getAgentMaestroDir(cwd), { recursive: true });
  // mkdir is atomic on the filesystem: concurrent creators cannot both enter
  // the read/increment/write critical section.
  const startedAt = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      let lockAge = 0;
      try {
        lockAge = Date.now() - statSync(lock).mtimeMs;
      } catch (statError: any) {
        if (statError?.code !== 'ENOENT') throw statError;
        continue;
      }
      if (lockAge >= COUNTER_STALE_LOCK_MS) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - startedAt >= COUNTER_LOCK_WAIT_MS) {
        throw new Error(`Counter lock did not become available: ${lock}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const counters: Record<string, number> = existsSync(path)
      ? JSON.parse(readFileSync(path, 'utf-8'))
      : {};
    const next = (counters[type] ?? 0) + 1;
    counters[type] = next;
    writeFileSync(path, JSON.stringify(counters, null, 2));
    return `${prefixes[type]}-${String(next).padStart(4, '0')}`;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
