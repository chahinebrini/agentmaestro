import type { Launch } from '../../core/schema.js';
import { escapeHtml } from '../ui-shared.js';

export function launchHtml(launch?: Launch): string {
  if (!launch) return '';
  const target = Date.parse(launch.at);
  if (!Number.isFinite(target)) return '';
  return `<section class="b2-launch b2-glass" id="launch-countdown" data-target="${target}" aria-label="Launch countdown">
    <div><div class="b2-launch-eyebrow">LAUNCH COUNTDOWN</div><h2>${escapeHtml(launch.label)}</h2><time datetime="${escapeHtml(launch.at)}">${escapeHtml(launch.at.replace('T', ' '))}</time></div>
    <div class="b2-launch-clock" role="timer" aria-live="off"><span data-launch-unit="days">00</span><small>days</small><span data-launch-unit="hours">00</span><small>hours</small><span data-launch-unit="minutes">00</span><small>min</small><span data-launch-unit="seconds">00</span><small>sec</small></div>
    <strong class="b2-launch-live" hidden>LIVE</strong>
  </section>`;
}

export function launchJs(): string {
  return `
(function () {
  var banner = document.getElementById('launch-countdown');
  if (!banner) return;
  var target = Number(banner.dataset.target);
  var timer;
  function tick() {
    var remaining = Math.max(0, target - Date.now());
    var live = remaining === 0;
    banner.classList.toggle('is-urgent', !live && remaining <= 3 * 86400000);
    banner.classList.toggle('is-live', live);
    banner.querySelector('.b2-launch-clock').hidden = live;
    banner.querySelector('.b2-launch-live').hidden = !live;
    if (live) { clearInterval(timer); return; }
    var total = Math.ceil(remaining / 1000);
    var values = { days: Math.floor(total / 86400), hours: Math.floor(total / 3600) % 24, minutes: Math.floor(total / 60) % 60, seconds: total % 60 };
    Object.keys(values).forEach(function (unit) {
      banner.querySelector('[data-launch-unit="' + unit + '"]').textContent = String(values[unit]).padStart(2, '0');
    });
  }
  timer = setInterval(tick, 1000);
  tick();
})();`;
}

export function launchCss(): string {
  return `
.b2-launch { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 20px 24px; border: 2px solid var(--b2-accent); color: var(--b2-text); }
.b2-launch h2 { font-size: 22px; line-height: 1.2; margin: 4px 0; overflow-wrap: anywhere; }
.b2-launch-eyebrow { font-size: 10px; font-weight: 800; letter-spacing: .15em; }
.b2-launch time { font-size: 12px; color: var(--b2-muted); }
.b2-launch-clock { display: grid; grid-template-columns: repeat(4, minmax(48px, 1fr)); column-gap: 18px; text-align: center; flex-shrink: 0; }
.b2-launch-clock span { grid-row: 1; font: 700 clamp(26px, 3vw, 44px)/1.15 var(--mono); font-variant-numeric: tabular-nums; }
.b2-launch-clock small { grid-row: 2; font-size: 11px; color: var(--b2-muted); }
.b2-launch.is-urgent { border-color: #fb923c; background: rgba(251,146,60,.12); }
.b2-launch.is-urgent .b2-launch-eyebrow { color: #fb923c; }
.b2-launch.is-live { border-color: var(--b2-green); }
.b2-launch-live { font: 800 44px/1.2 var(--mono); }
.b2-launch [hidden] { display: none; }
[data-theme="light"] .b2-launch { --b2-text: #172033; --b2-muted: #475569; background: #f0f9ff; }
[data-theme="light"] .b2-launch.is-urgent { background: #fff7ed; border-color: #c2410c; }
[data-theme="light"] .b2-launch.is-urgent .b2-launch-eyebrow { color: #9a3412; }
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) .b2-launch { --b2-text: #172033; --b2-muted: #475569; background: #f0f9ff; }
  :root:not([data-theme="dark"]) .b2-launch.is-urgent { background: #fff7ed; border-color: #c2410c; }
  :root:not([data-theme="dark"]) .b2-launch.is-urgent .b2-launch-eyebrow { color: #9a3412; }
}
@media (max-width: 700px) { .b2-launch { flex-direction: column; align-items: flex-start; gap: 12px; padding: 14px 16px; } .b2-launch-clock { width: 100%; column-gap: 8px; } }
`;
}
