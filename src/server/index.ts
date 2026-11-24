import Fastify from 'fastify';
import { registerRoutes } from './routes.js';
import { resolveAdvertiseUrl, startDiscoveryBroadcaster } from '../discovery.js';
import { probeIndexDb } from '../core/index.js';
import { startMdnsAdvertise, type MdnsHandle } from './mdns.js';
import { startEntityWatcher } from './fsWatch.js';
import { startStatusAutoRefresh } from './statusRefresh.js';
import { startWatchdog } from './watchdog.js';
import { installRequestGuard } from './requestGuard.js';
import { announceHub } from '../core/hubFile.js';
import { loadConfig } from '../core/config.js';
import { installRemoteAuth, REMOTE_DEFAULT_PORT, REMOTE_PASSWORD_ENV, type RemoteAuthOptions } from './remoteAuth.js';

export interface BuildAppOptions {
  /**
   * Build the remote-access app (tunnel listener on 127.0.0.1:4378):
   * same routes and module state, but every request is "remote" — loopback
   * exceptions are off and every route needs a session.
   */
  remote?: RemoteAuthOptions;
}

export function buildApp(cwd: string, options: BuildAppOptions = {}) {
  const app = Fastify({ logger: false });
  // The session gate must be the first hook, before any route registers its own.
  if (options.remote) installRemoteAuth(app, options.remote);
  installRequestGuard(app);
  registerRoutes(app, cwd);
  return app;
}

/**
 * Starts the remote listener on 127.0.0.1 only (the SSH reverse tunnel ends
 * there). Fail-closed: without a password it does not start. A failure here never
 * takes down the local hub on 4377.
 */
async function startRemoteListener(
  cwd: string,
  options: { port?: number; password?: string },
): Promise<{ app: Fastify.FastifyInstance; url: string } | undefined> {
  const password = options.password ?? process.env[REMOTE_PASSWORD_ENV] ?? '';
  const port = options.port ?? REMOTE_DEFAULT_PORT;
  if (!password) {
    console.log(`AgentMaestro: remote access (port ${port}) off: ${REMOTE_PASSWORD_ENV} is not set.`);
    return undefined;
  }
  const app = buildApp(cwd, { remote: { password } });
  try {
    await app.listen({ port, host: '127.0.0.1' });
    const address = app.server.address();
    const actualPort = typeof address === 'string' ? port : (address?.port ?? port);
    const url = `http://127.0.0.1:${actualPort}`;
    console.log(`AgentMaestro: remote access (login required) on ${url}`);
    return { app, url };
  } catch (err) {
    console.error(`AgentMaestro: remote access on port ${port} not started: ${err instanceof Error ? err.message : String(err)}`);
    await app.close().catch(() => {});
    return undefined;
  }
}

/** Announce the hub on the network only when the network can actually reach it. */
export function shouldAdvertise(host: string): boolean {
  return !['127.0.0.1', 'localhost', '::1'].includes(host) && !host.startsWith('127.');
}

function isTestRuntime(): boolean {
  const lifecycle = process.env.npm_lifecycle_event ?? '';
  return process.env.NODE_ENV === 'test'
    || process.env.VITEST === 'true'
    || process.env.VITEST_WORKER_ID !== undefined
    || process.env.VITEST_POOL_ID !== undefined
    || lifecycle === 'test'
    || lifecycle.startsWith('test:');
}

export async function startServer(
  cwd: string,
  options: { port?: number; host?: string; remotePort?: number; remotePassword?: string } = {},
): Promise<{ app: Fastify.FastifyInstance; url: string; remote?: { app: Fastify.FastifyInstance; url: string } }> {
  // Self-check BEFORE binding the port or starting background services: can we
  // actually work, i.e. write and read the database? A past incident ran a
  // hub that accepted HTTP while every DB-backed route 500'd (better-sqlite3
  // built for another NODE_MODULE_VERSION) — launchd saw a "running" process and
  // KeepAlive never fired, because nothing crashed. A broken DB is a loud failed
  // start, not a silent degraded run.
  const dbCheck = probeIndexDb(cwd);
  if (!dbCheck.ok) {
    console.error(
      `AgentMaestro: FATAL — database is not workable, refusing to start.\n` +
        `  Reason: ${dbCheck.error}\n` +
        `  Common cause: better-sqlite3 compiled against a different Node version ` +
        `after a Node upgrade. Fix: pnpm rebuild better-sqlite3 (in the agentmaestro repo), ` +
        `then start again.`,
    );
    process.exit(1);
  }

  const app = buildApp(cwd);
  const port = options.port ?? 4377;
  const host = options.host ?? '127.0.0.1';

  let broadcaster: ReturnType<typeof startDiscoveryBroadcaster> | undefined;
  let forgetHub: (() => void) | undefined;
  let mdns: MdnsHandle | undefined;
  // Emit SSE events for CLI/file writes too, not just REST mutations.
  const stopWatcher = startEntityWatcher(cwd);
  // Keep status/latest.md fresh on every change so agents never read a stale snapshot.
  const stopStatusRefresh = startStatusAutoRefresh(cwd);
  // Stuck-task watchdog: re-notify unclaimed priority tasks, flag silent ones.
  const stopWatchdog = startWatchdog(cwd);
  let remote: { app: Fastify.FastifyInstance; url: string } | undefined;
  app.addHook('onClose', async () => {
    forgetHub?.();
    await remote?.app.close();
    broadcaster?.stop();
    mdns?.stop();
    stopWatcher();
    stopStatusRefresh();
    stopWatchdog();
  });

  try {
    await app.listen({ port, host });
    const address = app.server.address();
    const actualPort = typeof address === 'string' ? port : (address?.port ?? port);
    const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
    forgetHub = announceHub(cwd, url);
    console.log(`${loadConfig(cwd).displayName}: server listening on ${url} (board: ${url}/board)`);

    // Remote access: second listener, same routes/state, login required.
    remote = await startRemoteListener(cwd, { port: options.remotePort, password: options.remotePassword });

    // Skip LAN advertisers under test: their background timers (mDNS re-advertise
    // poll + UDP discovery broadcaster) fire during unrelated tests, flood the
    // network with duplicate mDNS publishes ("Service name already in use") and
    // leak non-string logs into single-instance assertions. No production change.
    if (!isTestRuntime() && shouldAdvertise(host)) {
      broadcaster = startDiscoveryBroadcaster(() => resolveAdvertiseUrl(host, actualPort));

      // Advertise a browsable LAN hostname over mDNS (best-effort).
      mdns = startMdnsAdvertise({ port: actualPort });
      if (mdns) {
        const portSuffix = actualPort === 80 ? '' : `:${actualPort}`;
        console.log(`AgentMaestro: reachable in a browser at http://${mdns.hostname}${portSuffix}`);
      }
    }

    return { app, url, ...(remote ? { remote } : {}) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      console.error(
        `Port ${port} is already in use by another process that is not AgentMaestro. ` +
          `Stop it, or start with a different --port.`,
      );
    } else {
      console.error(err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  }
}
