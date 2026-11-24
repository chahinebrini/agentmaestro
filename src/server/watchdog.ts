import { loadConfig } from '../core/config.js';
import type { Config, WatchdogConfig } from '../core/schema.js';
import { listTasks, getTask, reopenTask, updateTask } from '../core/services/taskService.js';
import { readTaskLog, appendTaskLog } from '../core/services/taskLogService.js';
import { createMessage } from '../core/services/messageService.js';
import { emitChange, eventBus } from './events.js';
import { agentLoopStatus, isOrphanedClaim, lastSeenAt } from '../core/services/presenceService.js';
import { resolveAgentName } from '../core/services/identityService.js';
import { listAsks } from '../core/services/askService.js';

/**
 * Server-side stuck-task watchdog.
 *
 * Nobody should have to wake agents manually or spot priority inversions by
 * hand — the hub re-notifies autonomously:
 *
 *   (a) OPEN + assigned but unclaimed for > 3 min (high/critical) or > 10 min
 *       (medium/low)  ⇒  re-emit the task event (SSE) so a waiting `work` loop
 *       re-wakes, send the assignee an `unread` reminder message (work loops
 *       wake on unread mail), and log a board-visible warn line on the task.
 *   (a0) OPEN + assigned + unclaimed for > unassignStaleMs (default
 *       6 h) while the assignee is absent (no loop, no presence for at least
 *       that long) ⇒ the routing is dead — clear the assignment so the task
 *       re-enters the pool, and notify the architect. Unlike an orphaned
 *       in_progress claim, an unclaimed assignment holds NO work product, so
 *       releasing it can never destroy work — but it CAN steal routing from a
 *       slow-but-alive agent, hence the much longer threshold.
 *   (b) IN_PROGRESS with no task-log line for > 15 min  ⇒  alert the architect
 *       (visibility only — reassignment stays an architect decision).
 *   (b0) IN_PROGRESS held by an internal (dispatch=architect) agent
 *       with no loop/presence/task activity for > orphanClaimMs (default
 *       30 min) and no pending ask ⇒ the claim is orphaned — release it back
 *       to open and notify the architect.
 *
 * RESTART SEMANTICS (known and intended): presence is in-memory,
 * so a hub restart wipes it. VISIBILITY survives that: the orphan light and
 * the staleness thresholds anchor on durable task timestamps (updatedAt /
 * task log), so right after a restart the hub can still tell a genuinely
 * orphaned claim from a fresh one. RELEASES are more conservative: within
 * RESTART_GRACE_MS after the watchdog starts, nothing is released — living
 * agents re-stamp their presence within seconds (their work loops re-poll
 * /agents/:agent/pending), so a short grace separates "gone" from "has not
 * re-announced yet".
 *
 * Anti-spam: a given task is re-alerted only after its threshold has elapsed
 * again since the last alert (per task + alert kind).
 *
 * All thresholds + the interval are configurable via the `watchdog` section of
 * agentmaestro.config.json; absent config ⇒ the schema defaults (see schema.ts).
 */

/** last alert timestamp per `${taskId}:${kind}` — in-memory, per hub process. */
const lastAlertAt = new Map<string, number>();

/**
 * no releases (a0/b0) within this window after the watchdog starts.
 * Presence is in-memory, so a hub restart wipes it — living agents re-stamp
 * within seconds (work loops re-poll /agents/:agent/pending), dead ones never
 * do. Five minutes separate the two before anything irreversible happens.
 */
export const RESTART_GRACE_MS = 5 * 60_000;

function architectName(config: Config): string {
  return config.roles.architect?.preferredAgent ?? 'architect';
}

function thresholdFor(priority: string | undefined, cfg: WatchdogConfig): number {
  return priority === 'high' || priority === 'critical' ? cfg.unclaimedHighMs : cfg.unclaimedDefaultMs;
}

function cooledDown(key: string, threshold: number, now: number): boolean {
  const last = lastAlertAt.get(key);
  return last === undefined || now - last >= threshold;
}

function formatAge(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function askUrgency(ageMs: number, thresholdMs: number): string {
  if (ageMs >= thresholdMs * 24) return 'CRITICAL';
  if (ageMs >= thresholdMs * 4) return 'URGENT';
  return 'PENDING';
}

/** Board-visible alert: a warn line on the task's live console + SSE fan-out. */
function logAlert(cwd: string, id: string, text: string): void {
  try {
    const entry = appendTaskLog(cwd, id, { text, agent: 'watchdog', level: 'warn' });
    eventBus.publishLog({ taskId: id, ...entry });
  } catch {
    /* best-effort */
  }
}

/**
 * One watchdog scan. Exported for tests; `startWatchdog` drives it on a timer.
 * `hubStartedAt` gates releases (a0/b0) for RESTART_GRACE_MS after a (re)start;
 * omitting it (tests) means releases are allowed immediately.
 * Returns the number of alerts raised (for tests/diagnostics).
 */
export function runWatchdogScan(cwd: string, now: number = Date.now(), hubStartedAt?: number): number {
  const config = loadConfig(cwd);
  const cfg = config.watchdog;
  let alerts = 0;
  const pendingAsks = listAsks(cwd, { status: 'pending' });
  const architect = architectName(config);
  const releaseAllowed = hubStartedAt === undefined || now - hubStartedAt >= RESTART_GRACE_MS;
  /** Every task still open+unclaimed in THIS scan — everything else is pruned below. */
  const unclaimedKeys = new Set<string>();

  // Blocking Asks use the existing agentmaestro/watchdog channel, so an
  // architect's --ignore-from agentmaestro filter still suppresses repeat noise.
  for (const ask of pendingAsks) {
    const ageMs = now - Date.parse(ask.createdAt);
    const key = `${ask.id}:pending`;
    // Pending Asks are visible in the architect-action block. One durable
    // reminder is useful; repeating the same one forever only buries agent
    // messages in the architect inbox.
    if (ageMs < cfg.pendingAskMs || lastAlertAt.has(key)) continue;
    lastAlertAt.set(key, now);
    alerts++;
    const age = formatAge(ageMs);
    const urgency = askUrgency(ageMs, cfg.pendingAskMs);
    try {
      createMessage(cwd, {
        from: 'agentmaestro',
        to: architect,
        text: `Watchdog Ask ${urgency}: ${ask.id} has been waiting ${age} for an answer on ${ask.taskId ?? 'no task'} (${ask.from} → ${ask.to}).`,
        taskId: ask.taskId,
      });
    } catch { /* best-effort */ }
    if (ask.taskId) logAlert(cwd, ask.taskId, `Watchdog: ${ask.id} has been waiting ${age} for an answer (${urgency})`);
  }

  for (const t of listTasks(cwd)) {
    // (a) OPEN + addressed to an agent, but never claimed.
    if (t.status === 'open' && t.assignedTo && !t.claimedBy) {
      let priority: string | undefined;
      let title: string | undefined = t.title;
      try {
        const full = getTask(cwd, t.id).task;
        priority = full.priority;
        title = full.title;
      } catch {
        /* fall back to the index row */
      }
      const baseThreshold = thresholdFor(priority, cfg);
      const waitingMs = now - Date.parse(t.updatedAt || t.createdAt);
      const key = `${t.id}:unclaimed`;
      unclaimedKeys.add(key);
      let assignee = t.assignedTo;
      try { assignee = resolveAgentName(cwd, t.assignedTo); } catch { /* invalid legacy target is reported below */ }
      const dispatch = config.agents?.[assignee]?.dispatch ?? 'loop';

      // (a0) the assignment is dead — the assignee has been absent
      // (no loop, no presence) for at least as long as the task has waited,
      // and the wait exceeded unassignStaleMs. Clearing assignedTo loses no
      // work (nothing was ever claimed); the task re-enters the pool. The
      // assignee's dispatch does NOT matter here: this catches internal agents
      // whose architect session died AND loop agents that simply never came.
      if (releaseAllowed && waitingMs >= cfg.unassignStaleMs) {
        const seen = lastSeenAt(assignee);
        const absent = agentLoopStatus(assignee) !== 'active'
          && (seen === undefined || now - seen >= cfg.unassignStaleMs);
        if (absent) {
          alerts++;
          try {
            updateTask(cwd, t.id, { assignedTo: undefined });
            createMessage(cwd, {
              from: 'agentmaestro',
              to: architect,
              text: `Watchdog: orphaned assignment released: ${t.id} waited unclaimed for ${formatAge(waitingMs)} on ${assignee} (absent). The task is open again and free in the pool.`,
              taskId: t.id,
            });
          } catch { /* best-effort */ }
          logAlert(cwd, t.id, `Watchdog: assignment to ${assignee} released after ${formatAge(waitingMs)} of absence → open/unassigned`);
          emitChange(
            {
              type: 'task',
              action: 'updated',
              id: t.id,
              title,
              status: 'open',
              role: t.role,
              assignedTo: undefined,
              claimedBy: undefined,
              reviewer: t.reviewer,
            },
            t.updatedAt,
          );
          continue;
        }
      }
      // The assignment is visible on the board. Emit one reminder for this
      // open+unclaimed episode; absence/orphan handling below remains active.
      const shouldAlert = !lastAlertAt.has(key);
      if (waitingMs >= baseThreshold && shouldAlert) {
        lastAlertAt.set(key, now);
        alerts++;
        if (dispatch === 'architect') {
          const architect = architectName(config);
          try {
            createMessage(cwd, {
              from: 'agentmaestro',
              to: architect,
              text: `${t.id} is waiting for ${assignee}, which has to be started by you; it does not start itself.`,
              taskId: t.id,
            });
          } catch { /* best-effort */ }
          logAlert(cwd, t.id, `Watchdog: waiting for the architect to start ${assignee}`);
          continue;
        }
        const loopInactive = agentLoopStatus(assignee) === 'inactive';
        // 1. Re-emit the task event so SSE subscribers / work loops re-wake.
        //    Events are ephemeral — they cost nothing and may catch an agent
        //    that is reconnecting right now, so they run in both branches.
        emitChange(
          {
            type: 'task',
            action: 'updated',
            id: t.id,
            title,
            status: t.status,
            role: t.role,
            assignedTo: t.assignedTo,
            claimedBy: t.claimedBy,
            reviewer: t.reviewer,
          },
          t.updatedAt,
        );
        if (loopInactive) {
          // The assignee is provably not consuming mail. A reminder message is
          // a DURABLE artifact — writing it into a mailbox nobody reads only
          // grows a backlog that will later drown the agent's own work loop.
          // Tell the architect instead, and only once per task: restarting the
          // session is a human decision, and repeating it is pure noise.
          const inactiveKey = `${t.id}:inactive`;
          if (!lastAlertAt.has(inactiveKey)) {
            lastAlertAt.set(inactiveKey, now);
            const architect = architectName(config);
            try {
              createMessage(cwd, {
                from: 'agentmaestro',
                to: architect,
                text: `Watchdog: ${t.id} is assigned to ${assignee}, but that agent is not in agentmaestro_work — manual/session wake may be required.`,
                taskId: t.id,
              });
            } catch {
              /* best-effort */
            }
            logAlert(cwd, t.id, `Watchdog: ${assignee} is out of the work loop — alerted ${architect}, reminders paused`);
          }
          continue;
        }
        // 2. Unread reminder message — work loops wake on unread mail.
        try {
          createMessage(cwd, {
            from: 'agentmaestro',
            to: t.assignedTo,
            text: `Reminder: ${t.id} is waiting for you`,
            taskId: t.id,
          });
        } catch {
          /* best-effort */
        }
        // 3. Board-visible alert.
        logAlert(cwd, t.id, `Watchdog: unclaimed for ${Math.round(waitingMs / 60_000)}m — notified ${t.assignedTo}`);
      }
      continue;
    }

    // (b) IN_PROGRESS but silent — no task-log line for too long.
    if (t.status === 'in_progress') {
      // Silence measures AGENT activity, not the watchdog's own. Its warning lines
      // (agent === 'watchdog') go to the same log and would otherwise reset the
      // silence clock on every stale alert, so with the default thresholds
      // (stale 15min < orphan 30min) the orphan release would NEVER fire.
      const log = readTaskLog(cwd, t.id, 50);
      const lastOwn = [...log].reverse().find((l) => l.agent !== 'watchdog');
      const lastActivity = lastOwn
        ? Date.parse(lastOwn.ts)
        : Date.parse(t.updatedAt || t.createdAt);
      const silentMs = now - (isNaN(lastActivity) ? now : lastActivity);

      // (b0) orphaned claim — an internal (dispatch=architect) agent
      // holds the task, but the architect session that ran it is gone: no loop,
      // no presence, no task activity for longer than orphanClaimMs. Such
      // claims used to show as 'busy' for DAYS while nothing ran.
      // Release the claim back to open and tell the architect.
      // Exception: a pending ask on the task means the agent is blocked on an
      // answer, not dead — that case stays with the stale/ask alerts.
      const holder = t.claimedBy ?? t.assignedTo;
      if (releaseAllowed && holder && silentMs >= cfg.orphanClaimMs && !pendingAsks.some((ask) => ask.taskId === t.id)) {
        let holderDispatch: 'loop' | 'architect' = 'loop';
        try {
          holderDispatch = config.agents?.[resolveAgentName(cwd, holder)]?.dispatch ?? 'loop';
        } catch { /* unknown agent ⇒ treat as loop agent */ }
        if (isOrphanedClaim(t, holder, holderDispatch, now, cfg.orphanClaimMs)) {
          alerts++;
          try {
            reopenTask(cwd, t.id);
            createMessage(cwd, {
              from: 'agentmaestro',
              to: architect,
              text: `Watchdog: orphaned claim released: ${t.id} was in_progress with ${holder} for ${formatAge(silentMs)} (internal agent, session gone). The task is open again and addressed to ${holder}.`,
              taskId: t.id,
            });
          } catch { /* best-effort */ }
          logAlert(cwd, t.id, `Watchdog: orphaned claim of ${holder} released after ${formatAge(silentMs)} of silence → open`);
          emitChange(
            {
              type: 'task',
              action: 'updated',
              id: t.id,
              title: t.title,
              status: 'open',
              role: t.role,
              assignedTo: t.assignedTo,
              claimedBy: undefined,
              reviewer: t.reviewer,
            },
            t.updatedAt,
          );
          continue;
        }
      }

      // Include the last real activity in the key: one alert per silent
      // episode, while a later agent log creates a genuinely new episode.
      const key = `${t.id}:stale:${lastActivity}`;
      if (silentMs >= cfg.staleInProgressMs && !lastAlertAt.has(key)) {
        const pendingAsk = pendingAsks
          .filter((ask) => ask.taskId === t.id)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
        const askAgeMs = pendingAsk ? now - Date.parse(pendingAsk.createdAt) : 0;
        const askKey = pendingAsk ? `${pendingAsk.id}:pending` : undefined;
        // The Ask scan above may already have emitted the actionable alert.
        // Never add a second message for the same blocked agent in one cooldown.
        if (askKey && lastAlertAt.has(askKey)) continue;
        lastAlertAt.set(key, now);
        if (askKey) lastAlertAt.set(askKey, now);
        alerts++;
        const architect = architectName(config);
        try {
          createMessage(cwd, {
            from: 'agentmaestro',
            to: architect,
            text: pendingAsk
              ? `Watchdog: ${t.id} silent for ${Math.round(silentMs / 60_000)}m, BUT ${t.claimedBy ?? t.assignedTo ?? '?'} has been waiting ${formatAge(askAgeMs)} for ${pendingAsk.id}: please answer, do not restart.`
              : `Watchdog: ${t.id} is in_progress by ${t.claimedBy ?? t.assignedTo ?? '?'} but silent for ${Math.round(silentMs / 60_000)}m — no auto-reassign, your call.`,
            taskId: t.id,
          });
        } catch {
          /* best-effort */
        }
        logAlert(cwd, t.id, pendingAsk
          ? `Watchdog: waiting ${formatAge(askAgeMs)} for ${pendingAsk.id} — alerted ${architect}`
          : `Watchdog: silent for ${Math.round(silentMs / 60_000)}m — alerted ${architect}`);
      }
    }

    if (t.status === 'review') {
      const waitingMs = now - Date.parse(t.updatedAt || t.createdAt);
      // A review is already visible in architect-action-required. Alert once
      // per review transition (`updatedAt` changes on a later re-submission).
      const key = `${t.id}:review:${t.updatedAt || t.createdAt}`;
      if (waitingMs >= cfg.staleReviewMs && !lastAlertAt.has(key)) {
        lastAlertAt.set(key, now);
        alerts++;
        const architect = architectName(config);
        try {
          createMessage(cwd, {
            from: 'agentmaestro',
            to: architect,
            text: `Watchdog: ${t.id} has waited in review for ${Math.round(waitingMs / 60_000)}m — approve or reopen it.`,
            taskId: t.id,
          });
        } catch {
          /* best-effort */
        }
        logAlert(cwd, t.id, `Watchdog: review waiting ${Math.round(waitingMs / 60_000)}m — alerted ${architect}`);
      }
    }
  }

  // A task that got claimed (or moved on) must start over with a clean slate —
  // otherwise a later re-open would inherit a backed-off, half-muted state.
  for (const key of [...lastAlertAt.keys()].filter((key) => key.endsWith(':unclaimed'))) {
    if (!unclaimedKeys.has(key)) {
      lastAlertAt.delete(key);
      lastAlertAt.delete(`${key.slice(0, -':unclaimed'.length)}:inactive`);
    }
  }

  return alerts;
}

/**
 * Start the watchdog loop. Returns a stop function (clears the timer).
 * The interval is unref'd so it can never keep a process alive on its own.
 */
export function startWatchdog(cwd: string): () => void {
  let timer: NodeJS.Timeout | undefined;
  let cfg: WatchdogConfig;
  try {
    cfg = loadConfig(cwd).watchdog;
  } catch {
    return () => { /* no config, no watchdog */ };
  }
  if (!cfg.enabled) return () => { /* disabled via config */ };

  // restart grace — releases (a0/b0) wait for RESTART_GRACE_MS so
  // living agents can re-stamp their wiped presence first.
  const hubStartedAt = Date.now();

  timer = setInterval(() => {
    try {
      runWatchdogScan(cwd, Date.now(), hubStartedAt);
    } catch {
      /* the watchdog must never crash the server */
    }
  }, cfg.intervalMs);
  timer.unref?.();

  return () => {
    if (timer) clearInterval(timer);
  };
}

/** Test hook: drop all cooldown state. */
export function resetWatchdog(): void {
  lastAlertAt.clear();
}
