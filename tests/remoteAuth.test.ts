import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, startServer } from '../src/server/index.js';
import { init } from './helpers/init.js';
import { LOGIN_WINDOW_MS, trustsLoopback, REMOTE_PASSWORD_ENV, SESSION_COOKIE } from '../src/server/remoteAuth.js';

const PASSWORD = 'richtig-geheim-42';
const remoteBrowser = { origin: 'https://hub.example.com', host: 'hub.example.com', 'sec-fetch-site': 'same-origin' };

describe('Remote listener: session gate', () => {
  let cwd: string;
  let clock: number;
  let remote: ReturnType<typeof buildApp>;
  let local: ReturnType<typeof buildApp>;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-remote-'));
    init(cwd, { projectName: 'remote-test', yes: true });
    clock = Date.parse('2026-11-17T10:00:00Z');
    remote = buildApp(cwd, { remote: { password: PASSWORD, now: () => clock } });
    local = buildApp(cwd);
  });
  afterEach(async () => {
    await remote.close();
    await local.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function login(app = remote, password = PASSWORD) {
    return app.inject({ method: 'POST', url: '/login', payload: { password }, remoteAddress: '127.0.0.1' });
  }
  async function sessionCookie(): Promise<string> {
    const response = await login();
    expect(response.statusCode).toBe(200);
    const header = String(response.headers['set-cookie']);
    return header.split(';')[0];
  }

  it('without a session: HTML pages redirect to /login, API/SSE answer 401 — even from 127.0.0.1', async () => {
    const html = { accept: 'text/html,application/xhtml+xml' };
    for (const url of ['/', '/board', '/activity', '/team']) {
      const r = await remote.inject({ method: 'GET', url, headers: html, remoteAddress: '127.0.0.1' });
      expect(r.statusCode, url).toBe(302);
      expect(r.headers.location, url).toBe(`/login?next=${encodeURIComponent(url)}`);
    }
    const api: Array<[string, string]> = [
      ['GET', '/tasks'], ['GET', '/health'], ['GET', '/status'], ['GET', '/events'],
      ['POST', '/tasks'], ['GET', '/does-not-exist'], ['GET', '/board/'], ['GET', '//login'],
    ];
    for (const [method, url] of api) {
      const r = await remote.inject({ method: method as 'GET', url, headers: { accept: url === '/events' ? 'text/event-stream' : 'application/json' }, payload: method === 'POST' ? {} : undefined, remoteAddress: '127.0.0.1' });
      expect(r.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('public on the remote listener: login page, manifest and PWA icons only', async () => {
    const page = await remote.inject({ method: 'GET', url: '/login' });
    expect(page.statusCode).toBe(200);
    expect(page.payload).toContain('type="password"');
    expect(page.payload).toContain('--bg:');
    expect((await remote.inject({ method: 'GET', url: '/manifest.webmanifest' })).statusCode).toBe(200);
    expect((await remote.inject({ method: 'GET', url: '/apple-touch-icon.png' })).statusCode).not.toBe(401);
    expect((await remote.inject({ method: 'GET', url: '/icons/icon-192.png' })).statusCode).not.toBe(401);
  });

  it('login sets a signed HttpOnly/Secure/SameSite=Lax 30-day cookie; with it board and API work', async () => {
    const response = await login();
    const header = String(response.headers['set-cookie']);
    expect(header).toMatch(new RegExp(`^${SESSION_COOKIE}=v1\\.`));
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    const cookie = header.split(';')[0];
    for (const url of ['/board', '/tasks', '/health']) {
      const r = await remote.inject({ method: 'GET', url, headers: { cookie } });
      expect(r.statusCode, url).toBe(200);
    }
  });

  it('form login redirects (303) to a safe next, never off-site', async () => {
    const ok = await remote.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `password=${PASSWORD}&next=%2Fboard` });
    expect(ok.statusCode).toBe(303);
    expect(ok.headers.location).toBe('/board');
    const evil = await remote.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `password=${PASSWORD}&next=%2F%2Fevil.example` });
    expect(evil.headers.location).toBe('/');
    const wrong = await remote.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'password=wrong' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(wrong.payload).toContain('Wrong password');
  });

  it('rejects wrong, tampered, foreign and logged-out cookies', async () => {
    const cookie = await sessionCookie();
    const value = cookie.slice(SESSION_COOKIE.length + 1);
    const [v, sid, exp, mac] = value.split('.');
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    const bad = [
      `${SESSION_COOKIE}=garbage`,
      `${SESSION_COOKIE}=${v}.${flip(sid)}.${exp}.${mac}`,
      `${SESSION_COOKIE}=${v}.${sid}.${Number(exp) + 1000}.${mac}`,
      `${SESSION_COOKIE}=${v}.${sid}.${exp}.${flip(mac)}`,
      `${SESSION_COOKIE}=${v}.${sid}.${exp}.`,
      `other=${value}`,
    ];
    for (const c of bad) {
      expect((await remote.inject({ method: 'GET', url: '/tasks', headers: { cookie: c } })).statusCode, c).toBe(401);
    }
    // Same cookie against another remote instance (other HMAC key) is worthless.
    const other = buildApp(cwd, { remote: { password: PASSWORD } });
    expect((await other.inject({ method: 'GET', url: '/tasks', headers: { cookie } })).statusCode).toBe(401);
    await other.close();
    // Expiry after 30 days.
    clock += 30 * 24 * 60 * 60 * 1000 + 1;
    expect((await remote.inject({ method: 'GET', url: '/tasks', headers: { cookie } })).statusCode).toBe(401);
  });

  it('logout revokes the session server-side', async () => {
    const cookie = await sessionCookie();
    expect((await remote.inject({ method: 'GET', url: '/tasks', headers: { cookie } })).statusCode).toBe(200);
    const out = await remote.inject({ method: 'POST', url: '/logout', headers: { cookie } });
    expect(out.statusCode).toBe(303);
    expect(String(out.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await remote.inject({ method: 'GET', url: '/tasks', headers: { cookie } })).statusCode).toBe(401);
  });

  it('rate limit: after 5 failures in 15 minutes even the right password gets 429', async () => {
    for (let i = 0; i < 5; i++) expect((await login(remote, `wrong-${i}`)).statusCode).toBe(401);
    expect((await login(remote, 'wrong-6')).statusCode).toBe(429);
    const blocked = await login();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['set-cookie']).toBeUndefined();
    clock += LOGIN_WINDOW_MS + 1;
    expect((await login()).statusCode).toBe(200);
  });

  it('a loopback address is only trusted on the local listener', () => {
    const req = (ip: string, remoteFlag?: boolean) => ({ ip, agentmaestroRemote: remoteFlag }) as Parameters<typeof trustsLoopback>[0];
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(trustsLoopback(req(ip))).toBe(true);
      expect(trustsLoopback(req(ip, true))).toBe(false);
    }
    expect(trustsLoopback(req('192.0.2.20'))).toBe(false);
  });

  it('board notes on the remote listener accept the https origin of the proxy', async () => {
    const cookie = await sessionCookie();
    const task = await local.inject({ method: 'POST', url: '/tasks', payload: { title: 'Remote note target' } });
    const id = (task.json() as { id: string }).id;
    const ok = await remote.inject({ method: 'POST', url: `/board-notes/tasks/${id}`, headers: { cookie, ...remoteBrowser, 'content-type': 'application/json' }, payload: { text: 'from the phone' } });
    expect(ok.statusCode, ok.payload).toBe(200);
    const http = await remote.inject({ method: 'POST', url: `/board-notes/tasks/${id}`, headers: { cookie, origin: 'http://hub.example.com', host: 'hub.example.com', 'content-type': 'application/json' }, payload: { text: 'x' } });
    expect(http.statusCode).toBe(403);
  });

  it('port 4377 (local app) is unchanged: no login, no /login route', async () => {
    expect((await local.inject({ method: 'GET', url: '/tasks' })).statusCode).toBe(200);
    expect((await local.inject({ method: 'GET', url: '/board', headers: { accept: 'text/html' } })).statusCode).toBe(200);
    expect((await local.inject({ method: 'GET', url: '/login' })).statusCode).toBe(404);
  });

  it('buildApp refuses a remote app without password', () => {
    expect(() => buildApp(cwd, { remote: { password: '' } })).toThrow();
  });
});

describe('Remote listener: startServer', () => {
  let cwd: string;
  let saved: string | undefined;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-remote-start-'));
    init(cwd, { projectName: 'remote-start', yes: true });
    saved = process.env[REMOTE_PASSWORD_ENV];
    delete process.env[REMOTE_PASSWORD_ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[REMOTE_PASSWORD_ENV]; else process.env[REMOTE_PASSWORD_ENV] = saved;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('without password: no remote listener, local hub runs normally (fail-closed)', async () => {
    const server = await startServer(cwd, { host: '127.0.0.1', port: 0, remotePort: 0 });
    try {
      expect(server.remote).toBeUndefined();
      expect((await fetch(`${server.url}/tasks`)).status).toBe(200);
    } finally {
      await server.app.close();
    }
  });

  it('with password from the environment: remote listener on 127.0.0.1 requires login; SSE works with a session', async () => {
    process.env[REMOTE_PASSWORD_ENV] = PASSWORD;
    const server = await startServer(cwd, { host: '127.0.0.1', port: 0, remotePort: 0 });
    try {
      expect(server.remote?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const base = server.remote!.url;
      expect((await fetch(`${base}/tasks`)).status).toBe(401);
      expect((await fetch(`${base}/events`, { headers: { accept: 'text/event-stream' } })).status).toBe(401);
      expect((await fetch(`${server.url}/tasks`)).status).toBe(200);

      const login = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
      expect(login.status).toBe(200);
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
      expect((await fetch(`${base}/tasks`, { headers: { cookie } })).status).toBe(200);

      const abort = new AbortController();
      const sse = await fetch(`${base}/events`, { headers: { cookie, accept: 'text/event-stream' }, signal: abort.signal });
      expect(sse.status).toBe(200);
      expect(sse.headers.get('content-type')).toContain('text/event-stream');
      abort.abort();
    } finally {
      await server.app.close();
    }
    // Closing the hub closes the remote listener too.
    await expect(fetch(`${server.remote!.url}/login`)).rejects.toThrow();
  });
});
