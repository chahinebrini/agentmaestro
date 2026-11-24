import { loadConfig } from '../core/config.js';
import { listMessages, getMessage } from '../core/services/messageService.js';
import { getRoster } from '../core/services/rosterService.js';
import { agentAvatar, designTokensCss, escapeHtml, appHeader, appHeaderCss, taskModalHtml, appHeaderJs } from './ui-shared.js';
import type { Message } from '../core/schema.js';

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

function snippet(text: string, max = 88): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}...`;
}

/** Stable, order-independent key for the conversation between two agents. */
function convoKey(a: string, b: string): string {
  return [a, b].map((s) => s.toLowerCase()).sort().join('__');
}

interface Convo {
  key: string;
  a: string;
  b: string;
  messages: Message[]; // oldest → newest
  lastAt: string;
  unread: number; // messages addressed to the viewer not yet read/acked
}

/**
 * The /messages conversation view: messaging split cleanly out of /activity.
 * Two columns — left the conversation list grouped by {from,to} pair, right the
 * selected thread rendered as bubbles aligned by the viewer (`?as=<agent>`,
 * default `architect`). Live via its own EventSource('/events'), reloading on
 * message events. Reply indentation is driven by `replyTo`.
 */
export function renderMessagesHtml(cwd: string, asAgent?: string, selectedKey?: string): string {
  const config = loadConfig(cwd);
  const viewer = (asAgent && asAgent.trim()) || 'architect';

  // Load full messages (frontmatter has replyTo + status); fall back to the
  // lightweight index entry when a file can't be read.
  const entries = listMessages(cwd);
  const messages: Message[] = entries.map((e) => {
    try {
      return getMessage(cwd, e.id).message;
    } catch {
      return {
        id: e.id,
        from: e.from,
        to: e.to,
        text: e.text,
        taskId: e.taskId,
        status: (e.status as Message['status']) ?? 'unread',
        createdAt: e.createdAt,
        updatedAt: e.createdAt,
      } as Message;
    }
  });

  // Group into conversations.
  const convos = new Map<string, Convo>();
  for (const m of messages) {
    const key = convoKey(m.from, m.to);
    let c = convos.get(key);
    if (!c) {
      c = { key, a: m.from, b: m.to, messages: [], lastAt: m.createdAt, unread: 0 };
      convos.set(key, c);
    }
    c.messages.push(m);
    if (m.createdAt > c.lastAt) c.lastAt = m.createdAt;
    const toViewer = m.to.toLowerCase() === viewer.toLowerCase();
    if (toViewer && (m.status === 'unread' || m.status === 'delivered')) c.unread += 1;
  }
  const convoList = [...convos.values()].sort((x, y) => y.lastAt.localeCompare(x.lastAt));
  for (const c of convoList) c.messages.sort((x, y) => x.createdAt.localeCompare(y.createdAt));

  const selected = convoList.find((c) => c.key === selectedKey) ?? convoList[0];

  const convoRows = convoList.length
    ? convoList
        .map((c) => {
          const last = c.messages[c.messages.length - 1];
          const active = selected && c.key === selected.key;
          return `<a class="convo${active ? ' active' : ''}" href="/messages?as=${encodeURIComponent(viewer)}&c=${encodeURIComponent(c.key)}">
  <span class="pair">${agentAvatar(c.a, { size: 26 })}${agentAvatar(c.b, { size: 26 })}</span>
  <span class="convo-main">
    <span class="convo-names">${escapeHtml(c.a)} &harr; ${escapeHtml(c.b)}</span>
    <span class="convo-snippet">${escapeHtml(snippet(last?.text ?? ''))}</span>
  </span>
  <span class="convo-meta">
    ${c.unread ? `<span class="badge">${c.unread}</span>` : ''}
    <span class="when">${escapeHtml(ago(c.lastAt))}</span>
  </span>
</a>`;
        })
        .join('')
    : '<div class="empty">No conversations yet.</div>';

  const statusLabel = (s: string) => (s === 'acked' ? 'acked' : s === 'read' ? 'read' : s === 'delivered' ? 'delivered' : 'sent');

  const thread = selected
    ? selected.messages
        .map((m) => {
          const mine = m.from.toLowerCase() === viewer.toLowerCase();
          const isReply = !!m.replyTo;
          return `<div class="bubble-row ${mine ? 'sent' : 'recv'}${isReply ? ' reply' : ''}">
  <div class="bubble">
    <div class="bubble-head">${agentAvatar(m.from, { size: 20 })}<span class="from">${escapeHtml(m.from)}</span><span class="id">${escapeHtml(m.id)}</span>${m.taskId ? `<span class="task-pill">${escapeHtml(m.taskId)}</span>` : ''}</div>
    <div class="bubble-text">${escapeHtml(m.text)}</div>
    <div class="bubble-foot"><span class="when">${escapeHtml(ago(m.createdAt))}</span><span class="rstat" data-status="${escapeHtml(m.status)}">${escapeHtml(statusLabel(m.status))}</span></div>
  </div>
</div>`;
        })
        .join('')
    : '<div class="empty">Pick a conversation.</div>';

  const roster = getRoster(cwd).map((r) => r.name);
  const switchNames = ['architect', ...roster.filter((n) => n.toLowerCase() !== 'architect')];
  const switcher = switchNames
    .map(
      (n) =>
        `<a class="as-link${n.toLowerCase() === viewer.toLowerCase() ? ' active' : ''}" href="/messages?as=${encodeURIComponent(n)}${selected ? `&c=${encodeURIComponent(selected.key)}` : ''}">${escapeHtml(n)}</a>`,
    )
    .join('');

  const headerTitle = selected ? `${escapeHtml(selected.a)} &harr; ${escapeHtml(selected.b)}` : 'Messages';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <title>${escapeHtml(config.displayName)} Messages</title>
  <style>
    ${designTokensCss()}
    ${appHeaderCss()}
    body { padding: var(--header-space) 20px 32px; }
    main { max-width:1120px;margin:0 auto;display:grid;grid-template-columns:minmax(280px,.9fr) minmax(0,1.6fr);gap:12px;align-items:start; }
    .panel { background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px;min-width:0; }
    .panel-head { display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px; }
    h1 { font-size:16px;margin:0; }
    .id,.when { color:var(--muted);font:11px/1.4 var(--font-mono); }
    /* conversation list */
    .convo-list { display:grid;gap:6px; }
    .convo { display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:center;text-decoration:none;color:inherit;border:1px solid transparent;border-radius:8px;padding:8px; }
    .convo:hover { background:var(--raised); }
    .convo.active { background:var(--raised);border-color:var(--border); }
    .pair { display:inline-flex; }
    .pair .agent-avatar:nth-child(2) { margin-left:-8px;box-shadow:0 0 0 2px var(--surface); }
    .convo-main { min-width:0;display:grid;gap:2px; }
    .convo-names { font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
    .convo-snippet { color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
    .convo-meta { display:flex;flex-direction:column;align-items:flex-end;gap:4px; }
    .badge { background:var(--accent);color:#fff;border-radius:999px;font:10px/1 var(--font-mono);padding:3px 6px;min-width:16px;text-align:center; }
    /* switcher */
    .switch { display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px;color:var(--muted);font-size:11px; }
    .as-link { text-decoration:none;color:var(--muted);border:1px solid var(--border);border-radius:999px;padding:2px 9px;font:11px/1.4 var(--font-mono); }
    .as-link.active { color:var(--text);border-color:var(--accent);background:rgba(88,166,255,.10); }
    /* thread */
    .thread { display:grid;gap:8px;max-height:66vh;overflow-y:auto; }
    .bubble-row { display:flex; }
    .bubble-row.sent { justify-content:flex-end; }
    .bubble-row.recv { justify-content:flex-start; }
    .bubble-row.reply .bubble { margin-left:28px; }
    .bubble-row.sent.reply .bubble { margin-left:0;margin-right:28px; }
    .bubble { max-width:76%;background:var(--raised);border:1px solid var(--border);border-radius:12px;padding:8px 11px;min-width:0; }
    .bubble-row.sent .bubble { background:rgba(88,166,255,.12);border-color:rgba(88,166,255,.32); }
    .bubble-head { display:flex;align-items:center;gap:7px;margin-bottom:4px; }
    .from { font-size:12px;font-weight:600; }
    .task-pill { color:var(--status-review);border:1px solid rgba(210,153,34,.4);border-radius:999px;padding:0 6px;font:10px/1.5 var(--font-mono); }
    .bubble-text { overflow-wrap:anywhere;font-size:13px;line-height:1.5; }
    .bubble-foot { display:flex;gap:8px;align-items:center;margin-top:5px; }
    .rstat { font:10px/1.4 var(--font-mono);color:var(--muted); }
    .rstat[data-status="read"] { color:var(--accent); }
    .rstat[data-status="acked"] { color:var(--green); }
    .empty { color:var(--muted);font-size:12px;padding:8px; }
    @media (max-width:860px){ main{grid-template-columns:1fr} .thread{max-height:none} }
  </style>
</head>
<body>
  ${appHeader(config.projectName, 'messages', config.displayName)}
  <main>
    <section class="panel">
      <div class="panel-head"><h1>Conversations</h1><span class="when">${convoList.length}</span></div>
      <div class="convo-list">${convoRows}</div>
    </section>
    <section class="panel">
      <div class="switch"><span>View as</span>${switcher}</div>
      <div class="panel-head"><h1>${headerTitle}</h1></div>
      <div class="thread">${thread}</div>
    </section>
  </main>
  ${taskModalHtml()}
  ${appHeaderJs()}
  <script>
  (function(){
    if(!('EventSource' in window)) return;
    var t=null;
    try {
      var s=new EventSource('/events');
      s.onmessage=function(ev){
        try { var p=JSON.parse(ev.data); if(p&&p.type==='message'){ if(t)clearTimeout(t); t=setTimeout(function(){ location.reload(); }, 400); } } catch(_){}
      };
      window.addEventListener('pagehide', function(){ try{ s.close(); }catch(_){} });
    } catch(_){}
  })();
  </script>
</body>
</html>`;
}
