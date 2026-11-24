import { loadConfig } from '../config.js';
import { listTasks } from './taskService.js';

/** One agent in the team, resolved from the roster (config.agents) with a
 *  fallback to whatever agents actually touched tasks. */
export interface RosterEntry {
  name: string;
  role: string;
  model?: string;
  kind?: string;
  description?: string;
  budgetEur?: number;
  dispatch: 'loop' | 'architect';
}

/**
 * The team roster: the named agents from `config.agents` if configured,
 * otherwise one entry per agent that has touched a task (assignedTo / doneBy),
 * so the board/budget views work even before a roster is filled in.
 */
export function getRoster(cwd: string): RosterEntry[] {
  const config = loadConfig(cwd);

  if (config.agents && Object.keys(config.agents).length > 0) {
    const preferredRole = new Map<string, string>();
    for (const [role, spec] of Object.entries(config.roles)) {
      // Architect is authoritative when one agent is preferred for several
      // roles (the default Claude config also prefers it as reviewer).
      if (!preferredRole.has(spec.preferredAgent) || role === 'architect') {
        preferredRole.set(spec.preferredAgent, role);
      }
    }
    return Object.entries(config.agents).map(([name, a]) => ({
      name,
      role: preferredRole.get(name) ?? a.role,
      model: a.model,
      kind: a.kind,
      description: a.description,
      budgetEur: a.budgetEur,
      dispatch: a.dispatch,
    }));
  }

  // Fallback: derive from tasks + the role config's preferred agents.
  const names = new Set<string>();
  for (const [, cfg] of Object.entries(config.roles)) names.add(cfg.preferredAgent);
  const roleByAgent = new Map<string, string>();
  for (const [role, cfg] of Object.entries(config.roles)) roleByAgent.set(cfg.preferredAgent, role);

  for (const t of listTasks(cwd)) {
    if (t.assignedTo) names.add(t.assignedTo);
  }

  return Array.from(names).map((name) => {
    return { name, role: roleByAgent.get(name) ?? 'implementer', dispatch: 'loop' };
  });
}
