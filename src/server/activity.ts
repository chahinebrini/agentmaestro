import { loadConfig } from '../core/config.js';
import { listTasks } from '../core/services/taskService.js';
import { agentAvatar, designTokensCss, escapeHtml, appHeader, appHeaderCss, taskModalHtml, appHeaderJs } from './ui-shared.js';
import type { IndexEntry } from '../core/index.js';

function compactDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function ago(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return `${compactDuration(Date.now() - t)} ago`;
}

function totalTime(t: IndexEntry): string {
  const start = Date.parse(t.createdAt);
  const end = Date.parse(t.updatedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return '';
  return compactDuration(end - start);
}

function snippet(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}...`;
}

export function renderActivityHtml(cwd: string): string {
  const config = loadConfig(cwd);
  const tasks = listTasks(cwd);
  const done = tasks.filter((t) => t.status === 'done').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Messaging lives on its own /messages page now — /activity is tasks-only.
  const activityRows = [
    ...tasks.map((t) => ({
      at: t.updatedAt || t.createdAt,
      html: `<a class="activity-row" href="/tasks/${encodeURIComponent(t.id)}">
  <span class="kind kind-task">task</span>
  <div class="activity-main"><span class="id">${escapeHtml(t.id)}</span> ${escapeHtml(snippet(t.title))}</div>
  <span class="state">${escapeHtml(t.status ?? 'open')}</span>
</a>`,
    })),
  ].sort((a, b) => b.at.localeCompare(a.at));

  const activity = activityRows.length
    ? activityRows.slice(0, 40).map((r) => r.html).join('')
    : '<div class="empty">No activity yet.</div>';

  const archive = done.length
    ? done
        .map(
          (t) => `<a class="task-row" href="/tasks/${encodeURIComponent(t.id)}">
  <span class="id">${escapeHtml(t.id)}</span>
  <span class="title">${escapeHtml(t.title)}</span>
  <span class="meta">${escapeHtml(totalTime(t))}</span>
  <span class="agent">${agentAvatar(t.assignedTo, { size: 24 })}</span>
</a>`,
        )
        .join('')
    : '<div class="empty">No done tasks yet.</div>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <title>${escapeHtml(config.displayName)} Activity</title>
  <style>
    ${designTokensCss()}
    ${appHeaderCss()}
    body { padding: var(--header-space) 20px 32px; }
    .id,.meta,.state { color:var(--muted);font:12px/1.4 var(--font-mono); }
    main { max-width:1120px;margin:0 auto;display:grid;grid-template-columns:minmax(0,1.2fr) minmax(320px,.8fr);gap:12px;align-items:start; }
    .panel { background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px;min-width:0; }
    .panel-head { display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px; }
    h1 { font-size:18px;margin:0; }
    .activity-list,.task-list { display:grid;gap:7px; }
    .activity-row { display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;align-items:start;color:inherit;text-decoration:none;border-top:1px solid var(--border);padding:8px 0; }
    .activity-row:first-child { border-top:0;padding-top:0; }
    .kind { font:10px/1.4 var(--font-mono);border-radius:999px;padding:1px 6px;border:1px solid var(--border);white-space:nowrap; }
    .kind-task { color:var(--status-review);border-color:rgba(210,153,34,.32);background:rgba(210,153,34,.08); }
    .activity-main,.title { min-width:0;overflow-wrap:anywhere; }
    .task-row { display:grid;grid-template-columns:82px minmax(0,1fr) 74px auto;gap:10px;align-items:center;color:inherit;text-decoration:none;border-top:1px solid var(--border);padding:8px 0; }
    .task-row:first-child { border-top:0;padding-top:0; }
    .task-row:hover,.activity-row:hover { color:var(--text); }
    .agent { display:flex;justify-content:flex-end; }
    .empty { color:var(--muted);font-size:12px; }
    @media (max-width:860px){ main{grid-template-columns:1fr} }
    @media (max-width:560px){ .activity-row,.task-row{grid-template-columns:1fr;gap:4px}.agent{justify-content:flex-start} }
  </style>
</head>
<body>
  ${appHeader(config.projectName, 'activity', config.displayName)}
  <main>
    <section class="panel">
      <div class="panel-head"><h1>Recent Activity</h1><span class="meta">${activityRows.length} events</span></div>
      <div class="activity-list">${activity}</div>
    </section>
    <section class="panel">
      <div class="panel-head"><h1>Done Archive</h1><span class="meta">${done.length} done</span></div>
      <div class="task-list">${archive}</div>
    </section>
  </main>
  ${taskModalHtml()}
  ${appHeaderJs()}
</body>
</html>`;
}
