import { listTasks } from './taskService.js';
import { listMessages } from './messageService.js';
import { listAsks } from './askService.js';
import { getRoster } from './rosterService.js';
import { loadConfig } from '../config.js';
import { VERSION, buildRef } from '../../version.js';

/**
 * Per-agent presence (lastSeen) + the /health report.
 *
 * lastSeen is stamped by the server routes on every announce / claim / review /
 * log / message action. It is deliberately IN-MEMORY: presence is a live-view
 * concern of the running hub process, not project data — a restarted hub simply
 * re-learns presence from the agents' next actions.
 *
 * Traffic light per agent:
 *   active  (green)  — acted within ACTIVE_WINDOW_MS (2 min)
 *   busy    (blue)   — has an in_progress task (shown as "busy-on-TSK-X")
 *   orphan  (orange) — in_progress claim held by an internal
 *                      (dispatch=architect) agent that has been silent longer
 *                      than `watchdog.orphanClaimMs`; the architect session
 *                      that ran it is gone, nothing is actually working.
 *   idle    (gray)   — seen within STALE_WINDOW_MS (10 min), nothing in flight
 *   stale   (red)    — not seen for > STALE_WINDOW_MS with an open assignment
 */

/** An agent that acted less than this long ago counts as active. */
export const ACTIVE_WINDOW_MS = 2 * 60_000;
/** Longer than this without any action ⇒ the agent is stale/offline. */
export const STALE_WINDOW_MS = 10 * 60_000;
/**
 * how long an internal (dispatch=architect) agent may hold an
 * in_progress claim without any sign of life before it counts as orphaned.
 * Matches the schema default of `watchdog.orphanClaimMs`; computeHealth passes
 * the configured value through.
 */
export const ORPHAN_CLAIM_MS = 30 * 60_000;
/**
 * When does an agent count as DORMANT (the architect has to step in)?
 *
 * `inLoop` alone is not enough: it is false as soon as an agent executes a task,
 * so a busy agent would look the same as a dead one. What matters is the time
 * since the last check-in. Anything below this is normal work and must not alert.
 */
export const DORMANT_AFTER_MS = 5 * 60_000;

export type AgentLight = 'active' | 'busy' | 'orphan' | 'idle' | 'stale' | 'on-demand';

export interface AgentHealth {
  name: string;
  role: string;
  dispatch: 'loop' | 'architect';
  state: AgentLight;
  /** Busy-on task (in_progress) or — for stale agents — the waiting open task. */
  taskId?: string;
  waitingTaskId?: string;
  lastSeen?: string;
  lastSeenAgoSec?: number;
  inLoop: boolean;
  loopSince?: string;
  loopSinceAgoSec?: number;
  loopExitAt?: string;
  loopExitAgoSec?: number;
  loopExitReason?: string;
  /**
   * Open tasks addressed to this agent, i.e. actionable work it has not picked
   * up yet.
   *
   * Deliberately WITHOUT unread messages: a historical message backlog would
   * drown the signal. The backlog is reported separately in `unreadCount`.
   */
  pendingCount: number;
  /** Unread messages, reported separately because most are old backlog. */
  unreadCount: number;
  /**
   * Seconds since the last check-in WHILE the agent works on a task, i.e. the
   * time span in which it could not receive anything. Only set when it actually
   * holds a task.
   */
  deafForSec?: number;
}

export interface HealthReport {
  status: 'ok';
  version: string;
  /** Short commit this hub runs from — '' for non-git installs. Compares machines. */
  buildRef: string;
  startedAt: string;
  uptimeSec: number;
  counts: { tasks: number; open: number; inProgress: number; review: number; unreadMessages: number; pendingAsks: number; oldestAskAgeSec?: number };
  agents: AgentHealth[];
  indexErrors?: Array<{ filePath: string; error: string; at: string }>;
}

const lastSeen = new Map<string, number>();
const loops = new Map<string, { since?: number; exitAt?: number; exitReason?: string }>();

/** Stamp an agent's lastSeen (called by the routes on agent actions). */
export function stampSeen(agent: string, at: number = Date.now()): void {
  const name = agent?.trim();
  if (!name) return;
  lastSeen.set(name, at);
}

/** When was this agent last seen? `undefined` = never (this hub process). */
export function lastSeenAt(agent: string): number | undefined {
  return lastSeen.get(agent);
}

export function enterLoop(agent: string, at: number = Date.now()): void {
  const name = agent?.trim();
  if (!name) return;
  lastSeen.set(name, at);
  loops.set(name, { since: at });
}

export function leaveLoop(agent: string, reason: string, at: number = Date.now()): void {
  const name = agent?.trim();
  if (!name) return;
  lastSeen.set(name, at);
  loops.set(name, { exitAt: at, exitReason: reason || 'ended' });
}

export function isAgentInLoop(agent: string): boolean {
  return loops.get(agent)?.since !== undefined;
}

export function agentLoopStatus(agent: string): 'active' | 'inactive' | 'unknown' {
  const loop = loops.get(agent);
  if (!loop) return 'unknown';
  return loop.since !== undefined ? 'active' : 'inactive';
}

/** Test hook: drop all presence state. */
export function resetPresence(): void {
  lastSeen.clear();
  loops.clear();
}

/** Extra context for the orphan check — who dispatches the agent, and how
 *  long an internal agent may hold a silent claim before it counts as orphaned. */
export interface AgentLightOpts {
  dispatch?: 'loop' | 'architect';
  orphanClaimMs?: number;
}

/**
 * is this in_progress claim orphaned? True when the holder is an
 * internal agent (dispatch=architect — it only lives inside an architect
 * session), sits in no work loop, and nothing has been heard from it — no
 * presence stamp and no task update — for longer than `orphanClaimMs`.
 * Exported so the watchdog releases exactly the claims /health flags.
 */
export function isOrphanedClaim(
  task: { updatedAt?: string },
  holder: string,
  dispatch: 'loop' | 'architect',
  now: number = Date.now(),
  orphanClaimMs: number = ORPHAN_CLAIM_MS,
): boolean {
  if (dispatch !== 'architect') return false;
  if (isAgentInLoop(holder)) return false;
  const seen = lastSeen.get(holder);
  if (seen !== undefined && now - seen < orphanClaimMs) return false;
  const touched = Date.parse(task.updatedAt ?? '');
  if (!isNaN(touched) && now - touched < orphanClaimMs) return false;
  return true;
}

/** One agent's traffic light, derived from presence + its task load. */
export function agentLight(
  name: string,
  tasks: Array<{ id: string; status?: string; assignedTo?: string; claimedBy?: string; updatedAt?: string }>,
  now: number = Date.now(),
  opts: AgentLightOpts = {},
): Omit<AgentHealth, 'name' | 'role' | 'dispatch'> {
  const seen = lastSeen.get(name);
  const busy = tasks.find((t) => t.status === 'in_progress' && (t.assignedTo === name || t.claimedBy === name));
  const waiting = tasks.find((t) => t.status === 'open' && t.assignedTo === name);
  const seenAgo = seen === undefined ? undefined : now - seen;
  const loop = loops.get(name);
  // an orphaned claim must NOT render as 'busy' — busy masks the
  // staleness and is exactly why such tasks hung unnoticed for days.
  const orphan = busy !== undefined
    && isOrphanedClaim(busy, name, opts.dispatch ?? 'loop', now, opts.orphanClaimMs ?? ORPHAN_CLAIM_MS);

  let state: AgentLight;
  if (orphan) {
    state = 'orphan';
  } else if ((opts.dispatch ?? 'loop') === 'architect' && !busy) {
    // Session-less agents have no heartbeat contract. Their age is not a
    // health signal: while resting they are available on demand, whether they
    // last ran three minutes or three weeks ago.
    state = 'on-demand';
  } else if (seenAgo !== undefined && seenAgo < ACTIVE_WINDOW_MS) {
    state = busy ? 'busy' : 'active';
  } else if (busy) {
    state = 'busy';
  } else if (seenAgo !== undefined && seenAgo < STALE_WINDOW_MS) {
    state = 'idle';
  } else if (waiting) {
    state = 'stale';
  } else {
    state = 'idle';
  }

  return {
    state,
    taskId: busy?.id ?? (state === 'stale' ? waiting?.id : undefined),
    waitingTaskId: waiting?.id,
    lastSeen: seen === undefined ? undefined : new Date(seen).toISOString(),
    lastSeenAgoSec: seenAgo === undefined ? undefined : Math.max(0, Math.round(seenAgo / 1000)),
    inLoop: loop?.since !== undefined,
    loopSince: loop?.since === undefined ? undefined : new Date(loop.since).toISOString(),
    loopSinceAgoSec: loop?.since === undefined ? undefined : Math.max(0, Math.round((now - loop.since) / 1000)),
    loopExitAt: loop?.exitAt === undefined ? undefined : new Date(loop.exitAt).toISOString(),
    loopExitAgoSec: loop?.exitAt === undefined ? undefined : Math.max(0, Math.round((now - loop.exitAt) / 1000)),
    loopExitReason: loop?.exitReason,
    pendingCount: 0, // filled by computeHealth() (needs the task/message list)
    unreadCount: 0,
    deafForSec: busy && seenAgo !== undefined ? Math.max(0, Math.round(seenAgo / 1000)) : undefined,
  };
}

/** Compact hub health: status + version + uptime + counts + per-agent lights. */
export function computeHealth(cwd: string, startedAtMs: number, now: number = Date.now()): HealthReport {
  const tasks = listTasks(cwd);
  const pendingAsks = listAsks(cwd, { status: 'pending' });
  const roster = getRoster(cwd);
  let orphanClaimMs = ORPHAN_CLAIM_MS;
  try {
    orphanClaimMs = loadConfig(cwd).watchdog.orphanClaimMs;
  } catch {
    /* no/invalid config ⇒ schema default */
  }
  const roleByName = new Map(roster.map((r) => [r.name, r.role]));
  const dispatchByName = new Map(roster.map((r) => [r.name, r.dispatch]));
  // Roster agents PLUS anyone who only ever announced themselves (presence-only).
  const names = new Set<string>([...roster.map((r) => r.name), ...lastSeen.keys()]);

  const messages = listMessages(cwd);
  const unreadByAgent = new Map<string, number>();
  for (const m of messages) {
    if (m.status !== 'unread') continue;
    const to = String(m.to ?? '');
    if (to) unreadByAgent.set(to, (unreadByAgent.get(to) ?? 0) + 1);
  }

  const agents: AgentHealth[] = Array.from(names)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const dispatch = dispatchByName.get(name) ?? 'loop';
      const light = agentLight(name, tasks, now, { dispatch, orphanClaimMs });
      const openForAgent = tasks.filter((t) => t.status === 'open' && t.assignedTo === name).length;
      return {
        name,
        role: roleByName.get(name) ?? 'implementer',
        dispatch,
        ...light,
        pendingCount: openForAgent,
        unreadCount: unreadByAgent.get(name) ?? 0,
      };
    });

  return {
    status: 'ok',
    version: VERSION,
    buildRef: buildRef(),
    startedAt: new Date(startedAtMs).toISOString(),
    uptimeSec: Math.max(0, Math.round((now - startedAtMs) / 1000)),
    counts: {
      tasks: tasks.length,
      open: tasks.filter((t) => t.status === 'open').length,
      inProgress: tasks.filter((t) => t.status === 'in_progress').length,
      review: tasks.filter((t) => t.status === 'review').length,
      unreadMessages: listMessages(cwd).filter((m) => m.status === 'unread').length,
      pendingAsks: pendingAsks.length,
      oldestAskAgeSec: pendingAsks.length
        ? Math.max(0, Math.round((now - Math.min(...pendingAsks.map((a) => Date.parse(a.createdAt)))) / 1000))
        : undefined,
    },
    agents,
  };
}
