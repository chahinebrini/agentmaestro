import { listTasks } from './taskService.js';
import { listMessages } from './messageService.js';
import { listAsks } from './askService.js';
import { listHandoffs } from './handoffService.js';
import { agentIdentity } from './identityService.js';

/**
 * Check-in channel: the return channel for WORKING agents.
 *
 * An agent only receives SSE events while it blocks in `agentmaestro_work`. While it
 * executes a task it is deaf: no reopen, cancel or message reaches it until it
 * finishes on its own. There is no real interrupt into a running agent turn.
 *
 * So we use the one channel that does exist: the moments when the agent talks to
 * the hub of its OWN accord (above all `agentmaestro_task_log`, which we require
 * after every step anyway). Each of those responses carries what is waiting.
 *
 * Deliberately STATELESS, derived from tasks + messages: no event log, no
 * in-memory buffer, nothing a hub restart could lose. A reopen is recognisable
 * because `reopenTask` clears the claim and keeps `assignedTo`, so the task shows
 * up again as "open and addressed to me".
 */

/** Maximum number of message previews to include (keeps the response small). */
const MAX_MESSAGE_PREVIEWS = 3;
/** Message previews are truncated to this length. */
const PREVIEW_CHARS = 120;

export interface PendingMessagePreview {
  id: string;
  from: string;
  preview: string;
}

export interface PendingForAgent {
  /**
   * Set when the agent works on a task that is no longer its own (reopened,
   * cancelled, taken away). This is the case the channel exists for: the agent
   * must stop immediately instead of finding out at the end.
   */
  interrupted?: {
    taskId: string;
    status: string;
    reason: string;
    action: string;
  };
  /** Open tasks addressed to the agent (including reopens). */
  waitingTasks: string[];
  /**
   * The task the agent currently HOLDS (in_progress, claimed by it).
   *
   * The work loop only looks for `open` tasks. If an agent already holds an
   * in_progress task, e.g. after a session restart, the busy guard applies and
   * the loop returns NOTHING. The agent would wait for new work that never comes
   * while its own task sits idle, so the held task must appear wherever an agent
   * asks what there is to do.
   */
  heldTask?: string;
  /** Tasks submitted by the agent that await the architect's review. */
  awaitingReview: string[];
  /**
   * Questions asked by the agent that have been answered in the meantime.
   *
   * `agentmaestro_ask(wait:true)` only waits 300 s, and an architecture decision
   * often takes longer. By then the agent is dormant and would never see the
   * answer. Through the check-in it arrives at the next contact with the hub.
   */
  answeredAsks: Array<{ id: string; answer: string }>;
  unreadCount: number;
  messages: PendingMessagePreview[];
  /** Plain text for the model; only set when something is actually pending. */
  note?: string;
}

function previewOf(text: unknown): string {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  return raw.length > PREVIEW_CHARS ? `${raw.slice(0, PREVIEW_CHARS)}…` : raw;
}

/**
 * What is currently waiting for this agent?
 *
 * @param currentTaskId The task the agent SAYS it is working on (e.g. the id from
 *   `agentmaestro_task_log`). Only this reveals that the work was taken away from it.
 */
export function resolvePending(
  cwd: string,
  agent: string,
  currentTaskId?: string,
): PendingForAgent {
  // Alias/role resolution when a config exists, otherwise a plain name
  // comparison. A check-in must NEVER fail because of missing configuration: it
  // is the only channel of a working agent.
  let names: Set<string>;
  try {
    names = agentIdentity(cwd, agent).names;
  } catch {
    names = new Set([String(agent ?? '').toLowerCase()]);
  }
  const isMine = (value: unknown) => names.has(String(value ?? '').toLowerCase());

  const tasks = listTasks(cwd);
  const pending: PendingForAgent = {
    waitingTasks: [],
    awaitingReview: [],
    answeredAsks: [],
    unreadCount: 0,
    messages: [],
  };

  for (const ask of listAsks(cwd, { status: 'answered' })) {
    if (!isMine(ask.from)) continue;
    pending.answeredAsks.push({ id: ask.id, answer: previewOf(ask.answer) });
  }

  // Addressing EXACTLY as in findAddressedOpenTask (start.ts): title prefix
  // `<name>:`, handoff recipient OR assignedTo. If the check-in only looked at
  // assignedTo, the session start would report "nothing open" and the work loop
  // would claim a task right afterwards. Both must give the same answer.
  let addressedByHandoff = new Set<string>();
  try {
    addressedByHandoff = new Set(
      listHandoffs(cwd)
        .filter((h) => h.toAgent && isMine(h.toAgent) && h.taskId)
        .map((h) => String(h.taskId)),
    );
  } catch {
    // Handoffs not readable: prefix/assignedTo still apply.
  }
  const addressedToMe = (task: { id: string; title?: string; assignedTo?: string }) =>
    [...names].some((n) => (task.title ?? '').toLowerCase().startsWith(`${n}:`)) ||
    addressedByHandoff.has(task.id) ||
    isMine(task.assignedTo);

  for (const task of tasks) {
    // Only report it when the agent is not already looking at the task: while it
    // logs ON it, the hint would be noise in every single response.
    if (
      task.status === 'in_progress'
      && isMine(task.claimedBy ?? task.assignedTo)
      && task.id !== currentTaskId
    ) pending.heldTask = task.id;
    else if (task.status === 'open' && addressedToMe(task)) pending.waitingTasks.push(task.id);
    else if (task.status === 'review' && isMine(task.claimedBy ?? task.assignedTo)) pending.awaitingReview.push(task.id);
  }

  if (currentTaskId) {
    const current = tasks.find((t) => t.id === currentTaskId);
    if (current && !(current.status === 'in_progress' && isMine(current.claimedBy ?? current.assignedTo))) {
      pending.interrupted = {
        taskId: current.id,
        status: current.status ?? 'unknown',
        reason:
          current.status === 'open'
            ? 'The task was returned (reopen). There is new review feedback.'
            : current.status === 'cancelled'
              ? 'The task was cancelled.'
              : current.status === 'done'
                ? 'The task has already been approved.'
                : `The task is "${current.status}" and no longer your active claim.`,
        action:
          current.status === 'open'
            ? 'STOP: do not continue. Read the latest handoff for this task and claim it again before you go on.'
            : 'STOP: do not continue. Get the current state with agentmaestro_work.',
      };
    }
  }

  // `unread` AND `delivered`: `delivered` only means "delivered once", not "read";
  // only read/acked closes a message. Filtering for `unread` would make a message
  // disappear from the return channel as soon as it showed up anywhere (e.g. at
  // session start) without the agent ever having answered it.
  const unread = listMessages(cwd).filter(
    (m) => (m.status === 'unread' || m.status === 'delivered') && isMine(m.to),
  );
  pending.unreadCount = unread.length;
  pending.messages = unread.slice(-MAX_MESSAGE_PREVIEWS).map((m) => ({
    id: m.id,
    from: m.from,
    preview: previewOf((m as { text?: string }).text),
  }));

  const parts: string[] = [];
  if (pending.interrupted) parts.push(pending.interrupted.action);
  if (pending.heldTask && !pending.interrupted) {
    parts.push(`You already hold ${pending.heldTask}. Continue there and submit it before starting anything new.`);
  }
  if (pending.unreadCount > 0) parts.push(`${pending.unreadCount} unanswered message(s): read them with agentmaestro_inbox, reply and acknowledge with agentmaestro_message.`);
  if (pending.answeredAsks.length > 0) parts.push(`Your question(s) ${pending.answeredAsks.map((a) => a.id).join(', ')} have been ANSWERED. Read the answer before you continue.`);
  if (pending.waitingTasks.length > 0) parts.push(`Open for you: ${pending.waitingTasks.join(', ')}.`);
  if (parts.length > 0) pending.note = parts.join(' ');

  return pending;
}

/** True when something is actually pending; otherwise callers omit the block. */
export function hasPending(pending: PendingForAgent): boolean {
  return (
    pending.interrupted !== undefined ||
    pending.heldTask !== undefined ||
    pending.unreadCount > 0 ||
    pending.answeredAsks.length > 0 ||
    pending.waitingTasks.length > 0
  );
}
