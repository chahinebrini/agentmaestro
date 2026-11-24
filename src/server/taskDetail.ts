import { boardNotesCss, boardNotesJs, renderBoardNotes } from './boardNotes.js';
import { loadConfig } from '../core/config.js';
import { getTask } from '../core/services/taskService.js';
import { getTaskActivity } from '../core/services/activityService.js';
import { getDecision } from '../core/services/decisionService.js';
import { getHandoff, listHandoffs } from '../core/services/handoffService.js';
import { readTaskLog, type TaskLogEntry } from '../core/services/taskLogService.js';
import { agentAvatar, designTokensCss, escapeHtml, statusPill, appHeader, appHeaderCss, taskModalHtml, appHeaderJs } from './ui-shared.js';
import type { ActivityItem, Decision, Handoff } from '../core/schema.js';

function ago(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function compactDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function elapsed(startIso: string, endIso?: string): string {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso ?? new Date().toISOString());
  if (Number.isNaN(start) || Number.isNaN(end)) return '';
  return compactDuration(end - start);
}

function msToHuman(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  if (value < 1000) return `${value}ms`;
  return compactDuration(value);
}

function metaBadges(meta: ActivityItem['meta']): string {
  if (!meta) return '';
  const badges: string[] = [];
  if (typeof meta.tokens === 'number') badges.push(`<span class="badge badge-tokens">${escapeHtml(String(meta.tokens))}&thinsp;tok</span>`);
  if (typeof meta.duration === 'number') badges.push(`<span class="badge badge-duration">${escapeHtml(msToHuman(meta.duration))}</span>`);
  if (typeof meta.handoffId === 'string') badges.push(`<span class="badge">${escapeHtml(meta.handoffId)}</span>`);
  if (typeof meta.memoryId === 'string') badges.push(`<span class="badge">${escapeHtml(meta.memoryId)}</span>`);
  if (typeof meta.status === 'string') badges.push(`<span class="badge">${escapeHtml(meta.status)}</span>`);
  if (typeof meta.by === 'string') badges.push(`<span class="badge">by ${escapeHtml(meta.by)}</span>`);
  return badges.length ? `<div class="badges">${badges.join('')}</div>` : '';
}

export function renderTaskDetailHtml(cwd: string, id: string): string {
  const config = loadConfig(cwd);
  const { task } = getTask(cwd, id);
  const activity = getTaskActivity(cwd, id);
  const handoffs: Handoff[] = listHandoffs(cwd)
    .filter((h) => h.taskId === id)
    .map((entry) => {
      try {
        return getHandoff(cwd, entry.id).handoff;
      } catch {
        return {
          id: entry.id,
          fromRole: entry.fromRole ?? '?',
          toRole: entry.toRole ?? '?',
          fromAgent: entry.fromAgent,
          toAgent: entry.toAgent,
          taskId: entry.taskId,
          summary: entry.title,
          context: entry.content,
          decisions: [],
          openQuestions: [],
          nextSteps: [],
          createdAt: entry.createdAt,
        };
      }
    });

  const decisionIds = Array.from(new Set(handoffs.flatMap((h) => h.decisions ?? [])));
  const decisions: Decision[] = decisionIds
    .map((decisionId) => {
      try {
        return getDecision(cwd, decisionId).decision;
      } catch {
        return undefined;
      }
    })
    .filter((d): d is Decision => Boolean(d));

  const taskStats = [
    `<span class="stat"><strong>created</strong>${escapeHtml(ago(task.createdAt))}</span>`,
    `<span class="stat"><strong>updated</strong>${escapeHtml(ago(task.updatedAt))}</span>`,
    `<span class="stat"><strong>duration</strong>${escapeHtml(elapsed(task.createdAt, task.status === 'done' || task.status === 'cancelled' ? task.updatedAt : undefined))}</span>`,
    task.doneTokens != null ? `<span class="stat"><strong>tokens</strong>${escapeHtml(String(task.doneTokens))}</span>` : '',
    task.doneDuration != null ? `<span class="stat"><strong>done time</strong>${escapeHtml(msToHuman(task.doneDuration))}</span>` : '',
  ].filter(Boolean).join('');

  const handoffRows = handoffs.length
    ? handoffs
        .map(
          (h) => `<article class="item">
  <div class="item-top"><span class="id">${escapeHtml(h.id)}</span><span class="when">${escapeHtml(ago(h.createdAt))}</span></div>
  <div class="route">${escapeHtml(h.fromRole)} ${h.fromAgent ? agentAvatar(h.fromAgent, { size: 22 }) : ''}<span>to</span>${escapeHtml(h.toRole)} ${h.toAgent ? agentAvatar(h.toAgent, { size: 22 }) : ''}</div>
  <p>${escapeHtml(h.summary)}</p>
  ${h.decisions?.length ? `<div class="badges">${h.decisions.map((decisionId) => `<a class="badge" href="/decisions#${escapeHtml(decisionId)}">${escapeHtml(decisionId)}</a>`).join('')}</div>` : ''}
</article>`,
        )
        .join('')
    : '<div class="empty">No handoffs for this task.</div>';

  const decisionRows = decisions.length
    ? decisions
        .map(
          (d) => `<article class="item" id="${escapeHtml(d.id)}">
  <div class="item-top"><span class="id">${escapeHtml(d.id)}</span><span class="badge decision-status">${escapeHtml(d.status)}</span><span class="when">${escapeHtml(ago(d.updatedAt || d.createdAt))}</span></div>
  <h3>${escapeHtml(d.title)}</h3>
  <p><strong>Decision</strong> ${escapeHtml(d.decision)}</p>
  ${d.context ? `<p><strong>Reasoning</strong> ${escapeHtml(d.context)}</p>` : ''}
  ${d.consequences?.length ? `<div class="meta-block"><strong>Consequences</strong>${d.consequences.map((c) => `<span>${escapeHtml(c)}</span>`).join('')}</div>` : ''}
  ${d.alternatives?.length ? `<div class="meta-block"><strong>Alternatives</strong>${d.alternatives.map((a) => `<span>${escapeHtml(a)}</span>`).join('')}</div>` : ''}
</article>`,
        )
        .join('')
    : '<div class="empty">No linked decisions for this task.</div>';

  const logEntries: TaskLogEntry[] = readTaskLog(cwd, id);
  const logLine = (e: TaskLogEntry) =>
    `<div class="log-line" data-level="${escapeHtml(e.level ?? 'info')}"><span class="log-ts">${escapeHtml(ago(e.ts))}</span>${e.agent ? `<span class="log-agent">${escapeHtml(e.agent)}</span>` : ''}<span class="log-text">${escapeHtml(e.text)}</span></div>`;
  const consoleRows = logEntries.length
    ? logEntries.map(logLine).join('')
    : '<div class="empty" data-empty>No console output yet.</div>';

  const activityRows = activity.length
    ? activity
        .map(
          (a) => `<article class="activity-row">
  <span class="when">${escapeHtml(ago(a.at))}</span>
  <span class="kind">${escapeHtml(a.kind)}</span>
  <div class="summary">${escapeHtml(a.summary)}${metaBadges(a.meta)}</div>
  <span class="actor">${escapeHtml(a.actor)}</span>
</article>`,
        )
        .join('')
    : '<div class="empty">No activity yet.</div>';

  const title = escapeHtml(task.title);
  const titleHtml = task.title.length > 120
    ? `<details class="long-title"><summary>${escapeHtml(`${task.title.slice(0, 117)}…`)}</summary><p>${title}</p></details>`
    : `<h1>${title}</h1>`;
  const descriptionHtml = task.description.trim()
    ? `<section class="task-copy"><h2>Summary</h2><p>${escapeHtml(task.description)}</p></section>`
    : '';
  const decisionsHtml = task.architectDecision || task.ownerDecision
    ? `<section class="task-copy decisions"><h2>Decision</h2>${task.architectDecision ? `<div><h3>Architect</h3><p>${escapeHtml(task.architectDecision)}</p></div>` : ''}${task.ownerDecision ? `<div><h3>Owner</h3><p>${escapeHtml(task.ownerDecision)}</p></div>` : ''}</section>`
    : '';
  const acceptanceHtml = task.acceptanceCriteria.length
    ? `<section class="task-copy"><h2>Acceptance criteria</h2><ul>${task.acceptanceCriteria.map((criterion) => `<li>${escapeHtml(criterion)}</li>`).join('')}</ul></section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <title>${escapeHtml(task.id)} · ${escapeHtml(config.displayName)}</title>
  <style>
    ${designTokensCss()}
    ${boardNotesCss()}
    ${appHeaderCss()}
    body { padding: var(--header-space) 20px 32px; }
    .id,.when,.actor { color:var(--muted);font:12px/1.4 var(--font-mono); }
    main { max-width:1040px;margin:0 auto;display:grid;gap:12px; }
    .hero,.panel { background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px; }
    .topline,.item-top { display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px; }
    h1,.long-title summary { font-size:20px;line-height:1.25;margin:0 0 10px;overflow-wrap:anywhere;font-weight:500; }
    .long-title summary { cursor:pointer; }
    .long-title p,.task-copy p { white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.6 var(--font-sans);font-weight:400;color:var(--text); }
    .task-copy { border-top:1px solid var(--border);padding-top:12px;margin-top:12px; }
    .task-copy ul { margin:0;padding-left:20px;font:14px/1.6 var(--font-sans); }
    .decisions { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px; }
    .decisions>h2 { grid-column:1/-1; }
    h2 { font-size:14px;margin:0 0 10px; }
    h3 { font-size:13px;margin:0 0 8px;overflow-wrap:anywhere; }
    pre { margin:10px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted);font:12px/1.5 var(--font-mono); }
    .stats { display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 0; }
    .stat,.badge { display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(148,163,184,.25);background:rgba(148,163,184,.08);border-radius:999px;padding:2px 8px;color:var(--muted);font:11px/1.4 var(--font-mono);text-decoration:none; }
    .stat strong { color:var(--text);font-weight:650; }
    .badge-tokens { color:#A371F7;border-color:rgba(163,113,247,.28);background:rgba(163,113,247,.12); }
    .badge-duration { color:#FFA657;border-color:rgba(255,166,87,.28);background:rgba(255,166,87,.12); }
    .decision-status { color:var(--status-done);border-color:rgba(34,197,94,.32);background:rgba(34,197,94,.10); }
    .route { display:flex;align-items:center;gap:7px;flex-wrap:wrap;color:var(--muted);font-size:12px;margin-bottom:6px; }
    .item { border-top:1px solid var(--border);padding:10px 0; }
    .item:first-of-type { border-top:0;padding-top:0; }
    .item p { margin:0 0 8px;overflow-wrap:anywhere; }
    .item p:last-child { margin-bottom:0; }
    .badges { display:flex;gap:5px;flex-wrap:wrap;margin-top:6px; }
    .meta-block { display:grid;gap:4px;margin-top:8px;color:var(--muted);font-size:12px; }
    .meta-block strong { color:var(--text); }
    .activity-row { display:grid;grid-template-columns:80px 82px minmax(0,1fr) auto;gap:8px;align-items:start;border-top:1px solid var(--border);padding:8px 0; }
    .activity-row:first-child { border-top:0;padding-top:0; }
    .kind { color:var(--accent);font:11px/1.4 var(--font-mono); }
    .summary { min-width:0;overflow-wrap:anywhere; }
    .empty { color:var(--muted); }
    .console { max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:2px;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px;font:12px/1.5 var(--font-mono); }
    .log-line { display:flex;gap:8px;align-items:baseline;overflow-wrap:anywhere; }
    .log-ts { color:var(--muted);white-space:nowrap;flex:0 0 auto; }
    .log-agent { color:var(--accent);white-space:nowrap;flex:0 0 auto; }
    .log-text { color:var(--text);flex:1 1 auto;min-width:0; }
    .log-line[data-level="status"] .log-text { color:var(--status-review); }
    .log-line[data-level="warn"] .log-text { color:var(--status-review); }
    .log-line[data-level="error"] .log-text { color:#F85149; }
    @media (max-width:640px){ .activity-row{grid-template-columns:1fr}.actor{white-space:normal} }
  </style>
</head>
<body>
  ${appHeader(config.projectName, 'task', config.displayName)}
  <main>
    <section class="hero">
      <div class="topline"><span class="id">${escapeHtml(task.id)}</span>${statusPill(task.status)}${task.assignedTo ? agentAvatar(task.assignedTo, { size: 24 }) : ''}</div>
      ${titleHtml}
      <div class="stats">${taskStats}</div>
      ${descriptionHtml}${decisionsHtml}${acceptanceHtml}
      ${renderBoardNotes(cwd, 'tasks', id)}
    </section>
    <section class="panel">
      <h2>Live Console</h2>
      <div class="console" id="taskConsole">${consoleRows}</div>
    </section>
    <section class="panel">
      <h2>Handoffs</h2>
      ${handoffRows}
    </section>
    <section class="panel">
      <h2>Decisions &amp; Reasoning</h2>
      ${decisionRows}
    </section>
    <section class="panel">
      <h2>Activity</h2>
      ${activityRows}
    </section>
  </main>
  ${taskModalHtml()}
  ${appHeaderJs()}
  ${boardNotesJs()}
  <script>
  (function(){
    var TASK_ID = ${JSON.stringify(task.id)};
    var box = document.getElementById('taskConsole');
    if(!box || !('EventSource' in window)) return;
    function fmtAgo(iso){ var t=Date.parse(iso); if(isNaN(t))return''; var s=Math.max(0,Math.floor((Date.now()-t)/1000)); if(s<60)return s+'s'; var m=Math.floor(s/60); if(m<60)return m+'m'; var h=Math.floor(m/60); if(h<24)return h+'h'; return Math.floor(h/24)+'d'; }
    function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
    function append(p){
      var empty=box.querySelector('[data-empty]'); if(empty) empty.remove();
      var el=document.createElement('div'); el.className='log-line'; el.setAttribute('data-level', p.level||'info');
      el.innerHTML='<span class="log-ts">'+esc(fmtAgo(p.ts||new Date().toISOString()))+' ago</span>'+(p.agent?'<span class="log-agent">'+esc(p.agent)+'</span>':'')+'<span class="log-text">'+esc(p.text)+'</span>';
      box.appendChild(el); box.scrollTop = box.scrollHeight;
    }
    try {
      var s=new EventSource('/events');
      s.addEventListener('task-log', function(ev){ try{ var p=JSON.parse(ev.data); if(p && p.taskId===TASK_ID) append(p); }catch(_){} });
      window.addEventListener('pagehide', function(){ try{ s.close(); }catch(_){} });
    } catch(_){}
  })();
  </script>
</body>
</html>`;
}
