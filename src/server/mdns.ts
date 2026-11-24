import { Bonjour, type Service } from 'bonjour-service';
import { getLanIPv4 } from '../discovery.js';

/**
 * Advertise the hub over mDNS/Bonjour as `<name>.local`, so anyone on the LAN
 * can open it in a browser without knowing the IP — e.g.
 * `http://agentmaestro.local:4377` (or just `http://agentmaestro.local` when the hub
 * runs on port 80).
 *
 * Best-effort, exactly like the UDP discovery broadcaster: if mDNS is
 * unavailable or multicast is blocked on the network, we quietly carry on —
 * the IP + UDP discovery still work.
 */
export interface MdnsHandle {
  hostname: string;
  stop: () => void;
}

export interface MdnsAdvertiseOptions {
  port: number;
  name?: string;
  pollMs?: number;
  getIp?: () => string | undefined;
  createBonjour?: () => Bonjour;
}

/**
 * mDNS socket errors (EADDRNOTAVAIL on network change, VPN, sleep/wake) reach
 * bonjour-service's errorCallback — whose DEFAULT is `throw err`, an uncaught
 * throw that kills the whole hub process. KeepAlive then restarts us and every
 * SSE connection drops. Discovery is convenience, HTTP is the service: report
 * the error, never throw.
 */
export function onMdnsError(err: unknown): void {
  console.error(
    `AgentMaestro: mDNS advertisement error (ignored, hub keeps running): ${
      err instanceof Error ? err.message : String(err)
    }`,
  );
}

export function startMdnsAdvertise(opts: MdnsAdvertiseOptions): MdnsHandle | undefined {
  const base = (opts.name ?? 'agentmaestro').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'agentmaestro';
  const hostname = `${base}.local`;
  const pollMs = opts.pollMs ?? 15_000;
  const readIp = opts.getIp ?? getLanIPv4;
  const createBonjour = opts.createBonjour ?? (() => new Bonjour({}, onMdnsError));
  let currentIp = readIp();
  let bonjour: Bonjour | undefined;
  let service: Service | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  const stopCurrent = () => {
    try {
      service?.stop?.();
    } catch {
      /* ignore */
    }
    try {
      bonjour?.destroy();
    } catch {
      /* ignore */
    }
    service = undefined;
    bonjour = undefined;
  };

  const publish = () => {
    bonjour = createBonjour();
    service = bonjour.publish({
      name: 'AgentMaestro',
      type: 'http',
      port: opts.port,
      host: hostname,
      txt: { path: '/board', address: currentIp ?? '' },
    });
    // Swallow responder errors — advertisement is optional infrastructure.
    service.on('error', () => {
      /* best-effort */
    });
  };

  try {
    publish();
    pollTimer = setInterval(() => {
      const nextIp = readIp();
      const changed = nextIp !== currentIp;
      if (!changed && service) return;
      if (changed) {
        currentIp = nextIp;
        stopCurrent();
      }
      try {
        publish();
      } catch {
        // Keep polling; a later network state may be publishable.
      }
    }, pollMs);
    return {
      hostname,
      stop: () => {
        if (pollTimer) clearInterval(pollTimer);
        stopCurrent();
      },
    };
  } catch {
    stopCurrent();
    return undefined;
  }
}
