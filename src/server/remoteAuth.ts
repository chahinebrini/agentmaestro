// Remote access: reach the hub from outside the LAN, e.g.
// https://hub.example.com → TLS reverse proxy → SSH reverse tunnel → 127.0.0.1:4378.
//
// Every tunnelled request arrives with request.ip === 127.0.0.1, so on this
// listener a loopback address proves NOTHING. The remote listener is a second
// Fastify instance built with buildApp(cwd, { remote }) — same routes, same
// module state — whose requests carry the `agentmaestroRemote` decorator. The single
// source of truth for the mode is isRemoteRequest(); every loopback exception in
// the hub must ask it first (see trustsLoopback()).
//
// On the remote listener every route needs a valid session cookie, except the
// login page and the PWA assets that page needs. The session cookie is
// HMAC-signed with a key generated at start (a restart logs everyone out) and is
// additionally checked against an in-memory session table (so logout revokes it).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { designTokensCss, escapeHtml } from './ui-shared.js';

declare module 'fastify' {
  interface FastifyRequest {
    agentmaestroRemote?: boolean;
  }
}

export const REMOTE_DEFAULT_PORT = 4378;
export const REMOTE_PASSWORD_ENV = 'AGENTMAESTRO_REMOTE_PASSWORD';
export const SESSION_COOKIE = 'agentmaestro_session';
export const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 15 * 60_000;

/** Paths reachable on the remote listener without a session (exact match, no trailing slash). */
const PUBLIC_PATHS = new Set([
  '/login',
  '/logout',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png',
]);

export interface RemoteAuthOptions {
  password: string;
  /** Injectable clock for tests. */
  now?: () => number;
}

/** True iff the request came in on the remote (tunnel) listener. */
export function isRemoteRequest(request: FastifyRequest): boolean {
  return request.agentmaestroRemote === true;
}

export function isLoopbackIp(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * The one place a loopback exception may be granted: loopback IP AND not on the
 * remote listener (where every tunnelled request is 127.0.0.1).
 */
export function trustsLoopback(request: FastifyRequest): boolean {
  return !isRemoteRequest(request) && isLoopbackIp(request.ip);
}

// ── session store (per remote app instance) ─────────────────────────────────

interface RemoteAuthState {
  key: Buffer;
  password: string;
  sessions: Map<string, number>;
  failures: number[];
  now: () => number;
}

const states = new WeakMap<FastifyInstance, RemoteAuthState>();

function sign(key: Buffer, data: string): string {
  return createHmac('sha256', key).update(data).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Constant-time password check: compare HMACs, so length differences leak nothing. */
function passwordMatches(state: RemoteAuthState, candidate: string): boolean {
  return timingSafeEqual(
    createHmac('sha256', state.key).update(`pw:${candidate}`).digest(),
    createHmac('sha256', state.key).update(`pw:${state.password}`).digest(),
  );
}

function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

function createSession(state: RemoteAuthState): string {
  const sid = randomBytes(24).toString('base64url');
  const expiresAt = state.now() + SESSION_MAX_AGE_S * 1000;
  state.sessions.set(sid, expiresAt);
  const payload = `v1.${sid}.${expiresAt}`;
  return `${payload}.${sign(state.key, payload)}`;
}

function sessionIdFromCookie(state: RemoteAuthState, value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return undefined;
  const [, sid, exp, mac] = parts;
  if (!safeEqual(mac, sign(state.key, `v1.${sid}.${exp}`))) return undefined;
  const expiresAt = Number(exp);
  const stored = state.sessions.get(sid);
  if (!Number.isFinite(expiresAt) || stored === undefined || stored !== expiresAt) return undefined;
  if (expiresAt <= state.now()) {
    state.sessions.delete(sid);
    return undefined;
  }
  return sid;
}

/** True iff the request is on the remote listener and carries a valid, unrevoked session. */
export function hasValidSession(request: FastifyRequest): boolean {
  if (!isRemoteRequest(request)) return false;
  const state = states.get(request.server);
  if (!state) return false;
  return sessionIdFromCookie(state, readCookie(request, SESSION_COOKIE)) !== undefined;
}

function sessionCookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

// ── rate limit (global: every tunnelled request has the same IP) ────────────

function recentFailures(state: RemoteAuthState): number {
  const cutoff = state.now() - LOGIN_WINDOW_MS;
  state.failures = state.failures.filter(at => at > cutoff);
  return state.failures.length;
}

// ── pages ───────────────────────────────────────────────────────────────────

function safeNext(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  if (raw === '/login' || raw.startsWith('/login?') || raw.startsWith('/logout')) return '/';
  return raw;
}

export function renderLoginPage(next: string, error?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · AgentMaestro</title><style>${designTokensCss()}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:16px/1.5 var(--font-sans);padding:24px 16px}
.card{width:100%;max-width:360px;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:28px 24px}
h1{font-size:20px;margin:0 0 6px}
p{margin:0 0 18px;color:var(--muted);font-size:14px}
label{display:block;font-size:14px;margin-bottom:6px}
input{width:100%;font-size:16px;padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--raised);color:inherit}
button{margin-top:16px;width:100%;font-size:16px;padding:12px;border:0;border-radius:10px;background:var(--accent);color:var(--bg);font-weight:600}
.err{background:rgba(248,81,73,.12);border:1px solid rgba(248,81,73,.4);color:#ffa198;border-radius:10px;padding:10px 12px;margin-bottom:16px;font-size:14px}
</style></head><body><main class="card"><h1>AgentMaestro</h1><p>Remote access. Sign in with the password.</p>${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ''}<form method="post" action="/login"><input type="hidden" name="next" value="${escapeHtml(next)}"><label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" autofocus required><button type="submit">Sign in</button></form></main></body></html>`;
}

function wantsHtml(request: FastifyRequest): boolean {
  const accept = request.headers.accept ?? '';
  return accept.includes('text/html');
}

function pathOf(request: FastifyRequest): string {
  const url = request.raw.url ?? request.url;
  const q = url.indexOf('?');
  return q < 0 ? url : url.slice(0, q);
}

/**
 * Turns `app` into the remote listener's app. MUST be called before any other
 * route or hook is registered, so the session gate is the first onRequest hook.
 */
export function installRemoteAuth(app: FastifyInstance, options: RemoteAuthOptions): void {
  if (!options.password) throw new Error('Remote access needs a password.');
  const state: RemoteAuthState = {
    key: randomBytes(32),
    password: options.password,
    sessions: new Map(),
    failures: [],
    now: options.now ?? Date.now,
  };
  states.set(app, state);
  app.decorateRequest('agentmaestroRemote', true);

  // The login form posts urlencoded; Fastify only parses JSON by default.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // Session gate: first hook, runs for every route incl. 404, SSE, board.
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    if (PUBLIC_PATHS.has(pathOf(request))) return;
    if (hasValidSession(request)) return;
    if ((request.method === 'GET' || request.method === 'HEAD') && wantsHtml(request)) {
      return reply.code(302).header('Cache-Control', 'no-store').redirect(`/login?next=${encodeURIComponent(request.raw.url ?? '/')}`);
    }
    return reply.code(401).header('Cache-Control', 'no-store').send({ error: 'Login required' });
  });

  app.get('/login', async (request, reply) => {
    const { next } = request.query as { next?: string };
    if (hasValidSession(request)) return reply.redirect(safeNext(next), 302);
    return reply.type('text/html; charset=utf-8').send(renderLoginPage(safeNext(next)));
  });

  app.post('/login', async (request, reply) => {
    const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
    const next = safeNext(body.next);
    const html = wantsHtml(request) || String(request.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
    const fail = (code: number, message: string) => html
      ? reply.code(code).type('text/html; charset=utf-8').send(renderLoginPage(next, message))
      : reply.code(code).send({ error: message });

    if (recentFailures(state) >= LOGIN_MAX_FAILURES) {
      return fail(429, 'Too many failed attempts. Try again in 15 minutes.');
    }
    const candidate = typeof body.password === 'string' ? body.password : '';
    if (!candidate || !passwordMatches(state, candidate)) {
      state.failures.push(state.now());
      return fail(401, 'Wrong password.');
    }
    reply.header('Set-Cookie', sessionCookie(createSession(state), SESSION_MAX_AGE_S));
    return html ? reply.redirect(next, 303) : reply.send({ ok: true });
  });

  const logout = async (request: FastifyRequest, reply: FastifyReply) => {
    const sid = sessionIdFromCookie(state, readCookie(request, SESSION_COOKIE));
    if (sid) state.sessions.delete(sid);
    reply.header('Set-Cookie', sessionCookie('', 0));
    return reply.redirect('/login', 303);
  };
  app.get('/logout', logout);
  app.post('/logout', logout);
}
