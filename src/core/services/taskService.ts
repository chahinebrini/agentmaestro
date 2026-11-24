import { join } from 'path';
import { rmSync } from 'fs';
import { getEntityDir } from '../paths.js';
import { getNextId } from '../counter.js';
import { readEntity, writeEntity } from '../files.js';
import { TaskSchema, type Task } from '../schema.js';
import { Index } from '../index.js';
import { loadConfig } from '../config.js';
import { resolveAgentName } from './identityService.js';
import { createHandoff } from './handoffService.js';

export function createTask(cwd: string, options: Partial<Task> = {}): Task {
  if (options.externalRef) {
    const existing = findTaskByExternalRef(cwd, options.externalRef);
    if (existing) throw new Error(`Task with externalRef already exists: ${existing.id}`);
  }
  const now = new Date().toISOString();
  const assignedTo = options.assignedTo ? resolveAgentName(cwd, options.assignedTo) : undefined;
  const task: Task = TaskSchema.parse({
    id: getNextId(cwd, 'task'),
    title: options.title ?? 'Untitled',
    externalRef: options.externalRef,
    description: options.description ?? '',
    status: 'open',
    priority: options.priority ?? 'medium',
    role: options.role,
    origin: options.origin,
    assignedTo,
    claimedBy: options.claimedBy ? resolveAgentName(cwd, options.claimedBy) : undefined,
    reviewer: options.reviewer,
    acceptanceCriteria: options.acceptanceCriteria ?? [],
    architectDecision: options.architectDecision,
    ownerDecision: options.ownerDecision,
    createdAt: now,
    updatedAt: now,
  });

  const filePath = join(getEntityDir(cwd, 'tasks'), `${task.id}.md`);
  // Never clobber an existing task, even if a counter race or stale counter
  // produces a duplicate ID. The exclusive create is atomic.
  writeEntity(filePath, task, `# ${task.title}\n\n${task.description}`, { exclusive: true });

  const index = new Index(cwd);
  index.upsert(toIndexEntry(task, filePath));
  index.close();

  return task;
}

/** Record work completed outside AgentMaestro without fabricating lifecycle events. */
export function recordExternalTask(
  cwd: string,
  options: Pick<Task, 'title'> & Partial<Task> & { doneBy: string },
): Task {
  const now = new Date().toISOString();
  const agent = resolveAgentName(cwd, options.doneBy);
  const task: Task = TaskSchema.parse({
    id: getNextId(cwd, 'task'),
    title: options.title,
    description: options.description ?? '',
    status: 'done',
    priority: options.priority ?? 'medium',
    role: options.role ?? 'implementer',
    assignedTo: agent,
    claimedBy: agent,
    doneBy: agent,
    doneTokens: options.doneTokens,
    doneDuration: options.doneDuration,
    origin: 'external',
    recordedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  const filePath = join(getEntityDir(cwd, 'tasks'), `${task.id}.md`);
  writeEntity(filePath, task, `# ${task.title}\n\n${task.description}\n\n> Recorded afterwards: completed outside AgentMaestro by ${agent}.`);
  const index = new Index(cwd);
  index.upsert(toIndexEntry(task, filePath));
  index.close();
  return task;
}

/** Architect explicitly starts a session-less roster agent for an open task. */
export function dispatchTask(cwd: string, id: string, agentName: string): Task {
  const agent = resolveAgentName(cwd, agentName);
  const roster = loadConfig(cwd).agents?.[agent];
  if (roster?.dispatch !== 'architect') {
    throw new Error(`${agent} is not architect-dispatched`);
  }
  const { task } = getTask(cwd, id);
  if (task.status !== 'open') throw new Error(`Task ${id} cannot be dispatched from ${task.status}`);
  return updateTask(cwd, id, { status: 'in_progress', assignedTo: agent, claimedBy: agent });
}

export function listTasks(cwd: string, filters?: { status?: string; role?: string }): ReturnType<Index['list']> {
  const index = new Index(cwd);
  const tasks = index.list('task', filters);
  index.close();
  return tasks;
}

export function findTaskByExternalRef(cwd: string, externalRef: string): Task | undefined {
  const index = new Index(cwd);
  let entry;
  try {
    entry = index.findTaskByExternalRef(externalRef);
  } finally {
    index.close();
  }
  if (!entry) return undefined;
  return getTask(cwd, entry.id).task;
}

export function getTask(cwd: string, id: string): { task: Task; body: string; filePath: string } {
  if (!id) throw new Error('Task ID is required');
  const filePath = join(getEntityDir(cwd, 'tasks'), `${id}.md`);
  const { frontmatter, body } = readEntity(filePath);
  return { task: TaskSchema.parse(frontmatter), body, filePath };
}

export function updateTask(cwd: string, id: string, patch: Partial<Task>): Task {
  const { task, body, filePath } = getTask(cwd, id);
  if (patch.externalRef && patch.externalRef !== task.externalRef) {
    const existing = findTaskByExternalRef(cwd, patch.externalRef);
    if (existing && existing.id !== id) {
      throw new Error(`Task with externalRef already exists: ${existing.id}`);
    }
  }
  const updated: Task = TaskSchema.parse({ ...task, ...patch, updatedAt: new Date().toISOString() });
  writeEntity(filePath, updated, body);

  const index = new Index(cwd);
  index.upsert(toIndexEntry(updated, filePath));
  index.close();

  return updated;
}

export function describeTask(
  cwd: string,
  id: string,
  patch: Pick<Partial<Task>, 'description' | 'acceptanceCriteria' | 'architectDecision' | 'ownerDecision'>,
): Task {
  return updateTask(
    cwd,
    id,
    Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<Task>,
  );
}

/**
 * Claim a task for an agent (open → in_progress). Race-guarded: only an OPEN
 * task can be claimed. A re-claim by the SAME agent (retried request) is an
 * idempotent no-op; a task already claimed by someone else — or past `open`
 * (review/done/cancelled) — is refused, so two agents can't claim the same task
 * and a claim can't clobber another agent's in-progress work.
 *
 * `getTask`+`updateTask` are synchronous, so within the single-threaded server
 * event loop this read-check-write is effectively atomic: of two concurrent
 * claims on the same open task, the first completes the write and the second
 * then sees `in_progress` and is refused.
 */
export function claimTask(cwd: string, id: string, agentName: string): Task {
  agentName = resolveAgentName(cwd, agentName);
  const { task } = getTask(cwd, id);
  // Idempotent: the same agent re-claiming its own in-progress task is a no-op.
  if (task.status === 'in_progress' && task.claimedBy === agentName) {
    return task;
  }
  if (task.status !== 'open') {
    throw new Error(
      `Task ${id} cannot be claimed — status is "${task.status}"${task.claimedBy ? ` (claimed by ${task.claimedBy})` : ''}.`,
    );
  }
  // Single-claim guard: an agent holds at most ONE in_progress task.
  // Second line of defense behind the work loop's own selection — a direct
  // claim (CLI/MCP/board drag) must not bypass it either. The architect is
  // exempt (coordinates several threads); there is no --force for agents.
  // An uninitialized project (no config, e.g. bare service-level usage) simply
  // has no architect exemption — the guard still applies.
  let architect: string | undefined;
  try {
    architect = loadConfig(cwd).roles.architect?.preferredAgent;
  } catch {
    architect = undefined;
  }
  if (agentName !== architect) {
    // The claim ends on the transition to `review`, not only at `done`. While the
    // work is with the architect the agent cannot contribute, and binding it
    // would block the pipeline and encourage premature submissions. Only an
    // agent ACTIVELY working on a task (`in_progress`) is bound. `agentmaestro task
    // dispatch` remains the architect's explicit override.
    const held = listTasks(cwd).find(
      (t) =>
        t.status === 'in_progress' &&
        t.id !== id &&
        (t.claimedBy === agentName || (!t.claimedBy && t.assignedTo === agentName)),
    );
    if (held) {
      throw new Error(
        `${agentName} already holds an in_progress claim on ${held.id} — one task at a time: ` +
          `submit ${held.id} for review (or wait for the architect to reopen it) before claiming ${id}.`,
      );
    }
  }
  return updateTask(cwd, id, { status: 'in_progress', assignedTo: agentName, claimedBy: agentName });
}

export function doneTask(
  cwd: string,
  id: string,
  meta?: { doneBy?: string; doneTokens?: number; doneDuration?: number },
): Task {
  const { task } = getTask(cwd, id);
  if (task.status !== 'review') {
    throw new Error(`Task ${id} cannot transition ${task.status} → done; expected review → done`);
  }
  if (!task.claimedBy) {
    throw new Error(`Task ${id} cannot be completed without a known claimedBy implementer`);
  }
  return updateTask(cwd, id, {
    status: 'done',
    doneBy: meta?.doneBy ?? task.claimedBy,
    doneTokens: meta?.doneTokens,
    doneDuration: meta?.doneDuration,
  });
}

export function reviewTask(cwd: string, id: string, reviewer?: string): Task {
  const { task } = getTask(cwd, id);
  if (task.status !== 'in_progress') {
    throw new Error(`Task ${id} cannot transition ${task.status} → review; expected in_progress → review`);
  }
  if (!task.claimedBy) {
    throw new Error(`Task ${id} cannot enter review without a known claimedBy implementer`);
  }
  const resolvedReviewer = reviewer?.trim() || getPreferredReviewer(cwd);
  const patch: Partial<Task> = { status: 'review' };
  if (resolvedReviewer && resolvedReviewer !== task.assignedTo) {
    patch.reviewer = resolvedReviewer;
  }
  return updateTask(cwd, id, patch);
}

export function cancelTask(cwd: string, id: string): Task {
  const { task } = getTask(cwd, id);
  if (task.status === 'done' || task.status === 'cancelled') {
    throw new Error(`Task ${id} is terminal (${task.status}) and cannot transition to cancelled`);
  }
  return updateTask(cwd, id, { status: 'cancelled' });
}

/**
 * Back to `open`. Two legitimate cases with the same result (claim cleared,
 * `assignedTo` kept as the address):
 *
 *  - `review → open`: the architect rejects the submission.
 *  - `in_progress → open`: the architect withdraws running work (agent stuck,
 *    task reassigned, priority changed). Without this path a stuck task could
 *    not be freed and the one-task guard would block the agent permanently.
 *
 * The affected agent learns about it through the check-in channel
 * (checkinService): its next `agentmaestro_task_log` returns `pending.interrupted`.
 *
 * A REJECT-reopen carries its feedback itself. With "reopen, THEN a handoff with
 * the feedback" as two separate operations, the implementer's auto-claim could
 * fire on the reopen event before the handoff existed and resubmit IDENTICAL
 * work. Therefore:
 *  - `feedback.text` creates the feedback handoff IN THE SAME call, so there is
 *    no window in which the task is open but the feedback is missing.
 *  - The task carries `reopenedAt`; the auto-claim (findAddressedOpenTask) only
 *    admits such a task once a handoff with createdAt >= reopenedAt exists. A
 *    reject-reopen WITHOUT feedback deliberately stays open and waits for the
 *    architect.
 *  - `in_progress → open` (withdrawal/orphan) does NOT set `reopenedAt`: there is
 *    no review feedback to wait for and the task must be claimable immediately
 *    (watchdog path).
 *
 * Reopen while the agent is busy: `review` no longer binds the agent, so it may
 * already hold another in_progress task when the review is rejected. The reopened
 * task is then ASSIGNED to the agent again (`assignedTo` stays, `claimedBy` is NOT
 * set) but not claimed automatically. The one-task guard in
 * `findAddressedOpenTask` (only `in_progress` counts as held) leaves it open and
 * addressed until the agent is free. There is never a second concurrent
 * in_progress claim, and the rejection is not lost.
 */
export function reopenTask(
  cwd: string,
  id: string,
  feedback?: { text: string; from?: string; to?: string },
): Task {
  const { task } = getTask(cwd, id);
  if (task.status !== 'review' && task.status !== 'in_progress') {
    throw new Error(`Task ${id} cannot transition ${task.status} → open; expected review → open or in_progress → open`);
  }
  const isReject = task.status === 'review';
  const updated = updateTask(cwd, id, {
    status: 'open',
    claimedBy: undefined,
    ...(isReject ? { reopenedAt: new Date().toISOString() } : {}),
  });
  // The handoff is created AFTER reopenedAt is set, so its createdAt is guaranteed
  // to be >= reopenedAt and the claim guard releases the task with this handoff
  // right away. The order matters here.
  if (feedback?.text?.trim()) {
    createHandoff(cwd, {
      fromRole: 'architect',
      toRole: 'implementer',
      fromAgent: feedback.from,
      toAgent: feedback.to ?? task.assignedTo,
      taskId: id,
      summary: feedback.text.trim(),
      context: `Review feedback for ${id} (reopen with --feedback).`,
    });
  }
  return updated;
}

/**
 * Permanently delete a task: remove its markdown file and drop it from the
 * search index. Unlike {@link cancelTask} (which just flips status), this
 * leaves no trace — used to purge ghost/test tasks from the board. Idempotent:
 * a missing file is not an error.
 */
export function deleteTask(cwd: string, id: string): { id: string } {
  if (!id) throw new Error('Task ID is required');
  const filePath = join(getEntityDir(cwd, 'tasks'), `${id}.md`);
  rmSync(filePath, { force: true });

  const index = new Index(cwd);
  index.remove(id);
  index.close();

  return { id };
}

/**
 * Address an OPEN task to an agent without claiming it: sets assignedTo but
 * leaves the status untouched (open). The agent's `agentmaestro work` then auto-
 * claims it (assignedTo match), so the architect can route a specific task to
 * a specific agent and have a waiting daemon pick it up.
 */
export function assignTask(cwd: string, id: string, agentName: string): Task {
  const resolved = resolveAgentName(cwd, agentName);
  const { task } = getTask(cwd, id);
  return updateTask(cwd, id, {
    assignedTo: resolved,
    claimedBy: task.status === 'in_progress' ? resolved : undefined,
  });
}

function getPreferredReviewer(cwd: string): string | undefined {
  try {
    return loadConfig(cwd).roles.reviewer?.preferredAgent;
  } catch {
    return undefined;
  }
}

export interface TaskSearchFilters {
  status?: string;
  role?: string;
  assignedTo?: string;
  priority?: string;
}

export interface TaskSearchHit {
  id: string;
  title: string;
  status?: string;
  role?: string;
  assignedTo?: string;
  priority?: string;
  filePath: string;
  titleHit: boolean;
  snippet: string;
  score: number;
}

/**
 * Full-text search over task titles AND descriptions, combinable
 * with status/role/assignedTo/priority filters. Relevance-ordered (bm25).
 * Priority is not an index column, so it is read from each hit's frontmatter —
 * the result set is small enough that this beats an index migration.
 */
export function searchTasks(cwd: string, query: string, filters: TaskSearchFilters = {}): TaskSearchHit[] {
  const index = new Index(cwd);
  let rows;
  try {
    rows = index.searchTaskRows(query, filters);
  } finally {
    index.close();
  }
  const hits = rows.map((row) => {
    let priority: string | undefined;
    try {
      const { frontmatter } = readEntity(row.filePath);
      priority = typeof frontmatter.priority === 'string' ? frontmatter.priority : undefined;
    } catch {
      /* file gone between index and read — hit still counts */
    }
    return { ...row, priority };
  });
  return filters.priority ? hits.filter((h) => h.priority === filters.priority) : hits;
}

export function toIndexEntry(task: Task, filePath: string) {
  return {
    id: task.id,
    type: 'task',
    title: task.title,
    content: `${task.description} ${task.tags.join(' ')}`,
    filePath,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    status: task.status,
    role: task.role,
    assignedTo: task.assignedTo,
    claimedBy: task.claimedBy,
    reviewer: task.reviewer,
    // The auto-claim guard (findAddressedOpenTask) needs the reopen time in the
    // index without loading every candidate task individually.
    reopenedAt: task.reopenedAt,
    externalRef: task.externalRef,
    tags: JSON.stringify(task.tags),
  };
}
