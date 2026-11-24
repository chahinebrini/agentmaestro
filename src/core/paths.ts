import { existsSync } from 'fs';
import { dirname, join, parse } from 'path';

export type EntityType = 'tasks' | 'handoffs' | 'decisions' | 'memory' | 'messages' | 'asks' | 'status';

export function getAgentMaestroDir(cwd: string = process.cwd()): string {
  return join(cwd, '.agentmaestro');
}

/**
 * Walk up from `startCwd` to find the nearest directory that contains an
 * initialized AgentMaestro project (`.agentmaestro/agentmaestro.config.json`).
 * Returns the project root, or `undefined` if none is found.
 * This makes the CLI usable from any subdirectory of the project.
 */
export function findProjectRoot(startCwd: string = process.cwd()): string | undefined {
  let dir = startCwd;
  const { root } = parse(dir);
  while (true) {
    if (existsSync(join(dir, '.agentmaestro', 'agentmaestro.config.json'))) return dir;
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

export function getEntityDir(cwd: string, type: EntityType): string {
  return join(getAgentMaestroDir(cwd), type);
}

export function getCounterPath(cwd: string): string {
  return join(getAgentMaestroDir(cwd), '.counter.json');
}

export function getConfigPath(cwd: string): string {
  return join(getAgentMaestroDir(cwd), 'agentmaestro.config.json');
}

export function getIndexPath(cwd: string): string {
  return join(getAgentMaestroDir(cwd), '.index.sqlite');
}

export function getStatusPath(cwd: string): string {
  return join(getEntityDir(cwd, 'status'), 'latest.md');
}
