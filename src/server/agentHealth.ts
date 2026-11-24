/**
 * Agent health-check page, served at `GET /agent-health`.
 *
 * One glance answers "which agents are reachable?" — and proves it: per agent
 * a test message can be sent whose delivery status (sent → delivered → read)
 * flips LIVE when the agent's work loop auto-wakes (the button
 * is the live proof that auto-wake works, no manual poke).
 *
 * Data sources (all reused, nothing reimplemented):
 *   - GET /health   → the traffic light (active/busy/idle/stale),
 *                     lastSeen, busy-on/waiting task.
 *   - GET /messages → side-effect-free full list (listMessages) for the
 *                     cross-messaging view + delivery tracking. NEVER the
 *                     ?agent= inbox variant — listInbox flips unread→delivered
 *                     as a read receipt and would fake delivery.
 *   - GET /events   → SSE. The browser's EventSource sends Last-Event-ID on
 *                     reconnect natively, so the durable event log
 *                     replays what it missed. When SSE drops, the page keeps
 *                     polling every 3s and SAYS so (transport badge).
 */

import { loadConfig } from '../core/config.js';
import { computeHealth, type AgentHealth } from '../core/services/presenceService.js';
import { listMessages, type InboxMessage } from '../core/services/messageService.js';
import { designTokensCss, escapeHtml, appHeader, appHeaderCss, taskModalHtml, newTaskModalJs } from './ui-shared.js';

/** JSON for safe embedding in a <script> tag (no </script breakout). */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

interface HealthPageData {
  health: ReturnType<typeof computeHealth>;
  messages: InboxMessage[];
  architect: string;
}

function pageData(cwd: string, startedAtMs: number): HealthPageData {
  const config = loadConfig(cwd);
  return {
    health: computeHealth(cwd, startedAtMs),
    messages: listMessages(cwd).slice(-200),
    architect: config.roles.architect?.preferredAgent ?? 'architect',
  };
}

/** Initial SSR rows — the JS re-renders live afterwards (same card shape). */
function renderAgentCardsSSR(agents: AgentHealth[]): string {
  return agents
    .map(
      (a) => `<article class="agent-card" data-agent="${escapeHtml(a.name)}">
  <header class="ac-head">
    <span class="ac-name">${escapeHtml(a.name)}</span>
    <span class="ac-role">${escapeHtml(a.role)}</span>
    <span class="light light-${a.state}" data-light>${a.state}</span>
  </header>
  <div class="ac-meta" data-meta>${a.inLoop
    ? `in loop since ${escapeHtml(a.loopSince ?? 'now')}`
    : a.loopExitReason
      ? `out of loop · ${escapeHtml(a.loopExitReason)}`
      : 'loop state unknown'}</div>
  <div class="ac-test">
    <input class="ac-input" type="text" value="health-check ping" maxlength="200" aria-label="Test message" />
    <button class="ac-send" type="button">Send test</button>
  </div>
  <div class="ac-track" data-track></div>
  <ul class="ac-msgs" data-msgs></ul>
</article>`,
    )
    .join('');
}

export function renderAgentHealthHtml(cwd: string, startedAtMs: number): string {
  const config = loadConfig(cwd);
  const data = pageData(cwd, startedAtMs);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <title>${escapeHtml(config.displayName)} Agent Health</title>
  <style>
    ${designTokensCss()}
    ${appHeaderCss()}
    body { padding: var(--header-space) 20px 32px; }
    main { max-width: 1120px; margin: 0 auto; display: grid; gap: 12px; }

    .summary { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .summary h1 { font-size: 18px; margin: 0; }
    .chip { font: 11px/1 var(--font-mono); border: 1px solid var(--border); border-radius: 999px; padding: 5px 10px; color: var(--muted); white-space: nowrap; }
    .chip b { color: var(--text); font-weight: 700; }
    .spacer { flex: 1; }

    /* Transport badge: SSE live vs polling fallback — visibility only. */
    .transport { display: inline-flex; align-items: center; gap: 7px; font: 700 11px/1 var(--font-mono); border-radius: 999px; padding: 6px 12px; border: 1px solid var(--border); }
    .transport .tdot { width: 8px; height: 8px; border-radius: 50%; }
    .transport.sse { color: #adf2c7; border-color: rgba(34,197,94,.4); }
    .transport.sse .tdot { background: var(--green); box-shadow: 0 0 0 3px rgba(34,197,94,.16); animation: tp 1.5s ease-in-out infinite; }
    .transport.poll { color: #f5d08a; border-color: rgba(210,153,34,.45); }
    .transport.poll .tdot { background: var(--status-review); box-shadow: 0 0 0 3px rgba(210,153,34,.16); }
    @keyframes tp { 0%,100% { opacity: 1; } 50% { opacity: .4; } }

    .agents { display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 12px; align-items: start; }
    .agent-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; display: grid; gap: 9px; min-width: 0; }
    .ac-head { display: flex; align-items: baseline; gap: 8px; }
    .ac-name { font-weight: 700; font-size: 14px; }
    .ac-role { font: 10.5px/1 var(--font-mono); color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
    .ac-head .light { margin-left: auto; }

    /* The traffic light + 'orphan' state, same colors. */
    .light { font: 700 10px/1 var(--font-mono); text-transform: uppercase; letter-spacing: .05em; border-radius: 999px; padding: 4px 9px; border: 1px solid transparent; }
    .light-active { color: #adf2c7; border-color: rgba(34,197,94,.4); background: rgba(34,197,94,.08); }
    .light-busy { color: #a8d0ff; border-color: rgba(88,166,255,.4); background: rgba(88,166,255,.08); }
    .light-orphan { color: #f5d08a; border-color: rgba(245,158,11,.5); background: rgba(245,158,11,.1); }
    .light-on-demand { color: #d7c3ff; border-color: rgba(168,130,255,.45); background: rgba(168,130,255,.09); }
    .light-idle { color: var(--muted); border-color: var(--border); }
    .light-stale { color: #ffb4b4; border-color: rgba(239,68,68,.45); background: rgba(239,68,68,.08); }

    .ac-meta { font: 11px/1.5 var(--font-mono); color: var(--muted); min-height: 16px; }
    /* waiting work + check-in age (deafness) */
    .ac-pending { color: var(--accent); font-weight: 600; }
    .ac-deaf { color: var(--muted); }
    .ac-deaf-warn { color: var(--status-review); font-weight: 600; }
    .ac-meta a { color: var(--green); text-decoration: none; }
    .ac-meta a:hover { text-decoration: underline; }

    .ac-test { display: flex; gap: 7px; }
    .ac-input { flex: 1; min-width: 0; background: var(--bg); border: 1px solid var(--border); border-radius: 7px; color: var(--text); font: 12px/1 var(--font-mono); padding: 7px 9px; }
    .ac-input:focus { outline: none; border-color: var(--accent); }
    .ac-send { border: 1px solid var(--border); background: var(--raised); color: var(--text); font: 600 11.5px/1 var(--font-sans); border-radius: 7px; padding: 0 12px; cursor: pointer; white-space: nowrap; }
    .ac-send:hover { border-color: var(--accent); }
    .ac-send[disabled] { opacity: .55; cursor: default; }

    .ac-track { font: 11px/1.4 var(--font-mono); min-height: 15px; }
    .ac-track .t-sent { color: var(--muted); }
    .ac-track .t-delivered { color: #a8d0ff; }
    .ac-track .t-read { color: #adf2c7; }
    .ac-track .t-timeout { color: #ffb4b4; }

    .ac-msgs { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; border-top: 1px solid var(--border); padding-top: 8px; }
    .ac-msgs:empty { display: none; }
    .ac-msgs li { display: grid; grid-template-columns: auto minmax(0,1fr) auto; gap: 7px; align-items: baseline; font: 11px/1.45 var(--font-mono); color: var(--muted); }
    .ac-msgs .dir { flex: 0 0 auto; }
    .ac-msgs .dir.out { color: #a8d0ff; }
    .ac-msgs .dir.in { color: var(--status-review); }
    .ac-msgs .txt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
    .ac-msgs .mst { font-size: 9.5px; text-transform: uppercase; letter-spacing: .04em; }
    .ac-msgs .mst.unread { color: var(--muted); }
    .ac-msgs .mst.delivered { color: #a8d0ff; }
    .ac-msgs .mst.read, .ac-msgs .mst.acked { color: #adf2c7; }
    .ac-msgs-head { font: 700 9.5px/1 var(--font-mono); text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  </style>
</head>
<body>
  ${appHeader(config.projectName, 'health', config.displayName)}
  <main>
    <section class="summary">
      <h1>Agent Health</h1>
      <span class="chip">hub <b>v${escapeHtml(data.health.version)}</b></span>
      <span class="chip">uptime <b data-uptime>${data.health.uptimeSec}s</b></span>
      <span class="chip" data-counts></span>
      <span class="spacer"></span>
      <span class="transport poll" id="transport" title="Page transport: SSE (durable replay via Last-Event-ID) or 3s polling fallback">
        <span class="tdot"></span><span id="transportLabel">polling fallback</span>
      </span>
      <span class="chip" id="seqChip" title="Last durable event seq seen">seq <b>—</b></span>
    </section>
    <section class="agents" id="agents">
      ${renderAgentCardsSSR(data.health.agents)}
    </section>
  </main>
  <script>
    window.__HEALTH_DATA__ = ${embedJson(data)};
  </script>
  <script>
    (function() {
      var data = window.__HEALTH_DATA__ || { health: { agents: [], counts: {}, uptimeSec: 0 }, messages: [], architect: 'claude' };
      var ARCHITECT = data.architect;
      var MSG_COUNT = 5;            // last N cross-messages per agent
      var TRACK_TIMEOUT_MS = 90000; // test-message delivery timeout
      var track = {};               // agent -> { id, sentAt, timedOut }
      var lastSeq = null, eventCount = 0;

      function esc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
      function agoSec(iso) { var t = Date.parse(iso); if (isNaN(t)) return null; return Math.max(0, Math.floor((Date.now() - t) / 1000)); }
      function compact(s) { if (s == null) return '—'; if (s < 60) return s + 's'; var m = Math.floor(s / 60); if (m < 60) return m + 'm'; var h = Math.floor(m / 60); if (h < 48) return h + 'h'; return Math.floor(h / 24) + 'd'; }
      function snippet(text, max) { var c = String(text || '').replace(/\\s+/g, ' ').trim(); return c.length <= max ? c : c.slice(0, max - 1) + '…'; }

      function setTransport(mode) {
        var el = document.getElementById('transport');
        var label = document.getElementById('transportLabel');
        if (!el || !label) return;
        el.classList.toggle('sse', mode === 'sse');
        el.classList.toggle('poll', mode !== 'sse');
        label.textContent = mode === 'sse' ? 'SSE live' : 'polling fallback';
      }
      function setSeq() {
        var chip = document.getElementById('seqChip');
        if (chip) chip.innerHTML = 'seq <b>' + (lastSeq == null ? '—' : esc(String(lastSeq))) + '</b> · ' + eventCount + ' events';
      }

      function agentMessages(agent) {
        return data.messages
          .filter(function(m) { return m.from === agent || m.to === agent; })
          .slice(-MSG_COUNT)
          .reverse();
      }

      function trackStatus(agent) {
        var t = track[agent];
        if (!t) return '';
        var msg = null;
        for (var i = data.messages.length - 1; i >= 0; i--) {
          if (data.messages[i].id === t.id) { msg = data.messages[i]; break; }
        }
        var st = msg ? (msg.status || 'unread') : 'unread';
        if (st === 'unread' && Date.now() - t.sentAt > TRACK_TIMEOUT_MS) {
          t.timedOut = true;
          return '<span class="t-timeout">✕ timeout — no delivery within ' + Math.round(TRACK_TIMEOUT_MS / 1000) + 's (agent not reachable)</span>';
        }
        var elapsed = compact(Math.floor((Date.now() - t.sentAt) / 1000));
        if (st === 'unread') return '<span class="t-sent">● sent ' + esc(t.id) + ' — waiting for delivery… (' + elapsed + ')</span>';
        if (st === 'delivered') return '<span class="t-delivered">● delivered ' + esc(t.id) + ' after ' + elapsed + ' — agent auto-woke, waiting for ack…</span>';
        return '<span class="t-read">● ' + esc(st) + ' ' + esc(t.id) + ' after ' + elapsed + ' — round trip complete</span>';
      }

      function render() {
        var h = data.health;
        var counts = h.counts || {};
        var countsEl = document.querySelector('[data-counts]');
        if (countsEl) countsEl.innerHTML = 'tasks <b>' + (counts.tasks || 0) + '</b> · open <b>' + (counts.open || 0) + '</b> · in&nbsp;progress <b>' + (counts.inProgress || 0) + '</b> · review <b>' + (counts.review || 0) + '</b> · unread <b>' + (counts.unreadMessages || 0) + '</b>';
        var upEl = document.querySelector('[data-uptime]');
        if (upEl) upEl.textContent = compact(h.uptimeSec);

        var wrap = document.getElementById('agents');
        if (!wrap) return;
        // Ensure a card exists per agent (roster can grow while the page is open).
        (h.agents || []).forEach(function(a) {
          if (!wrap.querySelector('.agent-card[data-agent="' + esc(a.name) + '"]')) {
            var el = document.createElement('article');
            el.className = 'agent-card';
            el.setAttribute('data-agent', a.name);
            el.innerHTML = '<header class="ac-head"><span class="ac-name"></span><span class="ac-role"></span><span class="light" data-light></span></header>' +
              '<div class="ac-meta" data-meta></div>' +
              '<div class="ac-test"><input class="ac-input" type="text" value="health-check ping" maxlength="200" aria-label="Test message" />' +
              '<button class="ac-send" type="button">Send test</button></div>' +
              '<div class="ac-track" data-track></div><ul class="ac-msgs" data-msgs></ul>';
            el.querySelector('.ac-name').textContent = a.name;
            el.querySelector('.ac-role').textContent = a.role;
            wrap.appendChild(el);
          }
        });
        (h.agents || []).forEach(function(a) {
          var card = wrap.querySelector('.agent-card[data-agent="' + esc(a.name) + '"]');
          if (!card) return;
          var light = card.querySelector('[data-light]');
          light.className = 'light light-' + a.state;
          light.textContent = a.state;
          var seen = a.lastSeenAgoSec != null ? 'last seen ' + compact(a.lastSeenAgoSec) + ' ago' : 'never seen';
          var dispatch = '[' + esc(a.dispatch || 'loop') + ']';
          var task = a.taskId ? ' · <a href="/tasks/' + esc(a.taskId) + '">' + esc(a.taskId) + '</a>' : '';
          var loop = a.inLoop
            ? ' · in loop for ' + compact(a.loopSinceAgoSec || 0)
            : a.loopExitReason
              ? ' · out of loop ' + compact(a.loopExitAgoSec || 0) + ' ago (' + esc(a.loopExitReason) + ')'
              : ' · loop unknown';
          // Make deafness visible: a working agent receives nothing, so what
          // matters is how long it has not checked in and how much is waiting.
          var pending = a.pendingCount > 0
            ? ' · <b class="ac-pending">' + a.pendingCount + ' task(s) waiting</b>'
            : '';
          if (a.unreadCount > 0) pending += ' · ' + a.unreadCount + ' unread';
          var deaf = a.deafForSec != null
            ? ' · <span class="' + (a.deafForSec > 300 ? 'ac-deaf-warn' : 'ac-deaf') + '">no check-in for ' + compact(a.deafForSec) + '</span>'
            : '';
          card.querySelector('[data-meta]').innerHTML = dispatch + ' · ' + esc(seen) + task + loop + pending + deaf;
          var tr = card.querySelector('[data-track]');
          var newTrack = trackStatus(a.name);
          if (tr.innerHTML !== newTrack) tr.innerHTML = newTrack;
          var msgs = agentMessages(a.name);
          var ul = card.querySelector('[data-msgs]');
          var html = msgs.length ? '<li class="ac-msgs-head"><span>cross-messaging (last ' + msgs.length + ')</span><span></span><span></span></li>' : '';
          html += msgs.map(function(m) {
            var out = m.from === a.name;
            var other = out ? m.to : m.from;
            var when = agoSec(m.createdAt || m.updatedAt);
            return '<li><span class="dir ' + (out ? 'out' : 'in') + '">' + (out ? '→' : '←') + ' ' + esc(other) + '</span>' +
              '<span class="txt" title="' + esc(m.text) + '">' + esc(snippet(m.text, 90)) + '</span>' +
              '<span class="mst ' + esc(m.status || 'unread') + '">' + esc(m.status || 'unread') + ' · ' + compact(when) + '</span></li>';
          }).join('');
          if (ul.innerHTML !== html) ul.innerHTML = html;
        });
      }

      async function refresh() {
        try {
          var hr = await fetch('/health', { headers: { accept: 'application/json' } });
          if (hr.ok) data.health = await hr.json();
          // Full list — side-effect-free. The ?agent= inbox variant flips
          // unread→delivered as a read receipt and would fake delivery here.
          var mr = await fetch('/messages', { headers: { accept: 'application/json' } });
          if (mr.ok) data.messages = (await mr.json()).slice(-200);
          render();
        } catch (e) {
          setTransport('poll');
        }
      }

      // Test-message send → live delivery tracking (the auto-wake live proof).
      document.addEventListener('click', async function(e) {
        var btn = e.target.closest && e.target.closest('.ac-send');
        if (!btn || btn.disabled) return;
        var card = btn.closest('.agent-card');
        var agent = card.getAttribute('data-agent');
        var input = card.querySelector('.ac-input');
        var text = (input.value || 'health-check ping').trim() || 'health-check ping';
        btn.disabled = true;
        try {
          var res = await fetch('/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ from: 'health-check', to: agent, text: text + ' · ' + new Date().toISOString() }),
          });
          if (!res.ok) throw new Error('POST /messages failed: ' + res.status);
          var msg = await res.json();
          track[agent] = { id: msg.id, sentAt: Date.now(), timedOut: false };
          await refresh();
        } catch (err) {
          var tr = card.querySelector('[data-track]');
          if (tr) tr.innerHTML = '<span class="t-timeout">✕ send failed: ' + esc(err.message || String(err)) + '</span>';
        } finally {
          btn.disabled = false;
        }
      });

      // Transport: SSE primary (browser EventSource resends Last-Event-ID on
      // reconnect → durable event replay), 3s polling as the fallback.
      if ('EventSource' in window) {
        var es = new EventSource('/events');
        es.onopen = function() { setTransport('sse'); };
        es.onmessage = function(ev) {
          eventCount++;
          if (ev.lastEventId) lastSeq = ev.lastEventId;
          setSeq();
          refresh();
        };
        es.onerror = function() { setTransport('poll'); };
        window.addEventListener('pagehide', function() { es.close(); });
      } else {
        setTransport('poll');
      }
      setTransport('poll');
      setSeq();
      render();
      setInterval(refresh, 3000);
    })();
  </script>
  ${taskModalHtml()}
  ${newTaskModalJs()}
</body>
</html>`;
}
