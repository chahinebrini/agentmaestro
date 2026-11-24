import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/server/index.js';
import { init } from './helpers/init.js';
import { injectPwaHead } from '../src/server/pwa.js';

describe('PWA', () => {
  let cwd: string;
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-pwa-'));
    init(cwd, { projectName: 'pwa-test', yes: true });
    app = buildApp(cwd);
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it('serves a valid web-app manifest that starts at /board', async () => {
    const res = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/manifest+json');
    const manifest = JSON.parse(res.payload);
    expect(manifest).toMatchObject({
      name: 'AgentMaestro',
      short_name: 'AgentMaestro',
      start_url: '/board',
      scope: '/',
      display: 'standalone',
    });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    const sizes = manifest.icons.map((icon: { sizes: string }) => icon.sizes);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
  });

  it('serves every manifest icon and the apple-touch-icon as PNG', async () => {
    const manifest = JSON.parse((await app.inject({ method: 'GET', url: '/manifest.webmanifest' })).payload);
    const srcs = new Set<string>([...manifest.icons.map((icon: { src: string }) => icon.src), '/apple-touch-icon.png']);
    for (const src of srcs) {
      const res = await app.inject({ method: 'GET', url: src });
      expect(res.statusCode, src).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.rawPayload.subarray(1, 4).toString('ascii')).toBe('PNG');
    }
  });

  it.each(['/board', '/team', '/activity'])('injects manifest link + apple meta into %s', async (url) => {
    const res = await app.inject({ method: 'GET', url, headers: { accept: 'text/html' } });
    expect(res.statusCode).toBe(200);
    const head = res.payload.slice(0, res.payload.indexOf('</head>'));
    expect(head).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(head).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(head).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">');
    expect(head).toContain('<meta name="apple-mobile-web-app-title" content="AgentMaestro">');
    expect(head).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">');
    expect(head).toMatch(/<meta name="theme-color" content="#[0-9a-f]{6}">/i);
    // exactly one viewport meta, with viewport-fit=cover
    const viewports = head.match(/<meta\s+name=["']viewport["'][^>]*>/gi) ?? [];
    expect(viewports).toHaveLength(1);
    expect(viewports[0]).toContain('viewport-fit=cover');
  });

  it('leaves JSON responses untouched', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.payload).not.toContain('manifest');
  });

  it('injection is idempotent and ignores fragments without <head>', () => {
    const once = injectPwaHead('<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>x</title></head><body></body></html>');
    expect(injectPwaHead(once)).toBe(once);
    expect(once.match(/rel="manifest"/g)).toHaveLength(1);
    expect(injectPwaHead('<div>no head</div>')).toBe('<div>no head</div>');
  });
});
