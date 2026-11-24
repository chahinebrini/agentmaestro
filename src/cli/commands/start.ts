import { remoteClient } from '../remoteClient.js';
import {
  listTasks as svcListTasks,
  getTask as svcGetTask,
  claimTask as svcClaimTask,
} from '../../core/services/taskService.js';
import { listHandoffs as svcListHandoffs, getHandoff as svcGetHandoff } from '../../core/services/handoffService.js';
import { agentIdentity } from '../../core/services/identityService.js';

export interface AgentContext {
  serverUrl?: string;
  projectCwd: string;
  agent: string;
  role: string;
}

interface Listed {
  id: string;
  title?: string;
  status?: string;
  role?: string;
  taskId?: string;
  toAgent?: string;
  assignedTo?: string;
  claimedBy?: string;
  createdAt?: string;
  /** Set by a reject-reopen (review → open). */
  reopenedAt?: string;
}

/** Announce presence (best-effort) and print the joined line. */
export async function announceAgent(serverUrl: string | undefined, agent: string, role: string): Promise<void> {
  if (serverUrl) {
    try {
      await remoteClient.announce(serverUrl, agent, role);
    } catch {
      /* presence is best-effort */
    }
  }
  console.log(`AgentMaestro: ${agent} joined (${role})`);
}

async function listOpenRoleTasks(ctx: AgentContext): Promise<Listed[]> {
  return ctx.serverUrl
    ? await remoteClient.listTasks(ctx.serverUrl, { role: ctx.role, status: 'open' })
    : svcListTasks(ctx.projectCwd, { role: ctx.role, status: 'open' });
}

/** True for roles that review submitted work rather than implement it. */
export function isReviewerRole(role: string): boolean {
  const r = role.toLowerCase();
  return r === 'architect' || r === 'reviewer';
}

/**
 * Tasks awaiting review — the architect's equivalent of "addressed open tasks".
 * These are what an architect's `agentmaestro_work` loop should wake on, so review
 * submissions reach the architect in realtime instead of needing a manual re-arm.
 */
export async function listReviewTasks(ctx: AgentContext): Promise<Listed[]> {
  return ctx.serverUrl
    ? await remoteClient.listTasks(ctx.serverUrl, { status: 'review' })
    : svcListTasks(ctx.projectCwd, { status: 'review' });
}

const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

/**
 * Find the ONE open task this agent should claim next. "Addressed" = task
 * title starts with "<agent>:" (delegation convention), OR a handoff for the
 * task has toAgent === <agent>, OR the task is already assignedTo this agent
 * (a reopened task that came back for rework).
 *
 * Single-claim semantics: while the agent already holds an
 * in_progress task, NOTHING is addressed — the next auto-claim happens only
 * after that task reaches review/done (or the claim is taken back via
 * reopen). Among several addressed candidates exactly one wins: highest
 * priority, oldest createdAt breaks ties. The rest stays open/assigned.
 * Returns the task + the handoff list (so the caller can print the matching
 * handoff without re-fetching).
 */
export async function findAddressedOpenTask(
  ctx: AgentContext,
): Promise<{ task: Listed; handoffs: Listed[] } | undefined> {
  const identity = ctx.serverUrl
    ? await remoteClient.getAgentIdentity(ctx.serverUrl, ctx.agent).then((value) => ({
        canonical: value.canonical,
        names: new Set(value.names),
      }))
    : agentIdentity(ctx.projectCwd, ctx.agent);
  const a = identity.canonical.toLowerCase();
  const matchesAgent = (value: unknown) => identity.names.has(String(value ?? '').toLowerCase());

  // Only `in_progress` counts as HELD. A task in `review` is with the
  // architect; the agent cannot do anything there and may pick up the next one.
  // Letting review bind the agent would block the pipeline and encourage
  // premature submissions.
  //
  // Reopen case: if the architect rejects a review while the agent has already
  // claimed something else, the rejected task is ASSIGNED to it again
  // (assignedTo stays, reopenTask does not set claimedBy) but not claimed
  // automatically. `busy` below leaves it open and addressed until the agent
  // is free, so there is never a second in_progress claim.
  const inProgress = ctx.serverUrl
    ? await remoteClient.listTasks(ctx.serverUrl, { status: 'in_progress' })
    : svcListTasks(ctx.projectCwd, { status: 'in_progress' });
  const busy = inProgress.some((t) => matchesAgent(t.claimedBy ?? t.assignedTo));
  if (busy) return undefined;

  const tasks = await listOpenRoleTasks(ctx);
  const handoffs = ctx.serverUrl ? await remoteClient.listHandoffs(ctx.serverUrl) : svcListHandoffs(ctx.projectCwd);

  const addressedByHandoff = new Set(
    handoffs
      .filter((h) => h.toAgent && matchesAgent(h.toAgent) && h.taskId)
      .map((h) => String(h.taskId)),
  );
  const mine = tasks.filter(
    (t) =>
      (t.title ?? '').toLowerCase().startsWith(`${a}:`) ||
      addressedByHandoff.has(t.id) ||
      (t.assignedTo && matchesAgent(t.assignedTo)),
  );

  // A task reopened by a REJECT (reopenedAt set) is only claimable once the
  // review feedback exists: a handoff for this task with
  // createdAt >= reopenedAt. Otherwise the auto-claim fires on the reopen event
  // BEFORE the architect has written the feedback handoff and the implementer
  // resubmits unchanged work. A reject-reopen WITHOUT feedback deliberately
  // stays open and waits for the architect; there is no silent claim. ISO
  // timestamps compare correctly as strings.
  const awaitingFeedback = new Set(
    mine
      .filter(
        (t) =>
          t.reopenedAt &&
          !handoffs.some(
            (h) => h.taskId === t.id && String(h.createdAt ?? '') >= String(t.reopenedAt),
          ),
      )
      .map((t) => t.id),
  );
  const claimable = mine.filter((t) => !awaitingFeedback.has(t.id));

  if (claimable.length === 0) return undefined;
  if (claimable.length === 1) return { task: claimable[0], handoffs };

  // Priority is not part of the task index — fetch it per candidate (only the
  // few addressed ones), rank critical > high > medium > low, oldest first.
  const ranked = await Promise.all(
    claimable.map(async (t) => {
      let rank = PRIORITY_RANK.medium;
      try {
        // Both the remote client and the local service return { task, body }.
        const detail = ctx.serverUrl ? await remoteClient.getTask(ctx.serverUrl, t.id) : svcGetTask(ctx.projectCwd, t.id);
        const full = (detail as { task?: { priority?: string } }).task;
        rank = PRIORITY_RANK[full?.priority ?? 'medium'] ?? PRIORITY_RANK.medium;
      } catch {
        /* missing priority ⇒ medium */
      }
      return { t, rank };
    }),
  );
  ranked.sort((x, y) => y.rank - x.rank || String(x.t.createdAt ?? '').localeCompare(String(y.t.createdAt ?? '')));
  return { task: ranked[0].t, handoffs };
}

/** Claim the task and print its body + handoff + the review-gate next step. */
export async function claimAndPrintTask(ctx: AgentContext, task: Listed, handoffs: Listed[]): Promise<void> {
  if (ctx.serverUrl) await remoteClient.claimTask(ctx.serverUrl, task.id, ctx.agent);
  else svcClaimTask(ctx.projectCwd, task.id, ctx.agent);
  console.log(`AgentMaestro: Task claimed   ${task.id}  ${task.title ?? ''}`);

  try {
    const detail = ctx.serverUrl ? await remoteClient.getTask(ctx.serverUrl, task.id) : svcGetTask(ctx.projectCwd, task.id);
    if (detail.body && detail.body.trim()) {
      console.log(`\n─ Task ${task.id} ──────────────`);
      console.log(detail.body.trim());
    }
  } catch {
    /* body is optional */
  }

  // Pick the LATEST handoff for this task, not the first one created. When a
  // task is reopened with a corrective handoff, the newer handoff supersedes
  // the older; showing the stale first-created one made agents rebuild against
  // an outdated spec — the architect's correction never actually reached them.
  // Handoff ids are zero-padded (HOF-0061 > HOF-0056), so a descending string
  // sort yields the newest.
  const taskHofs = handoffs
    .filter((h) => h.taskId === task.id)
    .sort((a, b) => String(b.id).localeCompare(String(a.id)));
  const hof = taskHofs[0];
  if (hof) {
    try {
      const hd = ctx.serverUrl ? await remoteClient.getHandoff(ctx.serverUrl, hof.id) : svcGetHandoff(ctx.projectCwd, hof.id);
      console.log(`\n─ Handoff ${hof.id} ──────────────`);
      if (taskHofs.length > 1) {
        console.log(`(latest of ${taskHofs.length} handoffs — supersedes ${taskHofs.slice(1).map((h) => h.id).join(', ')})`);
      }
      console.log(hd.handoff.summary);
      if (hd.body && hd.body.trim()) console.log(hd.body.trim());
    } catch {
      /* handoff is optional */
    }
  }

  console.log(`\n─ Next ──────────────`);
  console.log(`Implement the task, then submit for review:  agentmaestro task review ${task.id}`);
  console.log(`Report what you did:  agentmaestro memory add --title "${task.id} result" --category implementation --content "…"`);
  console.log(`Only the architect closes a task (\`done\`). If reopened, address the feedback and review again.`);
}

/**
 * `agentmaestro start --agent <name> --role <role>` — one-shot onboarding. Announce,
 * claim the addressed task and print it; if none is addressed, list the open
 * role tasks so the agent can pick one.
 */
export async function startAgent(ctx: AgentContext): Promise<void> {
  await announceAgent(ctx.serverUrl, ctx.agent, ctx.role);

  const found = await findAddressedOpenTask(ctx);
  if (found) {
    await claimAndPrintTask(ctx, found.task, found.handoffs);
    return;
  }

  const tasks = await listOpenRoleTasks(ctx);
  if (tasks.length === 0) {
    console.log(`AgentMaestro: no open ${ctx.role} tasks — waiting for the architect to delegate.`);
  } else {
    console.log(`AgentMaestro: no task addressed to ${ctx.agent}. Open ${ctx.role} tasks:`);
    for (const t of tasks) console.log(`  ${t.id}  ${t.title ?? ''}`);
    console.log(`→ claim one yourself:  agentmaestro task claim <id> --agent ${ctx.agent}`);
  }
}
