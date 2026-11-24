import { updateConfig } from '../config.js';
import { Role, type Config } from '../schema.js';

function fallbackRole(config: Config, agent: string, excludingRole: string): string {
  const preferred = Object.entries(config.roles)
    .find(([role, spec]) => role !== excludingRole && spec.preferredAgent === agent);
  return preferred?.[0] ?? 'implementer';
}

/**
 * Change the preferred agent for a role and keep the named roster coherent.
 *
 * `roles.*.preferredAgent` is the routing authority (asks, watchdog, start),
 * while `agents.*.role` drives health/board/MCP role discovery. Updating only
 * one side makes a reachable server tell the newly selected architect that it
 * is still an implementer, so both are changed atomically.
 */
export function setPreferredAgent(
  cwd: string,
  role: string,
  agent: string,
): { role: string; agent: string; previousAgent: string } {
  const nextAgent = agent.trim();
  if (!nextAgent) throw new Error('agent must not be empty');

  const parsedRole = Role.parse(role);
  let previousAgent = '';
  updateConfig(cwd, (config) => {
  const roleSpec = config.roles[parsedRole];
  if (!roleSpec) throw new Error(`Unknown role: ${role}`);
  previousAgent = roleSpec.preferredAgent;

  config.roles[parsedRole] = { ...roleSpec, preferredAgent: nextAgent };
  if (config.agents) {
    const target = config.agents[nextAgent];
    if (!target) throw new Error(`Unknown agent: ${nextAgent}`);

    // The architect may additionally be preferred for other roles.
    if (target.role !== 'architect' || parsedRole === 'architect') {
      config.agents[nextAgent] = { ...target, role: parsedRole };
    }
    if (previousAgent !== nextAgent) {
      const previous = config.agents[previousAgent];
      if (previous?.role === parsedRole) {
        config.agents[previousAgent] = {
          ...previous,
          role: Role.parse(fallbackRole(config, previousAgent, parsedRole)),
        };
      }
    }
  }

  });
  return { role: parsedRole, agent: nextAgent, previousAgent };
}
