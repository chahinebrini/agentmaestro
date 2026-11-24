/**
 * Pure, dependency-free helpers for the board v2 UI.
 * These run BOTH in vitest (server-side) and in the browser — board/index.ts
 * injects them into the inline <script> via Function.prototype.toString().
 * Therefore: no imports, no closures over module state, ES2019 syntax only.
 */

export interface KpiTask {
  id: string;
  status?: string;
  assignedTo?: string;
  reviewer?: string;
  createdAt?: string;
  updatedAt?: string;
  claimedAt?: string;
}

export interface AgentChip {
  name: string;
  minutes: number | null;
}

const DAY_MS = 24 * 3600 * 1000;

/** Cap a chip list at `max` visible entries, reporting how many were hidden. */
export function capChips<T>(chips: T[], max: number): { visible: T[]; hidden: number } {
  const visible = chips.slice(0, Math.max(0, max));
  return { visible, hidden: chips.length - visible.length };
}

/** Done-card model: share of non-cancelled tasks done + done in the last 7 days. */
export function doneStats(
  tasks: KpiTask[],
  now?: number,
): { done: number; total: number; pct: number; doneThisWeek: number } {
  const t0 = now ?? Date.now();
  const relevant = tasks.filter((t) => t.status !== 'cancelled');
  const doneTasks = relevant.filter((t) => t.status === 'done');
  const weekAgo = t0 - 7 * DAY_MS;
  const doneThisWeek = doneTasks.filter(
    (t) => t.updatedAt && new Date(t.updatedAt).getTime() >= weekAgo,
  ).length;
  const pct = relevant.length === 0 ? 0 : Math.round((doneTasks.length / relevant.length) * 100);
  return { done: doneTasks.length, total: relevant.length, pct, doneThisWeek };
}

/** Local midnight for a timestamp (exported: co-injected into the browser page). */
export function dayStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Backlog (open) count for each of the last `days` days, oldest first.
 * Approximation: a task counts as backlog on day D when it existed by end of D
 * and was not yet moved out of 'open' (non-open tasks use updatedAt as the
 * transition timestamp; still-open tasks are backlog on every day since creation).
 */
export function backlogSeries(tasks: KpiTask[], days: number, now?: number): number[] {
  const today = dayStart(now ?? Date.now());
  const out: number[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const endOfDay = today - i * DAY_MS + DAY_MS - 1;
    let count = 0;
    for (const t of tasks) {
      const created = t.createdAt ? new Date(t.createdAt).getTime() : 0;
      if (created > endOfDay) continue;
      if (t.status === 'open') {
        count++;
      } else if (t.status !== 'cancelled') {
        const left = t.updatedAt ? new Date(t.updatedAt).getTime() : created;
        if (left > endOfDay) count++; // was still open on that day
      }
    }
    out.push(count);
  }
  return out;
}

/** Done-per-day counts for the last `days` days, oldest first. */
export function throughputSeries(tasks: KpiTask[], days: number, now?: number): number[] {
  const today = dayStart(now ?? Date.now());
  const out: number[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const start = today - i * DAY_MS;
    const end = start + DAY_MS - 1;
    out.push(
      tasks.filter(
        (t) =>
          t.status === 'done' &&
          t.updatedAt &&
          new Date(t.updatedAt).getTime() >= start &&
          new Date(t.updatedAt).getTime() <= end,
      ).length,
    );
  }
  return out;
}

/** Build SVG line + area path data for a value series. Values are top-anchored (max = y 0). */
export function areaPath(
  values: number[],
  w: number,
  h: number,
): { line: string; area: string } {
  if (values.length === 0) return { line: '', area: '' };
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  const step = values.length > 1 ? w / (values.length - 1) : 0;
  const pts = values.map((v, i) => {
    const x = Math.round(i * step * 100) / 100;
    const y = span === 0 ? h / 2 : Math.round(((max - v) / span) * h * 100) / 100;
    return `${x},${y}`;
  });
  const line = `M${pts.join(' L')}`;
  return { line, area: `${line} L${w},${h} L0,${h} Z` };
}

/** Chip model for one status lane (in_progress → assignedTo, review → reviewer). */
export function laneChips(tasks: KpiTask[], status: string, now?: number): AgentChip[] {
  const t0 = now ?? Date.now();
  return tasks
    .filter((t) => t.status === status)
    .map((t) => {
      const name = status === 'review' ? t.reviewer ?? t.assignedTo : t.assignedTo;
      const since = t.claimedAt ?? t.updatedAt;
      return {
        name: name ?? '?',
        minutes: since ? Math.max(0, Math.round((t0 - new Date(since).getTime()) / 60000)) : null,
      };
    })
    .filter((c) => c.name !== '?');
}
