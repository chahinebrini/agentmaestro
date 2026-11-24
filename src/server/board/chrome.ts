import { appHeader, escapeHtml } from '../ui-shared.js';

/**
 * Fixed app header for board v2 — the shared v2 header (ui-shared.appHeader)
 * with the board marked active. The project cell is visual only (dropdown = v3);
 * SSE ids (`sseStatus`, `sseLabel`) match the ported connection-status JS.
 * Styling comes from ui-shared's appHeaderOnlyCss(), which boardV2Css() includes.
 */
export function headerHtml(projectName: string, displayName?: string): string {
  return appHeader(projectName, 'board', displayName);
}

/** Fullscreen splash overlay, shown until first data render (hard cap 1.5s). */
export function splashHtml(displayName = 'AgentMaestro'): string {
  return `
<div id="b2-splash" class="b2-splash" aria-hidden="true">
  <div class="b2-splash-inner">
    <img src="/logo.svg" alt="" width="72" height="72" class="b2-splash-logo">
    <div class="b2-splash-word">${escapeHtml(displayName)}</div>
  </div>
</div>`;
}

/**
 * Inline script: hides the splash after the first successful refresh() or after
 * a hard 1500ms cap, whichever comes first. Exposes window.__b2SplashDone() so
 * the data layer can signal completion.
 */
export function splashJs(): string {
  return `
(function () {
  var done = false;
  window.__b2SplashDone = function () {
    if (done) return;
    done = true;
    var s = document.getElementById('b2-splash');
    if (!s) return;
    s.classList.add('b2-splash-hide');
    setTimeout(function () { if (s.parentNode) s.parentNode.removeChild(s); }, 450);
  };
  setTimeout(window.__b2SplashDone, 1500); // hard cap — splash must never block
})();`;
}
