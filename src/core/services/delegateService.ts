import { loadConfig } from '../config.js';
import { Index } from '../index.js';
import { createHandoff } from './handoffService.js';
import type { Handoff } from '../schema.js';
import type { IndexEntry } from '../index.js';

export interface DelegationSuggestion {
  task: IndexEntry;
  role: string;
  preferredAgent: string;
}

export function suggestDelegation(cwd: string): DelegationSuggestion | null {
  const config = loadConfig(cwd);
  const index = new Index(cwd);
  const openTasks = index.list('task', { status: 'open' });
  index.close();

  if (openTasks.length === 0) return null;

  const task = openTasks[0];
  const role = task.role ?? 'implementer';
  const preferredAgent = config.roles[role]?.preferredAgent ?? config.roles.architect?.preferredAgent;
  if (!preferredAgent) return null; // no team yet
  return { task, role, preferredAgent };
}

export function autoDelegate(cwd: string): Handoff | null {
  const suggestion = suggestDelegation(cwd);
  if (!suggestion) return null;
  return createHandoff(cwd, {
    fromRole: 'user',
    toRole: suggestion.role,
    toAgent: suggestion.preferredAgent,
    taskId: suggestion.task.id,
    summary: `Delegate ${suggestion.task.id} to ${suggestion.role}`,
    context: `Task "${suggestion.task.title}" should be handled by ${suggestion.preferredAgent} in ${suggestion.role} role.`,
  });
}
