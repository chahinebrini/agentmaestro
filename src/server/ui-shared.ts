/**
 * Shared UI primitives for AgentMaestro HTML pages.
 *
 * Constraints:
 *  - Dependency-free: only string/template helpers, no npm UI libs.
 *  - No emojis: inline SVG/CSS only.
 *  - Self-contained: pages import this and inline the returned CSS/JS.
 */

import { TaskStatus as TaskStatusSchema } from '../core/schema.js';
import { versionLabel } from '../version.js';
type TaskStatus = 'open' | 'in_progress' | 'review' | 'done' | 'cancelled';

/** CSS variables block matching the AgentMaestro dark design spec. */
export function designTokensCss(): string {
  return `
:root {
  --bg: #0F172A;
  --surface: #161B22;
  --raised: #1E293B;
  --border: #30363D;
  --text: #F8FAFC;
  --muted: #94A3B8;
  --accent: #58A6FF;
  --green: #22C55E;

  --status-open: #8B949E;
  --status-in_progress: #58A6FF;
  --status-review: #D29922;
  --status-done: #22C55E;
  --status-cancelled: #6E7681;

  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
}

* { box-sizing: border-box; }
html { color-scheme: dark; }
html, body { margin: 0; height: 100%; scrollbar-gutter: stable; }
body {
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 var(--font-sans);
  padding: 16px 20px 32px;
}

@media (prefers-reduced-motion: reduce) {
  * { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
}
`;
}

const AGENT_PALETTE: Record<string, { color: string; initial: string }> = {
  claude: { color: '#D97757', initial: 'C' },
  codex: { color: '#10A37F', initial: 'Cx' },
  kimi: { color: '#7C3AED', initial: 'K' },
};

function hashString(str: string): number {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h << 5) - h + str.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

function deterministicColor(name: string): string {
  const colors = ['#DC2626', '#EA580C', '#D97706', '#65A30D', '#0891B2', '#2563EB', '#7C3AED', '#DB2777'];
  return colors[hashString(name) % colors.length];
}

export interface AgentAvatarOptions {
  /** Render an extra ring for the architect role. */
  architectRing?: boolean;
  size?: number;
}

/**
 * Render a round agent avatar chip with per-agent accent color and initials.
 * No external images, no emojis.
 */
export function agentAvatar(
  name: string | undefined,
  options: AgentAvatarOptions = {},
): string {
  const resolvedName = name?.toLowerCase() ?? '';
  const spec = AGENT_PALETTE[resolvedName] ?? {
    color: deterministicColor(resolvedName || 'unknown'),
    initial: (name ?? '?').slice(0, 1).toUpperCase(),
  };

  const { architectRing = false, size = 22 } = options;
  const fontSize = Math.round(size * 0.45);
  const ring = architectRing
    ? `box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px ${spec.color};`
    : '';

  return `<span class="agent-avatar" title="${escapeHtml(name ?? 'unknown')}" style="
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: ${size}px;
    height: ${size}px;
    border-radius: 50%;
    background: ${spec.color};
    color: #fff;
    font-family: var(--font-mono);
    font-size: ${fontSize}px;
    font-weight: 700;
    line-height: 1;
    flex: 0 0 auto;
    ${ring}
  ">${escapeHtml(spec.initial)}</span>`;
}

/**
 * Provider/company metadata. Brand logos are deliberately not bundled; providers get
 * a neutral monogram. Used to group + badge agents by the model behind them.
 */
const PROVIDERS: Record<string, { name: string; color: string }> = {
  anthropic: {
    name: 'Anthropic',
    color: '#D97757',
  },
  openai: {
    name: 'OpenAI',
    color: '#10A37F',
  },
  moonshot: {
    name: 'Moonshot',
    color: '#7C3AED',
  },
};

/** Brand metadata for a provider kind, or null if unknown. */
export function providerMeta(kind?: string): { name: string; color: string } | null {
  if (!kind) return null;
  const p = PROVIDERS[kind];
  return p ? { name: p.name, color: p.color } : null;
}

/** Inline monogram SVG for a provider kind, tinted with its color. */
export function providerLogo(kind: string | undefined, size = 20): string {
  const p = kind ? PROVIDERS[kind] : undefined;
  if (!p) return '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="flex:0 0 auto"><rect x="1" y="1" width="22" height="22" rx="6" fill="${p.color}"/><text x="12" y="16.8" text-anchor="middle" font-family="system-ui,sans-serif" font-size="13" font-weight="700" fill="#fff">${p.name[0]}</text></svg>`;
}

/** Inline status pill for a task status. */
export function statusPill(status: TaskStatus): string {
  const labels: Record<TaskStatus, string> = {
    open: 'Open',
    in_progress: 'In Progress',
    review: 'Review',
    done: 'Done',
    cancelled: 'Cancelled',
  };
  const colorVar = `--status-${status}`;
  return `<span class="status-pill" data-status="${status}" style="
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    font-family: var(--font-mono);
    color: var(${colorVar});
    border: 1px solid var(${colorVar});
    background: transparent;
  "><span style="width:6px;height:6px;border-radius:50%;background:var(${colorVar});"></span>${escapeHtml(labels[status])}</span>`;
}

/**
 * CSS snippet that injects RGB versions of status colors so statusPill can use
 * rgba() backgrounds/borders. Include this once in the page <style>.
 */
export function statusRgbCss(): string {
  return `
.status-pill[data-status="open"]       { --status-rgb: 139, 148, 158; }
.status-pill[data-status="in_progress"] { --status-rgb: 88, 166, 255; }
.status-pill[data-status="review"]     { --status-rgb: 210, 153, 34; }
.status-pill[data-status="done"]       { --status-rgb: 34, 197, 94; }
.status-pill[data-status="cancelled"]  { --status-rgb: 110, 118, 129; }
`;
}

/** Escape HTML entities in a string. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Client-side live timer snippet.
 *
 * Expects elements with `data-live-timer` and ISO timestamps in
 * `data-timer-at`. The optional `data-timer-mode` controls the label prefix:
 *   - open      -> "created"
 *   - in_progress -> "claimed"
 *   - review    -> "review"
 *   - done      -> "done"
 *
 * Updates every second.
 */
export function liveTimerJs(): string {
  return `
(function() {
  function formatAgo(iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'h';
    return Math.floor(h / 24) + 'd';
  }
  function update() {
    document.querySelectorAll('[data-live-timer]').forEach(function(el) {
      var at = el.getAttribute('data-timer-at');
      var mode = el.getAttribute('data-timer-mode') || 'open';
      var prefix = { open: 'created', in_progress: 'claimed', review: 'review', done: 'done', cancelled: 'cancelled' }[mode] || 'updated';
      el.textContent = prefix + ' ' + formatAgo(at) + ' ago';
    });
  }
  update();
  setInterval(update, 1000);
})();
`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified app header — the SAME chrome on every page: brand, nav, a working
// "New task" button (opens the shared modal) and a live connection status.
// The visual design mirrors the board header; these use the designTokensCss
// token names (--font-mono / --font-sans, danger hard-coded) so they render
// identically on the non-board pages.
// ─────────────────────────────────────────────────────────────────────────────

export type HeaderPage = 'board' | 'team' | 'activity' | 'messages' | 'decisions' | 'archive' | 'task' | 'health';

/** CSS for ONLY the shared header (board v2 reuses this inside boardV2Css). */
export function appHeaderOnlyCss(): string {
  return `
    /* ── Page-load overlay ───────────────────────────────────── */
    .ah-loading { position: fixed; inset: 0; z-index: 200; display: flex; align-items: center; justify-content: center; gap: 10px; background: var(--bg, #0F172A); color: var(--muted, #94A3B8); font: 600 13px/1 system-ui, sans-serif; transition: opacity 200ms ease; animation: ahLoadingFailsafe 0s linear 10s forwards; }
    .ah-loading-done { opacity: 0; pointer-events: none; }
    .ah-loading-spinner { width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--border, #30363D); border-top-color: var(--accent, #58A6FF); animation: ahLoadingSpin 800ms linear infinite; }
    @keyframes ahLoadingSpin { to { transform: rotate(360deg); } }
    @keyframes ahLoadingFailsafe { to { opacity: 0; visibility: hidden; pointer-events: none; } }
    @media (prefers-reduced-motion: reduce) { .ah-loading-spinner { animation: none; } }

    /* v2 header tokens (self-contained — host pages define different palettes) */
    :root {
      --b2-border: rgba(255,255,255,.09);
      --b2-surface: rgba(255,255,255,.045);
      --b2-text: #eef1f8;
      --b2-muted: #8fa0c6;
      --b2-green: #34d399;
      --b2-amber: #fbbf24;
    }
    @keyframes b2-ping { 0% { box-shadow: 0 0 0 0 rgba(52,211,179,.55); } 70% { box-shadow: 0 0 0 7px rgba(52,211,179,0); } 100% { box-shadow: 0 0 0 0 rgba(52,211,179,0); } }
    .app-header {
      position: fixed; top: 0; left: 0; right: 0; z-index: 40;
      display: flex; align-items: center; gap: 14px; min-height: 66px;
      margin: 0;
      /* Safe-area insets (PWA standalone, notch/status bar); env() = 0 on desktop. */
      padding: calc(10px + env(safe-area-inset-top, 0px)) max(22px, env(safe-area-inset-right, 0px)) 10px max(22px, env(safe-area-inset-left, 0px));
      border-bottom: 1px solid rgba(255,255,255,.06);
      background: rgba(9, 12, 24, .82); backdrop-filter: blur(12px);
    }
    .app-header .b2-build {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px; color: var(--b2-muted, #7d8aa5);
      padding: 3px 7px; border-radius: 5px;
      border: 1px solid var(--b2-border, rgba(255,255,255,.08));
      white-space: nowrap; cursor: help;
    }
    .app-header .b2-brand { display: flex; align-items: center; gap: 10px; font-size: 16px; }
    .app-header .b2-brand b { font-weight: 700; letter-spacing: .01em; }
    .b2-logo-img { display: block; }
    .app-header .b2-proj {
      display: flex; align-items: center; gap: 5px;
      color: var(--b2-muted); font-size: 13px; font-family: var(--font-mono, ui-monospace, monospace);
      padding: 4px 10px; border-radius: 8px; border: 1px solid transparent;
      max-width: 34vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .app-header .b2-proj:hover { background: rgba(255,255,255,.05); border-color: var(--b2-border); color: #c6d0e8; }
    .b2-chev { font-size: 9px; opacity: .7; }
    .app-header .b2-nav { display: flex; align-items: center; gap: 2px; margin-left: 8px;
      border: 1px solid var(--b2-border); background: var(--b2-surface); padding: 3px; border-radius: 9px; }
    .app-header .b2-nav a {
      min-height: 32px; display: inline-flex; align-items: center;
      padding: 0 13px; border-radius: 7px; font-size: 13px; font-weight: 500;
      color: var(--b2-muted); text-decoration: none; transition: color 160ms ease, background 160ms ease;
    }
    .app-header .b2-nav a:hover { color: var(--b2-text); background: rgba(255,255,255,.05); }
    .app-header .b2-nav a.active { color: var(--b2-text); background: rgba(255,255,255,.08); font-weight: 600; }
    .b2-hdr-right { margin-left: auto; display: flex; align-items: center; gap: 14px; }
    .b2-btn {
      display: inline-flex; align-items: center; gap: 7px;
      min-height: 36px; padding: 0 16px; border: 0; border-radius: 9px;
      background: linear-gradient(135deg, #6366f1, #8b5cf6);
      color: #fff; font: 600 13px/1 var(--font-sans, system-ui, sans-serif); cursor: pointer;
      box-shadow: 0 4px 18px rgba(99,102,241,.28);
      transition: transform 120ms ease, box-shadow 160ms ease, filter 160ms ease;
    }
    .b2-btn:hover { filter: brightness(1.1); box-shadow: 0 6px 22px rgba(99,102,241,.38); }
    .b2-btn:active { transform: translateY(1px); }
    .sse-status { display: inline-flex; align-items: center; gap: 7px; min-width: 116px; min-height: 34px; color: var(--b2-muted); font: 12px/1 var(--font-mono, ui-monospace, monospace); white-space: nowrap; }
    .b2-live-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--b2-green); animation: b2-ping 2s infinite; }
    .sse-status.stale .b2-live-dot { background: var(--b2-amber); animation: none; }
    .sse-status.down .b2-live-dot { background: #F85149; animation: none; }
    @media (max-width: 680px) {
      .app-header { flex-wrap: wrap; gap: 10px 12px; padding: calc(10px + env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 10px max(14px, env(safe-area-inset-left, 0px)); }
      .app-header .b2-proj { display: none; }
      .b2-hdr-right { margin-left: auto; gap: 10px; }
      .b2-btn { min-height: 44px; padding-right: 12px; padding-left: 12px; }
      .sse-status { min-width: 20px; min-height: 44px; width: 20px; }
      .sse-status #sseLabel { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .app-header .b2-nav {
        order: 3; flex: 0 0 100%; width: 100%; min-width: 0; max-width: 100%;
        margin-left: 0; overflow-x: auto; overflow-y: hidden;
        overscroll-behavior-x: contain; -webkit-overflow-scrolling: touch;
        scrollbar-width: thin;
        -webkit-mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent 100%);
        mask-image: linear-gradient(to right, #000 0, #000 calc(100% - 28px), transparent 100%);
      }
      .app-header .b2-nav a { flex: 0 0 auto; min-height: 44px; justify-content: center; }
    }
    @media (max-width: 430px) {
      /* iPhone width: the build label would push New-task/live status out of row 1. */
      .app-header .b2-build { display: none; }
      .app-header .b2-nav { flex-wrap: nowrap; }
    }`;
}

/** CSS for the shared header + new-task modal + toasts. Include once per page. */
export function appHeaderCss(): string {
  return appHeaderOnlyCss() + `
    /* Room for the fixed header; it has two rows on small screens. */
    :root { --header-space: 96px; }
    @media (max-width: 680px) { :root { --header-space: 142px; } }
    /* ── New-task modal ─────────────────────────────────────────────────── */
    .modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: flex-start; justify-content: center; padding: 12vh 16px 16px; background: rgba(2,6,18,.62); backdrop-filter: blur(3px); animation: modalFade 140ms ease; }
    .modal-backdrop[hidden] { display: none; }
    @keyframes modalFade { from { opacity: 0; } to { opacity: 1; } }
    .modal { width: min(520px, 100%); background: var(--surface); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 24px 64px rgba(0,0,0,.5); animation: modalRise 180ms cubic-bezier(.2,.7,.2,1); }
    @keyframes modalRise { from { transform: translateY(12px); opacity: .4; } to { transform: none; opacity: 1; } }
    .modal-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 18px 8px; }
    .modal-head h2 { margin: 0; font-size: 16px; font-weight: 700; }
    .modal-x { width: 30px; height: 30px; border-radius: 8px; border: 1px solid var(--border); background: var(--raised); color: var(--muted); font-size: 20px; line-height: 1; cursor: pointer; transition: color 140ms, border-color 140ms; }
    .modal-x:hover { color: var(--text); border-color: var(--muted); }
    #tmForm { padding: 6px 18px 18px; display: flex; flex-direction: column; gap: 12px; }
    .modal-field { display: flex; flex-direction: column; gap: 5px; }
    .modal-field-inline { flex-direction: row; align-items: center; gap: 12px; }
    .modal-field-inline .modal-label { margin: 0; }
    .modal-label { color: var(--muted); font: 600 11px/1 var(--font-mono); text-transform: uppercase; letter-spacing: .05em; }
    .modal-field input, .modal-field textarea, .modal-field select { background: var(--raised); border: 1px solid var(--border); border-radius: 8px; color: var(--text); font: 14px/1.4 var(--font-sans); padding: 9px 11px; }
    .modal-field textarea { resize: vertical; min-height: 84px; }
    .modal-field input:focus, .modal-field textarea:focus, .modal-field select:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
    .modal-note { margin: 0; color: var(--muted); font-size: 11.5px; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
    .modal-cancel, .modal-create { min-height: 38px; padding: 0 16px; border-radius: 8px; font: 600 13px/1 var(--font-sans); cursor: pointer; transition: background 160ms ease, transform 120ms ease, border-color 160ms ease; }
    .modal-cancel { border: 1px solid var(--border); background: var(--raised); color: var(--muted); }
    .modal-cancel:hover { color: var(--text); border-color: var(--muted); }
    .modal-create { border: 1px solid var(--green); background: rgba(34,197,94,.16); color: #d1fadf; }
    .modal-create:hover { background: rgba(34,197,94,.26); }
    .modal-create:active, .modal-cancel:active { transform: translateY(1px); }

    /* ── Toasts ─────────────────────────────────────────────────────────── */
    .toasts { position: fixed; right: 18px; bottom: 18px; z-index: 70; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
    .toast { display: flex; align-items: center; gap: 8px; background: var(--raised); border: 1px solid var(--border); border-left: 3px solid var(--green); border-radius: 10px; padding: 9px 13px; color: var(--text); font: 13px/1.3 var(--font-sans); box-shadow: 0 8px 28px rgba(0,0,0,.42); animation: toastIn 220ms cubic-bezier(.2,.7,.2,1); max-width: 340px; }
    .toast.out { animation: toastOut 240ms ease forwards; }
    .toast .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 3px rgba(34,197,94,.18); flex: 0 0 auto; }
    .toast.err { border-left-color: #F85149; }
    .toast.err .dot { background: #F85149; box-shadow: 0 0 0 3px rgba(248,81,73,.18); }
    @keyframes toastIn { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: none; } }
    @keyframes toastOut { to { opacity: 0; transform: translateY(6px); } }`;
}

/**
 * Page-load overlay: over the slow remote tunnel a page can take
 * seconds to arrive, so a calm spinner covers it until window "load" (or 10 s at
 * the latest). Without JS it never blocks: <noscript> hides it, and a pure-CSS
 * animation fades it out after 10 s even if the inline script never runs.
 */
export function pageLoadingOverlay(): string {
  return `<div class="ah-loading" id="ahLoading" role="status" aria-live="polite"><span class="ah-loading-spinner" aria-hidden="true"></span><span class="ah-loading-text">Loading …</span></div><noscript><style>.ah-loading{display:none!important}</style></noscript><script>(function(){var o=document.getElementById('ahLoading');if(!o)return;var done=false;function hide(){if(done)return;done=true;o.classList.add('ah-loading-done');setTimeout(function(){if(o.parentNode)o.parentNode.removeChild(o)},250)}if(document.readyState==='complete')hide();else window.addEventListener('load',hide);setTimeout(hide,10000)})();</script>`;
}

/** The shared header markup (v2): logo, project cell, nav, New-task, live status. */
export function appHeader(projectName: string, current: HeaderPage, displayName = 'AgentMaestro'): string {
  const link = (label: string, path: string, key: HeaderPage) =>
    `<a class="${current === key ? 'active' : ''}" href="${path}"${current === key ? ' aria-current="page"' : ''}>${label}</a>`;
  return `${pageLoadingOverlay()}
  <header class="app-header">
    <span class="b2-brand"><img src="/logo.svg" alt="" width="24" height="24" class="b2-logo-img"><b>${escapeHtml(displayName)}</b></span>
    <span class="b2-proj">/ <span id="projectName">${escapeHtml(projectName)}</span>&nbsp;<span class="b2-chev">▾</span></span>
    <nav class="b2-nav" aria-label="Primary">
      ${link('Board', '/board', 'board')}
      ${link('Team', '/team', 'team')}
      ${link('Health', '/agent-health', 'health')}
      ${link('Activity', '/activity', 'activity')}
      ${link('Messages', '/messages', 'messages')}
      ${link('Decisions', '/decisions', 'decisions')}
    </nav>
    <span class="b2-hdr-right">
      <span class="b2-build" title="Version and commit this hub runs from, for comparing machines. The version number alone is not enough: a fix can ship without a bump.">${escapeHtml(versionLabel())}</span>
      <button class="b2-btn" id="newTaskBtn" type="button" aria-haspopup="dialog" aria-expanded="false">+ New task</button>
      <span class="sse-status stale" id="sseStatus">
        <span class="b2-live-dot" aria-hidden="true"></span>
        <span id="sseLabel">connecting</span>
      </span>
    </span>
  </header>`;
}

/** The New-task modal + a toasts container. Place near the end of <body>. */
export function taskModalHtml(): string {
  return `
  <div class="modal-backdrop" id="taskModal" hidden>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="tmHeading">
      <div class="modal-head">
        <h2 id="tmHeading">New task</h2>
        <button class="modal-x" id="tmClose" type="button" aria-label="Close">&times;</button>
      </div>
      <form id="tmForm" autocomplete="off">
        <label class="modal-field">
          <span class="modal-label">Title</span>
          <input id="tmTitleInput" type="text" placeholder="What needs doing?" required maxlength="140" />
        </label>
        <label class="modal-field">
          <span class="modal-label">Description</span>
          <textarea id="tmDesc" rows="4" placeholder="Context, acceptance criteria, links… (optional)"></textarea>
        </label>
        <label class="modal-field modal-field-inline">
          <span class="modal-label">Priority</span>
          <select id="tmPriority">
            <option value="low">low</option>
            <option value="medium" selected>medium</option>
            <option value="high">high</option>
            <option value="critical">critical</option>
          </select>
        </label>
        <p class="modal-note">Created unassigned — the architect picks it up and delegates it.</p>
        <div class="modal-actions">
          <button type="button" class="modal-cancel" id="tmCancel">Cancel</button>
          <button type="submit" class="modal-create">Create task</button>
        </div>
      </form>
    </div>
  </div>

  <div class="toasts" id="toasts" aria-live="polite"></div>`;
}

/**
 * Live connection dot via SSE — for pages that do NOT manage their own
 * EventSource. (team.ts has its own SSE and repoints its status itself, so it
 * uses newTaskModalJs() alone.)
 */
export function connectionStatusJs(): string {
  return `
<script>
(function(){
  var box=document.getElementById('sseStatus'), label=document.getElementById('sseLabel');
  if(!box) return;
  var KEY='agentmaestro-connection-state';
  function setConn(state,text){
    box.classList.remove('stale','down'); if(state==='stale')box.classList.add('stale'); if(state==='down')box.classList.add('down'); if(label)label.textContent=text;
    try{ sessionStorage.setItem(KEY, JSON.stringify({state:state,label:text,at:Date.now()})); }catch(_){}
  }
  try{
    var cached=JSON.parse(sessionStorage.getItem(KEY)||'null');
    if(cached&&cached.at&&Date.now()-cached.at<30000) setConn(cached.state||'ok', cached.label||'connected');
  }catch(_){}
  if(!('EventSource' in window)){ setConn('stale','polling'); return; }
  try {
    var s=null, timer=setTimeout(function(){
      s=new EventSource('/events');
      s.onopen=function(){ setConn('ok','connected'); };
      s.onerror=function(){ setConn('down','reconnecting'); };
    }, 500);
    function closeEvents(){ if(s){ s.close(); s=null; } }
    window.addEventListener('pagehide', function(){ clearTimeout(timer); closeEvents(); });
    window.addEventListener('beforeunload', function(){ clearTimeout(timer); closeEvents(); });
  }
  catch(_){ setConn('down','offline'); }
})();
</script>`;
}

/**
 * New-task modal wiring + a toast helper. After a successful create it
 * navigates to /board so the owner sees the new card land. (The board wires its
 * own richer version — do not include this there.)
 */
export function newTaskModalJs(): string {
  return `
<script>
(function(){
  function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
  window.ahToast = function(msg, o){ o=o||{}; var wrap=document.getElementById('toasts'); if(!wrap) return; var el=document.createElement('div'); el.className='toast'+(o.error?' err':''); el.innerHTML='<span class="dot"></span><span>'+esc(msg)+'</span>'; wrap.appendChild(el); setTimeout(function(){ el.classList.add('out'); setTimeout(function(){ if(el.parentNode) el.parentNode.removeChild(el); }, 240); }, o.ms||3200); };
  var btn=document.getElementById('newTaskBtn'), modal=document.getElementById('taskModal'), form=document.getElementById('tmForm');
  if(!btn||!modal||!form) return;
  var titleInput=document.getElementById('tmTitleInput');
  function open(){ modal.hidden=false; btn.setAttribute('aria-expanded','true'); if(titleInput) setTimeout(function(){ titleInput.focus(); }, 20); }
  function close(){ modal.hidden=true; btn.setAttribute('aria-expanded','false'); form.reset(); }
  btn.addEventListener('click', open);
  var x=document.getElementById('tmClose'); if(x) x.addEventListener('click', close);
  var c=document.getElementById('tmCancel'); if(c) c.addEventListener('click', close);
  modal.addEventListener('click', function(e){ if(e.target===modal) close(); });
  document.addEventListener('keydown', function(e){ if(e.key==='Escape' && !modal.hidden) close(); });
  form.addEventListener('submit', async function(e){
    e.preventDefault();
    var title=(titleInput.value||'').trim(); if(!title) return;
    var description=(document.getElementById('tmDesc').value||'').trim();
    var priority=document.getElementById('tmPriority').value||undefined;
    try {
      var res=await fetch('/tasks',{ method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ title:title, description:description, priority:priority }) });
      if(!res.ok) throw new Error('create failed ('+res.status+')');
      var task=await res.json();
      window.ahToast(task.id+' created \\u00b7 opening board…');
      close();
      setTimeout(function(){ window.location.href='/board'; }, 400);
    } catch(err){ window.ahToast(err.message||'create failed',{error:true}); }
  });
})();
</script>`;
}

/** Convenience bundle for static pages with no own SSE: dot + new-task modal. */
export function appHeaderJs(): string {
  return connectionStatusJs() + newTaskModalJs();
}
