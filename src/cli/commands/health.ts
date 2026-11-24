import type { HealthReport } from '../../core/services/presenceService.js';

/** `agentmaestro health` — compact hub status + per-agent traffic light. */

const LIGHT: Record<string, string> = {
  active: '●', // green — acted <2min ago
  busy: '●',   // blue — working a task
  orphan: '◉', // orange — orphaned in_progress claim of an internal agent
  idle: '○',   // gray — nothing in flight
  stale: '●',  // red — >10min silent with an open assignment
  'on-demand': '◇', // architect-dispatched, intentionally session-less
};

function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function fmtAgo(sec: number | undefined): string {
  return sec === undefined ? 'never seen' : `${fmtDuration(sec)} ago`;
}

export function printHealth(h: HealthReport): void {
  const c = h.counts;
  console.log(
    `hub: ${h.status} · v${h.version} · up ${fmtDuration(h.uptimeSec)} · ` +
      `${c.tasks} tasks (${c.open} open, ${c.inProgress} in progress, ${c.review} review) · ${c.unreadMessages} unread`,
  );
  for (const error of h.indexErrors ?? []) {
    console.log(`! index error · ${error.filePath} · ${error.error}`);
  }
  if (h.agents.length === 0) {
    console.log('no agents yet');
    return;
  }
  const width = Math.max(...h.agents.map((a) => a.name.length));
  for (const a of h.agents) {
    const light = LIGHT[a.state] ?? '○';
    const task = a.taskId ? ` ${a.taskId}${a.state === 'stale' ? ' open' : ''} ·` : '';
    const loop = a.dispatch === 'architect'
      ? ' · architect dispatch'
      : a.inLoop
      ? ` · in loop ${fmtAgo(a.loopSinceAgoSec)}`
      : a.loopExitReason
        ? ` · out of loop ${fmtAgo(a.loopExitAgoSec)} (${a.loopExitReason})`
        : ' · loop unknown';
    console.log(`${a.name.padEnd(width)}  ${light} ${a.state} [${a.dispatch}]${task} ${fmtAgo(a.lastSeenAgoSec)}${loop}`);
  }
}
