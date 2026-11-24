import { z } from 'zod';

export const TaskStatus = z.enum(['open', 'in_progress', 'review', 'done', 'cancelled']);
export const DecisionStatus = z.enum(['proposed', 'accepted', 'rejected', 'superseded']);
export const MemoryCategory = z.enum(['architecture', 'product', 'technical', 'implementation', 'lesson']);
export const Priority = z.enum(['low', 'medium', 'high', 'critical']);
export const Role = z.enum(['architect', 'implementer', 'reviewer', 'tester']);
export const DelegationMode = z.enum(['manual', 'suggest', 'auto']);
export const AgentCli = z.enum(['claude', 'codex', 'kimi', 'other']);
export const AgentDispatch = z.enum(['loop', 'architect']);

/** The human at the top of the decision chain. Reserved as an ask recipient. */
export const OWNER = 'owner';

export function isOwnerName(name: string): boolean {
  return name.trim().toLowerCase() === OWNER;
}

export const TaskSchema = z.object({
  id: z.string().regex(/^TSK-\d{4}$/),
  title: z.string().min(1),
  externalRef: z.string().min(1).optional(),
  description: z.string().default(''),
  status: TaskStatus,
  priority: Priority.default('medium'),
  role: Role.optional(),
  assignedTo: z.string().optional(),
  claimedBy: z.string().optional(),
  reviewer: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  dueDate: z.string().datetime().optional(),
  tags: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  architectDecision: z.string().optional(),
  ownerDecision: z.string().optional(),
  sourceHandoff: z.string().optional(),
  // Optional completion metadata (set via `task done --tokens --duration --by`)
  doneBy: z.string().optional(),
  doneTokens: z.number().int().nonnegative().optional(),
  doneDuration: z.number().int().nonnegative().optional(),
  /** Honest provenance for work recorded after it happened outside AgentMaestro. */
  origin: z.string().min(1).default('agentmaestro'),
  recordedAt: z.string().datetime().optional(),
  /**
   * Time of a REJECT-reopen (review → open). While it is set and no handoff with
   * createdAt >= reopenedAt exists, the task is BLOCKED for the auto-claim, so
   * the implementer sees the review feedback before claiming again. Withdrawing
   * an in_progress task (watchdog/orphan/reassignment) deliberately does NOT set
   * this field: there is no feedback to wait for.
   */
  reopenedAt: z.string().datetime().optional(),
});

export const HandoffSchema = z.object({
  id: z.string().regex(/^HOF-\d{4}$/),
  fromRole: z.string().min(1),
  toRole: z.string().min(1),
  fromAgent: z.string().optional(),
  toAgent: z.string().optional(),
  taskId: z.string().optional(),
  summary: z.string().min(1),
  context: z.string().default(''),
  decisions: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
  nextSteps: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
});

export const DecisionSchema = z.object({
  id: z.string().regex(/^DEC-\d{4}$/),
  title: z.string().min(1),
  status: DecisionStatus.default('accepted'),
  context: z.string().default(''),
  decision: z.string().min(1),
  consequences: z.array(z.string()).default([]),
  alternatives: z.array(z.string()).default([]),
  relatedDecisions: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const MemorySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  category: MemoryCategory.default('technical'),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  relatedTasks: z.array(z.string()).default([]),
  relatedDecisions: z.array(z.string()).default([]),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  // Optional agent-supplied metadata (set via `memory add --tokens --duration --by`)
  tokens: z.number().int().nonnegative().optional(),
  duration: z.number().int().nonnegative().optional(),
  by: z.string().optional(),
});

/**
 * Direct message between agents (architect↔implementer, or agent↔agent),
 * routed through the hub. Lightweight, non-task-bound — for questions,
 * clarifications and pings the handoff/memory entities don't cover.
 */
export const MessageSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string().min(1),
  taskId: z.string().optional(),
  /**
   * Read-receipt lifecycle:
   *   unread    — created, never fetched by the recipient
   *   delivered — surfaced to the recipient's inbox (fetched), not yet opened
   *   read      — recipient marked it read
   *   acked     — recipient explicitly acknowledged/actioned it
   * Additive + backward-compatible: old records ('unread'|'read') stay valid.
   */
  status: z.enum(['unread', 'delivered', 'read', 'acked']).default('unread'),
  /** For threaded replies: the id of the parent message this answers. */
  replyTo: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const AskStatus = z.enum(['pending', 'answered', 'escalated']);

/**
 * A blocking question routed for a decision. Unlike a message (a
 * fire-and-forget ping), an Ask has a lifecycle: an implementer asks, the
 * architect answers (closing it) or escalates it to the owner. It is the single
 * blocking channel — an implementer awaits exactly ONE Ask, never two.
 */
export const AskSchema = z.object({
  id: z.string().regex(/^ASK-\d{4}$/),
  from: z.string().min(1),
  to: z.string().min(1),
  question: z.string().min(1),
  taskId: z.string().optional(),
  status: AskStatus.default('pending'),
  answer: z.string().optional(),
  answeredBy: z.string().optional(),
  escalatedTo: z.string().optional(),
  decisionId: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

// Activity timeline item returned by GET /tasks/:id/activity
export const ActivityItemSchema = z.object({
  at: z.string().datetime(),
  kind: z.enum(['created', 'handoff', 'result', 'status']),
  actor: z.string(),
  summary: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export type ActivityItem = z.infer<typeof ActivityItemSchema>;

export const StatusSchema = z.object({
  generatedAt: z.string().datetime(),
  activeTasks: z.array(z.string()).default([]),
  blockedTasks: z.array(z.string()).default([]),
  pendingAsks: z.array(z.string()).default([]),
  architectActions: z.object({
    reviews: z.array(z.string()).default([]),
    asks: z.array(z.string()).default([]),
    dispatches: z.array(z.string()).default([]),
  }).default({ reviews: [], asks: [], dispatches: [] }),
  oldestAskAgeSec: z.number().nonnegative().optional(),
  recentDecisions: z.array(z.string()).default([]),
  recentHandoffs: z.array(z.string()).default([]),
  summary: z.string().default(''),
});

export const RoleConfigSchema = z.object({
  preferredAgent: z.string().min(1),
  description: z.string().optional(),
});

/**
 * A named agent in the team roster. Lets the team view show agents (by name,
 * like backend / mail / qa) with a fixed role + the model behind them — instead
 * of guessing role/identity from whatever tasks the agent happened to touch.
 */
export const AgentConfigSchema = z.object({
  role: Role,
  /** loop = self-claiming session; architect = spawned/claimed explicitly by the architect. */
  dispatch: AgentDispatch.default('loop'),
  /** Previous/alternate names that resolve to this canonical roster key. */
  aliases: z.array(z.string().min(1)).default([]),
  /**
   * How long `agentmaestro_work` may block for THIS agent.
   *
   * The limit comes from the MCP CLIENT, not from the hub: some clients abort
   * requests after about a minute (-32001), others tolerate several minutes. One
   * global default would force every agent down to the weakest client, so the
   * robust ones return empty more often, and every empty return is a chance to
   * drop out of the loop.
   */
  workTimeoutSec: z.number().int().positive().max(600).optional(),
  /** The coding CLI this agent runs in; decides which hooks and guides it gets. */
  cli: AgentCli.optional(),
  /** Display model, e.g. "Opus 4.8", "Sonnet 4.6", "Kimi K2", "GPT-5 Codex". */
  model: z.string().optional(),
  /** Provider/company for the logo: "anthropic" | "openai" | "moonshot" | … */
  kind: z.string().optional(),
  description: z.string().optional(),
  /** Optional monthly cost budget in EUR — drives the budget bar on the board. */
  budgetEur: z.number().nonnegative().optional(),
});

/**
 * One node of the team org chart. Supports arbitrary depth via `parentId`, and
 * decouples the DISPLAY (label/title/editable) from the linked roster agent, so
 * org-only nodes (a human owner, a Product Owner) can sit in the tree without a
 * running agent. Live state (active/reviewing) is derived from `agent`.
 */
export const OrgNodeSchema = z.object({
  id: z.string().min(1),
  /** Editable display name. */
  label: z.string().min(1),
  /** Display role/title shown under the name (e.g. "Owner", "Product Owner").
   *  For linked agents it falls back to the agent's roster role. */
  role: z.string().optional(),
  /** One-line "what this node does" — shown behind the info button. */
  title: z.string().optional(),
  /** Linked roster agent name (for model/provider/logo + live task state). */
  agent: z.string().optional(),
  /** Parent node id; omit/undefined for the root. */
  parentId: z.string().optional(),
  /** Provider override for the icon when there is no linked agent. */
  kind: z.string().optional(),
  /** When linked to an agent, org sync copies this into the roster. */
  dispatch: AgentDispatch.optional(),
  /** Import/export only: roster fields of the linked agent. */
  agentRole: Role.optional(),
  cli: AgentCli.optional(),
  model: z.string().optional(),
  aliases: z.array(z.string().min(1)).optional(),
});
export type OrgNode = z.infer<typeof OrgNodeSchema>;

/**
 * Server-side watchdog tuning. All values optional — the defaults
 * below apply when the section (or a single key) is absent from the config.
 */
export const WatchdogConfigSchema = z.object({
  /** Master switch; false disables the watchdog loop entirely. */
  enabled: z.boolean().default(true),
  /** How often the watchdog scans tasks. */
  intervalMs: z.number().int().positive().default(60_000),
  /** OPEN + assigned but unclaimed for this long (high/critical) → re-notify. */
  unclaimedHighMs: z.number().int().positive().default(3 * 60_000),
  /** OPEN + assigned but unclaimed for this long (medium/low) → re-notify. */
  unclaimedDefaultMs: z.number().int().positive().default(10 * 60_000),
  /** IN_PROGRESS with no task-log line for this long → alert the architect. */
  staleInProgressMs: z.number().int().positive().default(15 * 60_000),
  /** PENDING ask open for this long → alert the architect. */
  pendingAskMs: z.number().int().positive().default(15 * 60_000),
  /** REVIEW untouched for this long → remind the architect. */
  staleReviewMs: z.number().int().positive().default(5 * 60_000),
  /**
   * IN_PROGRESS held by an internal (dispatch=architect) agent that
   * has been silent for this long ⇒ the claim is orphaned (the architect's
   * session that ran the agent is gone). The hub flags the agent as 'orphan'
   * in /health and the watchdog releases the claim back to open.
   */
  orphanClaimMs: z.number().int().positive().default(30 * 60_000),
  /**
   * OPEN + assigned but never claimed for this long while the
   * assignee is absent (no loop, no presence) ⇒ the routing is dead; the
   * watchdog clears the assignment so the task re-enters the pool. Deliberately
   * much longer than orphanClaimMs: an unclaimed assignment holds no work
   * product, so the cost of waiting is low and the cost of stealing routing
   * from a slow-but-alive agent is high.
   */
  unassignStaleMs: z.number().int().positive().default(6 * 60 * 60_000),
}).prefault({});

export const LaunchSchema = z.object({
  label: z.string().trim().min(1),
  at: z.string().datetime({ offset: true }),
});
export type Launch = z.infer<typeof LaunchSchema>;

export const DisplayName = z.string().trim().min(1).max(40)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'must not contain control characters');

export const ConfigSchema = z.object({
  version: z.literal('1'),
  projectName: z.string().min(1),
  /** Name shown in page titles, header and the installed web app. */
  displayName: DisplayName.default('AgentMaestro'),
  delegationMode: DelegationMode.default('suggest'),
  roles: z.record(z.string(), RoleConfigSchema),
  /** Named team roster: agent name → role + model + provider. */
  agents: z.record(z.string(), AgentConfigSchema).optional(),
  /** Team org chart (arbitrary depth). When present, /team renders this tree. */
  org: z.array(OrgNodeSchema).optional(),
  serverUrl: z.string().url().optional(),
  /** Optional board countdown; timestamp must include a timezone. */
  launch: LaunchSchema.optional(),
  /** Watchdog thresholds; absent config ⇒ sane defaults. */
  watchdog: WatchdogConfigSchema,
  // Unknown keys (plugins, newer or older hub versions) are kept, so a
  // load/save round trip never drops a user's settings.
}).passthrough();

export type Task = z.infer<typeof TaskSchema>;
export type Handoff = z.infer<typeof HandoffSchema>;
export type Decision = z.infer<typeof DecisionSchema>;
export type Memory = z.infer<typeof MemorySchema>;
export type Message = z.infer<typeof MessageSchema>;
export type Ask = z.infer<typeof AskSchema>;
export type Status = z.infer<typeof StatusSchema>;
export type Config = z.infer<typeof ConfigSchema>;
export type WatchdogConfig = z.infer<typeof WatchdogConfigSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
