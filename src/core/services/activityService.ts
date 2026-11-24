import { getTask } from './taskService.js';
import { Index } from '../index.js';
import { readEntity } from '../files.js';
import { MemorySchema } from '../schema.js';
import type { ActivityItem } from '../schema.js';

/**
 * Build a time-sorted activity timeline for a single task.
 *
 * Sources (all assembled without rebuilding existing data):
 *   - Task file   → "created" event + final status/assignee event
 *   - Handoffs    → "handoff" events (filtered from SQLite by taskId)
 *   - Memory      → "result" events (filtered from SQLite by relatedTasks)
 *
 * Each item: { at, kind, actor, summary, meta? }
 * The meta object carries tokens/duration badges when the agent supplied them,
 * and routing details (fromRole/toRole) for handoff items.
 */
export function getTaskActivity(cwd: string, taskId: string): ActivityItem[] {
  const { task } = getTask(cwd, taskId);

  const items: ActivityItem[] = [];

  // ── 1. Created event ─────────────────────────────────────────────────────
  items.push({
    at: task.createdAt,
    kind: 'created',
    actor: task.role ?? 'user',
    summary: 'Task created',
  });

  // ── 2. Handoff events ────────────────────────────────────────────────────
  const index = new Index(cwd);
  const handoffEntries = index.listHandoffsByTask(taskId);
  index.close();

  for (const h of handoffEntries) {
    const from = h.fromRole ?? '?';
    const to = h.toRole ?? '?';
    const meta: Record<string, unknown> = {
      handoffId: h.id,
      fromRole: h.fromRole,
      toRole: h.toRole,
    };
    if (h.fromAgent) meta.fromAgent = h.fromAgent;
    if (h.toAgent) meta.toAgent = h.toAgent;

    items.push({
      at: h.createdAt,
      kind: 'handoff',
      actor: `${from} → ${to}`,
      summary: h.title,
      meta,
    });
  }

  // ── 3. Memory / result events ────────────────────────────────────────────
  const memIndex = new Index(cwd);
  const memEntries = memIndex.listMemoryByTask(taskId);
  memIndex.close();

  for (const entry of memEntries) {
    // Read the file to get category, tokens, duration, by (not stored in index)
    let category: string = 'technical';
    let tokens: number | undefined;
    let duration: number | undefined;
    let by: string | undefined;

    try {
      const { frontmatter } = readEntity(entry.filePath);
      const parsed = MemorySchema.safeParse(frontmatter);
      if (parsed.success) {
        category = parsed.data.category;
        tokens = parsed.data.tokens;
        duration = parsed.data.duration;
        by = parsed.data.by;
      }
    } catch {
      // File unreadable — use index-level data and defaults
    }

    const meta: Record<string, unknown> = { memoryId: entry.id, category };
    if (tokens != null) meta.tokens = tokens;
    if (duration != null) meta.duration = duration;
    if (by != null) meta.by = by;

    items.push({
      at: entry.createdAt,
      kind: 'result',
      actor: category,
      summary: entry.title,
      meta,
    });
  }

  // ── 4. Current status event (only when task has progressed past "open") ──
  // We use updatedAt as the timestamp; this is a best-effort reconstruction
  // since we don't yet have a persistent per-transition audit log.
  if (task.status !== 'open') {
    let summary: string;
    switch (task.status) {
      case 'in_progress':
        summary = task.claimedBy ? `Claimed by ${task.claimedBy}` : task.assignedTo ? `Claimed by ${task.assignedTo}` : 'Claimed';
        break;
      case 'review':
        summary = 'Submitted for review';
        break;
      case 'done':
        summary = 'Task completed';
        break;
      case 'cancelled':
        summary = 'Task cancelled';
        break;
      default:
        summary = `Status: ${task.status}`;
    }

    const meta: Record<string, unknown> = { status: task.status };
    if (task.assignedTo) meta.assignedTo = task.assignedTo;
    if (task.claimedBy) meta.claimedBy = task.claimedBy;
    if (task.doneBy) meta.by = task.doneBy;
    if (task.doneTokens != null) meta.tokens = task.doneTokens;
    if (task.doneDuration != null) meta.duration = task.doneDuration;

    items.push({
      at: task.updatedAt,
      kind: 'status',
      actor: task.doneBy ?? task.claimedBy ?? task.assignedTo ?? task.role ?? 'unknown',
      summary,
      meta,
    });
  }

  // ── Sort by timestamp, ascending ──────────────────────────────────────────
  items.sort((a, b) => a.at.localeCompare(b.at));

  return items;
}
