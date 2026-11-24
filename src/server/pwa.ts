// PWA support: web-app manifest, home-screen icons and the shared
// <head> tags that make every AgentMaestro page installable on iPhone/Android.
//
// The hub renders its pages in many modules, each with its own <head>. Instead of
// touching every renderer, an onSend hook injects the PWA tags into every
// text/html response (and widens the viewport meta to viewport-fit=cover), so new
// pages get them automatically.
//
// No service worker: the hub is served over plain HTTP on the LAN, where browsers
// refuse to register one. Standalone launch from the home screen works without it.
import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from './ui-shared.js';

/** Background of the dark UI (body) — also the status-bar/splash colour. */
export const PWA_THEME_COLOR = '#0d1117';
export const PWA_START_URL = '/board';
export const PWA_VIEWPORT = 'width=device-width, initial-scale=1, viewport-fit=cover';

// ../../assets relative to the compiled dist/server/pwa.js (and src/server/pwa.ts).
const PWA_ASSETS_DIR = fileURLToPath(new URL('../../assets/pwa/', import.meta.url));

const ICON_FILES: Record<string, string> = {
  '/icons/icon-192.png': 'icon-192.png',
  '/icons/icon-512.png': 'icon-512.png',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
  // iOS probes this name on its own when a page has no explicit link.
  '/apple-touch-icon-precomposed.png': 'apple-touch-icon.png',
};

export function webManifest(displayName = 'AgentMaestro'): Record<string, unknown> {
  return {
    id: PWA_START_URL,
    name: displayName,
    short_name: displayName,
    description: 'Local coordination hub for AI agents: board, team, activity.',
    lang: 'en',
    start_url: PWA_START_URL,
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: PWA_THEME_COLOR,
    background_color: PWA_THEME_COLOR,
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
  };
}

/**
 * Safe-area handling for standalone mode (status bar is translucent): shift the
 * document below the notch/status bar. Fixed headers add the same inset to their
 * own padding (see appHeaderOnlyCss), so header and content stay aligned.
 * env() resolves to 0 on desktop browsers — layout there is unchanged.
 */
const SAFE_AREA_CSS =
  'html{padding-top:env(safe-area-inset-top,0px);padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px)}';

export function pwaHeadTags(displayName = 'AgentMaestro'): string {
  return [
    '<link rel="manifest" href="/manifest.webmanifest">',
    `<meta name="theme-color" content="${PWA_THEME_COLOR}">`,
    '<meta name="mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    `<meta name="apple-mobile-web-app-title" content="${escapeHtml(displayName)}">`,
    '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
    '<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">',
    `<style id="pwa-safe-area">${SAFE_AREA_CSS}</style>`,
  ].join('');
}

const HEAD_OPEN_RE = /<head(\s[^>]*)?>/i;
const VIEWPORT_RE = /<meta\s+name=["']viewport["'][^>]*>/gi;

/**
 * Adds the PWA head tags to a full HTML document and replaces its viewport meta
 * with the viewport-fit=cover variant. Idempotent; documents without <head> are
 * returned untouched.
 */
export function injectPwaHead(html: string, displayName?: string): string {
  if (html.includes('rel="manifest"')) return html;
  const cleaned = html.replace(VIEWPORT_RE, '');
  const at = HEAD_OPEN_RE.exec(cleaned);
  if (!at) return html;
  const insertAt = at.index + at[0].length;
  return cleaned.slice(0, insertAt)
    + `<meta name="viewport" content="${PWA_VIEWPORT}">`
    + pwaHeadTags(displayName)
    + cleaned.slice(insertAt);
}

export function registerPwaRoutes(app: FastifyInstance, displayName: () => string = () => 'AgentMaestro'): void {
  app.addHook('onSend', async (_request, reply, payload) => {
    if (typeof payload !== 'string') return payload;
    const type = String(reply.getHeader('content-type') ?? '');
    if (!type.startsWith('text/html')) return payload;
    return injectPwaHead(payload, displayName());
  });

  app.get('/manifest.webmanifest', async (_request, reply) =>
    reply
      .type('application/manifest+json; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(JSON.stringify(webManifest(displayName()))));

  for (const [route, file] of Object.entries(ICON_FILES)) {
    app.get(route, async (_request, reply) => {
      try {
        const buf = await readFile(join(PWA_ASSETS_DIR, file));
        return reply.type('image/png').header('Cache-Control', 'public, max-age=86400').send(buf);
      } catch {
        return reply.status(404).send('not found');
      }
    });
  }
}
