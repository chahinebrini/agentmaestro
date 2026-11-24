import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { loadConfig, updateConfig } from '../config.js';
import { AgentCli, AgentConfigSchema, AgentDispatch, DisplayName, OWNER, OrgNodeSchema, Role, type AgentConfig, type Config, type OrgNode } from '../schema.js';
import { listTasks, updateTask } from './taskService.js';

/**
 * The team lives in the config and nowhere else: `agents` (who exists), `org` (who
 * reports to whom) and `roles` (who is preferred for a role). Every change goes
 * through `changeTeam`, which validates the result before anything is written.
 */

export const ROOT_ID = OWNER;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
// Role names address "whoever holds the role"; the rest would break plain objects.
const RESERVED = new Set<string>([...Role.options, OWNER, 'agentmaestro', ...Object.getOwnPropertyNames(Object.prototype).map((n) => n.toLowerCase())]);
const PROVIDER_BY_CLI: Record<string, string | undefined> = { claude: 'anthropic', codex: 'openai', kimi: 'moonshot' };

/** A problem the caller can fix; its message is safe to show. */
export class TeamError extends Error {}

const lower = (value: string) => value.toLowerCase();
const errorText = (err: unknown) => err instanceof z.ZodError
  ? err.issues.map((i) => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ')
  : err instanceof Error ? err.message : String(err);

export function findAgent(config: Config, name: string): string | undefined {
  const key = lower(name.trim());
  for (const [canonical, agent] of Object.entries(config.agents ?? {})) {
    if (lower(canonical) === key || agent.aliases.some((alias) => lower(alias) === key)) return canonical;
  }
  return undefined;
}

function requireAgent(config: Config, name: string): string {
  const found = findAgent(config, name);
  if (!found) throw new TeamError(`Unknown agent "${name}". Known agents: ${Object.keys(config.agents ?? {}).join(', ') || 'none'}`);
  return found;
}

function nameProblem(name: string): string | undefined {
  if (!NAME.test(name)) return `"${name}" is not a valid name: use 1-40 letters, digits, ".", "_" or "-", starting with a letter or digit`;
  if (RESERVED.has(lower(name))) return `"${name}" is reserved, choose another name`;
  return undefined;
}

/** Everything wrong with the team, in plain words. Empty list = valid. */
export function validateTeam(config: Pick<Config, 'agents' | 'org' | 'roles'>): string[] {
  const problems: string[] = [];
  const agents = Object.entries(config.agents ?? {});
  const org = config.org ?? [];
  if (agents.length === 0 && org.length === 0) return problems; // no team yet

  const seen = new Map<string, string>();
  for (const [name, agent] of agents) {
    for (const candidate of [name, ...agent.aliases]) {
      const problem = nameProblem(candidate);
      if (problem) problems.push(problem);
      const other = seen.get(lower(candidate));
      if (other !== undefined) problems.push(`"${candidate}" is used more than once (${other} and ${name})`);
      seen.set(lower(candidate), name);
    }
  }

  const architects = agents.filter(([, agent]) => agent.role === 'architect').map(([name]) => name);
  if (architects.length !== 1) {
    problems.push(architects.length === 0 ? 'the team needs an architect' : `the team must have exactly one architect, found: ${architects.join(', ')}`);
  } else if (config.roles.architect?.preferredAgent !== architects[0]) {
    problems.push(`roles.architect must point to ${architects[0]}`);
  }
  for (const [role, spec] of Object.entries(config.roles)) {
    if (!Object.hasOwn(config.agents ?? {}, spec.preferredAgent)) problems.push(`role "${role}" points to unknown agent "${spec.preferredAgent}"`);
  }

  const byId = new Map<string, OrgNode>();
  const linked = new Map<string, string>();
  for (const node of org) {
    if (byId.has(node.id)) problems.push(`position "${node.id}" exists more than once`);
    byId.set(node.id, node);
    if (node.agent) {
      if (!Object.hasOwn(config.agents ?? {}, node.agent)) problems.push(`position "${node.id}" refers to unknown agent "${node.agent}"`);
      if (linked.has(node.agent)) problems.push(`agent "${node.agent}" has more than one position`);
      linked.set(node.agent, node.id);
    }
  }
  for (const [name] of agents) if (!linked.has(name)) problems.push(`agent "${name}" has no position in the team tree`);

  const roots = org.filter((node) => !node.parentId);
  if (roots.length !== 1) problems.push(`the team tree must have exactly one root, found ${roots.length}`);
  for (const node of org) {
    if (node.parentId && !byId.has(node.parentId)) problems.push(`position "${node.id}" reports to unknown position "${node.parentId}"`);
    const path = new Set<string>();
    let current: OrgNode | undefined = node;
    while (current?.parentId) {
      if (path.has(current.id)) {
        problems.push(`"${node.label}" reports to itself (cycle)`);
        break;
      }
      path.add(current.id);
      current = byId.get(current.parentId);
    }
  }
  return [...new Set(problems)];
}

/** Keep `roles` consistent: existing choices stay while valid, gaps are filled. */
function refreshRoles(config: Config): void {
  const agents = Object.entries(config.agents ?? {});
  const architect = agents.find(([, agent]) => agent.role === 'architect')?.[0];
  if (!architect) return;
  const roles: Config['roles'] = {};
  for (const role of Role.options) {
    const holder = config.roles[role]?.preferredAgent;
    const next = role === 'architect'
      ? architect
      : holder && config.agents?.[holder]?.role === role
        ? holder
        : agents.find(([, agent]) => agent.role === role)?.[0] ?? architect;
    roles[role] = { ...config.roles[role], preferredAgent: next };
  }
  config.roles = roles;
}

function ensureRoot(config: Config): OrgNode {
  config.org ??= [];
  const root = config.org.find((node) => !node.parentId);
  if (root) return root;
  const created: OrgNode = { id: ROOT_ID, label: 'Owner', role: 'Owner', title: 'Sets direction and decides escalated questions' };
  config.org.unshift(created);
  return created;
}

function checkTeam(config: Config): void {
  const problems = validateTeam(config);
  if (problems.length) throw new TeamError(`Invalid team: ${problems.join('; ')}`);
}

function changeTeam(cwd: string, change: (config: Config) => void): Config {
  return updateConfig(cwd, (config) => {
    try {
      change(config);
      refreshRoles(config);
    } catch (err) {
      if (err instanceof z.ZodError) throw new TeamError(errorText(err));
      throw err;
    }
    checkTeam(config);
  });
}

/** Turn a parent given as agent name, position id or "owner" into a position id. */
function resolveParent(config: Config, parent: string): string {
  const org = config.org ?? [];
  if (lower(parent) === OWNER) return ensureRoot(config).id;
  const agent = findAgent(config, parent);
  const node = org.find((n) => (agent && n.agent === agent) || n.id === parent);
  if (!node) throw new TeamError(`Unknown position "${parent}"`);
  return node.id;
}

function freeNodeId(config: Config, name: string): string {
  const taken = new Set((config.org ?? []).map((node) => node.id));
  let id = `agent:${name}`;
  for (let i = 2; taken.has(id); i += 1) id = `agent:${name}:${i}`;
  return id;
}

export interface AgentInput {
  name: string;
  role?: string;
  cli?: string;
  model?: string;
  title?: string;
  parent?: string;
  dispatch?: string;
}

const AgentFields = z.object({
  name: z.string().trim().optional(),
  role: Role.optional(),
  cli: AgentCli.optional(),
  model: z.string().trim().max(60).optional(),
  title: z.string().trim().max(200).optional(),
  parent: z.string().trim().min(1).optional(),
  dispatch: AgentDispatch.optional(),
}).strict();

function parseFields(input: unknown): z.infer<typeof AgentFields> {
  const result = AgentFields.safeParse(input);
  if (!result.success) throw new TeamError(errorText(result.error));
  return result.data;
}

function setCli(agent: AgentConfig, cli: z.infer<typeof AgentCli>): void {
  agent.cli = cli;
  agent.kind = PROVIDER_BY_CLI[cli];
}

/** Make `name` the only architect; the previous one becomes an implementer. */
function promote(config: Config, name: string): void {
  for (const [other, agent] of Object.entries(config.agents ?? {})) {
    if (other !== name && agent.role === 'architect') agent.role = 'implementer';
  }
  config.agents![name]!.role = 'architect';
}

export function addAgent(cwd: string, input: AgentInput): Config {
  const fields = parseFields(input);
  const name = fields.name ?? '';
  return changeTeam(cwd, (config) => {
    const problem = nameProblem(name);
    if (problem) throw new TeamError(problem);
    const existing = findAgent(config, name);
    if (existing) throw new TeamError(`"${name}" already exists${existing === name ? '' : ` (as ${existing})`}`);
    config.agents ??= {};
    const first = Object.keys(config.agents).length === 0;
    const agent = AgentConfigSchema.parse({
      role: first ? 'architect' : 'implementer',
      dispatch: fields.dispatch ?? 'loop',
      model: fields.model || undefined,
      description: fields.title || undefined,
    });
    setCli(agent, fields.cli ?? 'other');
    const root = ensureRoot(config);
    const architect = Object.entries(config.agents).find(([, a]) => a.role === 'architect')?.[0];
    const parentId = fields.parent
      ? resolveParent(config, fields.parent)
      : config.org!.find((n) => n.agent && n.agent === architect)?.id ?? root.id;
    config.agents[name] = agent;
    config.org!.push({ id: freeNodeId(config, name), label: name, agent: name, parentId });
    if (fields.role === 'architect') promote(config, name);
    else if (fields.role && !first) agent.role = fields.role;
    else if (fields.role) throw new TeamError('The first agent has to be the architect');
  });
}

export function editAgent(cwd: string, current: string, input: Partial<AgentInput>): Config {
  const fields = parseFields(input);
  let renamed: { from: string; to: string } | undefined;
  const config = changeTeam(cwd, (draft) => {
    let name = requireAgent(draft, current);
    const agent = draft.agents![name]!;
    if (fields.cli) setCli(agent, fields.cli);
    if (fields.model !== undefined) agent.model = fields.model || undefined;
    if (fields.title !== undefined) agent.description = fields.title || undefined;
    if (fields.dispatch) agent.dispatch = fields.dispatch;
    if (fields.role === 'architect') promote(draft, name);
    else if (fields.role && agent.role === 'architect') throw new TeamError(`${name} is the architect. Make another agent the architect first.`);
    else if (fields.role) agent.role = fields.role;

    if (fields.name && fields.name !== name) {
      const to = fields.name;
      const problem = nameProblem(to);
      if (problem) throw new TeamError(problem);
      const owner = findAgent(draft, to);
      if (owner && owner !== name) throw new TeamError(`"${to}" is already used by ${owner}`);
      const aliases = [...agent.aliases, name].filter((alias) => lower(alias) !== lower(to));
      draft.agents = Object.fromEntries(Object.entries(draft.agents!).map(([key, value]) => key === name
        ? [to, { ...agent, aliases: [...new Set(aliases)] }]
        : [key, value]));
      for (const node of draft.org ?? []) {
        if (node.agent !== name) continue;
        node.agent = to;
        if (node.label === name) node.label = to;
      }
      for (const spec of Object.values(draft.roles)) if (spec.preferredAgent === name) spec.preferredAgent = to;
      renamed = { from: name, to };
      name = to;
    }
    if (fields.parent) reparent(draft, name, fields.parent);
  });
  // Unfinished tasks follow the new name; finished ones keep their history and
  // resolve through the alias.
  if (renamed) replaceInActiveTasks(cwd, renamed.from, renamed.to, false);
  return config;
}

function reparent(config: Config, name: string, parent: string): void {
  const node = config.org?.find((n) => n.agent === name);
  if (!node) throw new TeamError(`${name} has no position in the team tree`);
  const parentId = resolveParent(config, parent);
  const below = new Set([node.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const n of config.org ?? []) if (n.parentId && below.has(n.parentId) && !below.has(n.id)) { below.add(n.id); grew = true; }
  }
  if (below.has(parentId)) throw new TeamError(`${name} cannot report to itself or to someone below it (cycle)`);
  node.parentId = parentId;
}

export function moveAgent(cwd: string, name: string, parent: string): Config {
  return changeTeam(cwd, (config) => reparent(config, requireAgent(config, name), parent));
}

const ACTIVE = new Set(['open', 'in_progress', 'review']);

function activeTasks(cwd: string, names: Set<string>) {
  return listTasks(cwd).filter((task) => ACTIVE.has(String(task.status))
    && [task.assignedTo, task.claimedBy, task.reviewer].some((who) => who && names.has(lower(String(who)))));
}

function replaceInActiveTasks(cwd: string, from: string, to: string, release: boolean): void {
  for (const task of activeTasks(cwd, new Set([lower(from)]))) {
    const is = (who: unknown) => typeof who === 'string' && lower(who) === lower(from);
    updateTask(cwd, task.id, {
      ...(is(task.assignedTo) ? { assignedTo: to } : {}),
      ...(is(task.reviewer) ? { reviewer: to } : {}),
      ...(is(task.claimedBy) ? { claimedBy: release ? undefined : to } : {}),
      // Running work of a removed agent has to be picked up by the new one.
      ...(release && task.status === 'in_progress' && is(task.claimedBy) ? { status: 'open' as const } : {}),
    });
  }
}

export function removeAgent(cwd: string, name: string, options: { reassign?: string } = {}): Config {
  let reassigned: { names: string[]; to: string } | undefined;
  const config = changeTeam(cwd, (draft) => {
    const agent = requireAgent(draft, name);
    const entry = draft.agents![agent]!;
    if (entry.role === 'architect') throw new TeamError(`${agent} is the architect. Make another agent the architect first.`);
    const names = [agent, ...entry.aliases];
    const tasks = activeTasks(cwd, new Set(names.map(lower)));
    if (tasks.length) {
      if (!options.reassign) {
        throw new TeamError(`${agent} still has unfinished tasks (${tasks.map((t) => t.id).join(', ')}). Pass --reassign <name> to hand them over.`);
      }
      const to = requireAgent(draft, options.reassign);
      if (to === agent) throw new TeamError('Tasks cannot be handed over to the agent being removed');
      reassigned = { names, to };
    }
    const node = draft.org?.find((n) => n.agent === agent);
    if (node) {
      draft.org = draft.org!.filter((n) => n !== node);
      for (const child of draft.org) if (child.parentId === node.id) child.parentId = node.parentId;
    }
    delete draft.agents![agent];
  });
  if (reassigned) for (const old of reassigned.names) replaceInActiveTasks(cwd, old, reassigned.to, true);
  return config;
}

export function setOwnerLabel(cwd: string, label: string): Config {
  const parsed = DisplayName.safeParse(label);
  if (!parsed.success) throw new TeamError(`owner name: ${errorText(parsed.error)}`);
  return changeTeam(cwd, (config) => {
    if (!config.agents || Object.keys(config.agents).length === 0) throw new TeamError('Set up a team first');
    ensureRoot(config).label = parsed.data;
  });
}

export function setDisplayName(cwd: string, name: string): Config {
  const parsed = DisplayName.safeParse(name);
  if (!parsed.success) throw new TeamError(`display name: ${errorText(parsed.error)}`);
  return updateConfig(cwd, (config) => { config.displayName = parsed.data; });
}

// ─── Templates ───────────────────────────────────────────────────────────────

interface TemplateAgent { name: string; role: z.infer<typeof Role>; cli: z.infer<typeof AgentCli>; title: string }

export const TEAM_TEMPLATES: Record<string, { summary: string; agents: TemplateAgent[] }> = {
  solo: {
    summary: 'One architect who also implements',
    agents: [{ name: 'lead', role: 'architect', cli: 'claude', title: 'Plans, implements and closes tasks' }],
  },
  pair: {
    summary: 'An architect and an implementer',
    agents: [
      { name: 'lead', role: 'architect', cli: 'claude', title: 'Plans, reviews and closes tasks' },
      { name: 'dev-1', role: 'implementer', cli: 'codex', title: 'Implements tasks' },
    ],
  },
  team: {
    summary: 'An architect, two implementers, a reviewer and a tester',
    agents: [
      { name: 'lead', role: 'architect', cli: 'claude', title: 'Plans, reviews and closes tasks' },
      { name: 'dev-1', role: 'implementer', cli: 'codex', title: 'Implements tasks' },
      { name: 'dev-2', role: 'implementer', cli: 'kimi', title: 'Implements tasks' },
      { name: 'critic', role: 'reviewer', cli: 'claude', title: 'Reviews submissions before the architect decides' },
      { name: 'qa', role: 'tester', cli: 'codex', title: 'Tests submitted work' },
    ],
  },
};

export function buildTemplate(name: string, clis: Record<string, string> = {}): Pick<Config, 'agents' | 'org' | 'roles'> {
  if (!Object.hasOwn(TEAM_TEMPLATES, name)) throw new TeamError(`Unknown template "${name}". Available: ${Object.keys(TEAM_TEMPLATES).join(', ')}`);
  const template = TEAM_TEMPLATES[name]!;
  for (const [agent, cli] of Object.entries(clis)) {
    if (!template.agents.some((a) => a.name === agent)) throw new TeamError(`Template "${name}" has no agent "${agent}"`);
    if (!AgentCli.safeParse(cli).success) throw new TeamError(`Unknown CLI "${cli}" for ${agent}. Use one of: ${AgentCli.options.join(', ')}`);
  }
  const draft = { agents: {}, org: [], roles: {} } as unknown as Config;
  const root = ensureRoot(draft);
  for (const spec of template.agents) {
    const agent = AgentConfigSchema.parse({ role: spec.role, description: spec.title });
    setCli(agent, AgentCli.parse(clis[spec.name] ?? spec.cli));
    draft.agents![spec.name] = agent;
    draft.org!.push({
      id: `agent:${spec.name}`,
      label: spec.name,
      agent: spec.name,
      parentId: spec.role === 'architect' ? root.id : 'agent:lead',
    });
  }
  refreshRoles(draft);
  checkTeam(draft);
  return { agents: draft.agents, org: draft.org, roles: draft.roles };
}

function refuseOrphans(cwd: string, before: Config, after: Pick<Config, 'agents'>): void {
  for (const [name, agent] of Object.entries(before.agents ?? {})) {
    if (findAgent(after as Config, name)) continue;
    const tasks = activeTasks(cwd, new Set([name, ...agent.aliases].map(lower)));
    if (tasks.length) throw new TeamError(`${name} still has unfinished tasks (${tasks.map((t) => t.id).join(', ')}) and would be removed`);
  }
}

/** Replace the team with a template. Refuses to drop an existing team unless forced. */
export function applyTemplate(cwd: string, name: string, options: { force?: boolean; clis?: Record<string, string> } = {}): Config {
  const team = buildTemplate(name, options.clis);
  return changeTeam(cwd, (config) => {
    if (Object.keys(config.agents ?? {}).length && !options.force) throw new TeamError('There already is a team. Confirm that it should be replaced (--force).');
    refuseOrphans(cwd, config, team);
    Object.assign(config, team);
  });
}

// ─── Import / export ─────────────────────────────────────────────────────────

/** Pull the fenced ```agentmaestro-org … ``` YAML block out of a markdown file. */
export function extractOrgBlock(text: string): string | null {
  const m = text.match(/```agentmaestro-org[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```/);
  return m ? m[1]! : null;
}

export function exportTeam(config: Config): string {
  const nodes = (config.org ?? []).map((node) => {
    const agent = node.agent ? config.agents?.[node.agent] : undefined;
    return {
      ...node,
      ...(agent ? {
        agentRole: agent.role,
        ...(agent.cli ? { cli: agent.cli } : {}),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.description && !node.title ? { title: agent.description } : {}),
        ...(agent.dispatch !== 'loop' ? { dispatch: agent.dispatch } : {}),
        ...(agent.aliases.length ? { aliases: agent.aliases } : {}),
      } : {}),
    };
  });
  return `\`\`\`agentmaestro-org\n${stringifyYaml(nodes, { lineWidth: 0 }).trimEnd()}\n\`\`\`\n`;
}

/** Replace the team with the one described in an `agentmaestro-org` block (or plain YAML). */
export function importTeam(cwd: string, text: string): Config {
  let nodes: OrgNode[];
  try {
    nodes = z.array(OrgNodeSchema).min(1).parse(parseYaml(extractOrgBlock(text) ?? text));
  } catch (err) {
    throw new TeamError(`Could not read the team description: ${errorText(err)}`);
  }
  return changeTeam(cwd, (config) => {
    const agents: Record<string, AgentConfig> = {};
    const org: OrgNode[] = [];
    for (const { agentRole, cli, model, aliases, dispatch, ...node } of nodes) {
      org.push(node);
      if (!node.agent) continue;
      const previous = Object.hasOwn(config.agents ?? {}, node.agent) ? config.agents![node.agent] : undefined;
      const agent = AgentConfigSchema.parse({
        ...previous,
        role: agentRole ?? previous?.role ?? 'implementer',
        ...(model ? { model } : {}),
        ...(aliases ? { aliases } : {}),
        ...(dispatch ? { dispatch } : {}),
        ...(node.title ? { description: node.title } : {}),
      });
      if (cli) setCli(agent, cli);
      agents[node.agent] = agent;
    }
    refuseOrphans(cwd, config, { agents });
    config.agents = agents;
    config.org = org;
  });
}

export interface TeamView {
  displayName: string;
  agents: Array<{ name: string; parent: string | null } & Pick<AgentConfig, 'role' | 'cli' | 'model' | 'description' | 'dispatch' | 'aliases'>>;
  org: OrgNode[];
  roles: Config['roles'];
  problems: string[];
  templates: Array<{ name: string; summary: string; agents: string[] }>;
}

export function viewTeam(config: Config): TeamView {
  const byId = new Map((config.org ?? []).map((node) => [node.id, node]));
  return {
    displayName: config.displayName,
    agents: Object.entries(config.agents ?? {}).map(([name, a]) => {
      const parent = byId.get(byId.get((config.org ?? []).find((n) => n.agent === name)?.id ?? '')?.parentId ?? '');
      return { name, role: a.role, cli: a.cli, model: a.model, description: a.description, dispatch: a.dispatch, aliases: a.aliases, parent: parent ? parent.agent ?? parent.id : null };
    }),
    org: config.org ?? [],
    roles: config.roles,
    problems: validateTeam(config),
    templates: Object.entries(TEAM_TEMPLATES).map(([name, t]) => ({ name, summary: t.summary, agents: t.agents.map((a) => `${a.name} (${a.role})`) })),
  };
}

export function getTeam(cwd: string): TeamView {
  return viewTeam(loadConfig(cwd));
}
