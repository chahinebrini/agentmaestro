import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';

export const DISCOVERY_PORT = 4378;
export const DISCOVERY_MULTICAST = '239.255.77.43';
export const DISCOVERY_PREFIX = 'AGENTMAESTRO|';

/**
 * Following a hub via LAN discovery is opt-in (`AGENTMAESTRO_DISCOVERY=1`). A
 * discovered hub is simply whichever one answers on the network; it may belong to
 * another project, so commands must never be redirected to it implicitly.
 * `agentmaestro init` (prompt or `--server auto`) is the explicit way to look for one.
 */
export function discoveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENTMAESTRO_DISCOVERY === '1' || env.AGENTMAESTRO_DISCOVERY === 'true';
}

/** Discovery for self-healing an already configured address; off by default. */
export async function discoverIfEnabled(timeoutMs?: number): Promise<string | undefined> {
  return discoveryEnabled() ? discoverServer(timeoutMs) : undefined;
}

export function getLanIPv4(): string | undefined {
  for (const iface of Object.values(networkInterfaces())) {
    if (!iface) continue;
    for (const entry of iface) {
      if (entry.family === 'IPv4' && !entry.internal) {
        return entry.address;
      }
    }
  }
  return undefined;
}

export function resolveAdvertiseUrl(host: string, port: number): string {
  const advertiseHost = host === '0.0.0.0' || host === '::' ? getLanIPv4() ?? '127.0.0.1' : host;
  return `http://${advertiseHost}:${port}`;
}

export function startDiscoveryBroadcaster(getServerUrl: string | (() => string), options?: { port?: number; intervalMs?: number }) {
  const port = options?.port ?? DISCOVERY_PORT;
  const intervalMs = options?.intervalMs ?? 2000;
  const socket = dgram.createSocket('udp4');
  const resolveUrl = typeof getServerUrl === 'function' ? getServerUrl : () => getServerUrl;

  socket.on('error', () => {
    // Discovery is best-effort; ignore network errors.
  });

  const send = () => {
    const message = Buffer.from(`${DISCOVERY_PREFIX}${resolveUrl()}`);
    try {
      socket.send(message, 0, message.length, port, DISCOVERY_MULTICAST);
    } catch {
      try {
        socket.setBroadcast(true);
        socket.send(message, 0, message.length, port, '255.255.255.255');
      } catch {
        // Ignore send failures.
      }
    }
  };

  send();
  const interval = setInterval(send, intervalMs);

  return {
    socket,
    interval,
    stop: () => {
      clearInterval(interval);
      socket.close();
    },
  };
}

/**
 * Cheap reachability probe for a configured server URL: GET /status with a
 * short timeout. Used to detect a stale saved address (e.g. agentmaestro.local
 * after a network change) before a remote command hard-fails.
 */
export async function probeServer(url: string, timeoutMs = 1000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(new URL('/status', url).toString(), { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Self-heal a stale configured server URL: probe it, and if it is unreachable
 * fall back to LAN discovery (opt-in, see discoveryEnabled). Returns the URL to use for the call — the
 * configured one when it answers, otherwise the discovered one, otherwise
 * `undefined` (nothing reachable). Probe/discovery are injectable for tests.
 */
export async function resolveReachableServerUrl(
  configuredUrl: string,
  options: {
    probe?: (url: string) => Promise<boolean>;
    discover?: (timeoutMs?: number) => Promise<string | undefined>;
    discoverTimeoutMs?: number;
  } = {},
): Promise<string | undefined> {
  const probe = options.probe ?? probeServer;
  if (await probe(configuredUrl)) return configuredUrl;
  const discover = options.discover ?? discoverIfEnabled;
  const discovered = await discover(options.discoverTimeoutMs ?? 2000);
  return discovered && discovered !== configuredUrl ? discovered : undefined;
}

export function discoverServer(timeoutMs = 3000, port = DISCOVERY_PORT): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let timer: NodeJS.Timeout;

    const cleanup = () => {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      clearTimeout(timer);
    };

    socket.on('message', (msg) => {
      const text = msg.toString();
      if (text.startsWith(DISCOVERY_PREFIX)) {
        cleanup();
        resolve(text.slice(DISCOVERY_PREFIX.length));
      }
    });

    socket.on('error', () => {
      cleanup();
      resolve(undefined);
    });

    socket.bind(port, () => {
      try {
        socket.addMembership(DISCOVERY_MULTICAST);
      } catch {
        // Multicast may be blocked; still try to receive broadcasts.
      }
    });

    timer = setTimeout(() => {
      cleanup();
      resolve(undefined);
    }, timeoutMs);
  });
}
