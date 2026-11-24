import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hostname } from 'node:os';
import { isIP } from 'node:net';
import { isRemoteRequest } from './remoteAuth.js';

/**
 * Protects a hub without login against web pages the user happens to visit:
 *  - DNS rebinding: a foreign domain that resolves to this machine sends its own
 *    name as Host. Only names the hub can really have are accepted.
 *  - CSRF: browsers attach Origin to cross-site writes; it must match the Host.
 *
 * This is browser protection, NOT authentication. Whoever can reach the port with a
 * non-browser client can read and write.
 */
export function hostAllowed(host: string | undefined, extra: string[] = []): boolean {
  if (!host) return false;
  let name: string;
  try {
    name = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (isIP(name) || name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local')) return true;
  return [hostname(), ...extra].some((allowed) => allowed.trim().toLowerCase() === name);
}

export function originAllowed(request: FastifyRequest): boolean {
  const { origin } = request.headers;
  if (origin === undefined) {
    const site = request.headers['sec-fetch-site'];
    return site === undefined || site === 'same-origin' || site === 'none';
  }
  // Remote listener: TLS ends at the reverse proxy, the browser origin is https.
  const protocol = isRemoteRequest(request) ? 'https' : request.protocol;
  return origin === `${protocol}://${request.host}`;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function installRequestGuard(app: FastifyInstance): void {
  const extra = (process.env.AGENTMAESTRO_ALLOWED_HOSTS ?? '').split(',').filter(Boolean);
  app.addHook('onRequest', async (request, reply) => {
    // The remote listener sits behind a proxy with its own name and needs a session.
    if (!isRemoteRequest(request) && !hostAllowed(request.headers.host, extra)) {
      return reply.code(403).send({ error: 'Host not allowed. Set AGENTMAESTRO_ALLOWED_HOSTS to add a name.' });
    }
    if (!SAFE_METHODS.has(request.method) && !originAllowed(request)) {
      return reply.code(403).send({ error: 'Origin not allowed' });
    }
  });
}
