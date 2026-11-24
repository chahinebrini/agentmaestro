import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAgentMaestroDir } from './paths.js';
import { writeFileAtomic } from './safeWrite.js';

/**
 * A running hub leaves its address in `.agentmaestro/hub.json`, so the CLI and the
 * MCP bridge in the same project find it without configuration. The random instance
 * id proves that whoever answers on that port really is this project's hub.
 */
const instances = new Map<string, string>();
const hubPath = (cwd: string) => join(getAgentMaestroDir(cwd), 'hub.json');

export function hubInstance(cwd: string): string | undefined {
  return instances.get(cwd);
}

export function announceHub(cwd: string, url: string): () => void {
  const instance = randomUUID();
  instances.set(cwd, instance);
  writeFileAtomic(hubPath(cwd), `${JSON.stringify({ url, instance })}\n`);
  return () => {
    if (instances.get(cwd) === instance) instances.delete(cwd);
    if (readHub(cwd)?.instance === instance) rmSync(hubPath(cwd), { force: true });
  };
}

function readHub(cwd: string): { url: string; instance: string } | undefined {
  if (!existsSync(hubPath(cwd))) return undefined;
  try {
    const data = JSON.parse(readFileSync(hubPath(cwd), 'utf-8')) as { url?: unknown; instance?: unknown };
    if (typeof data.url !== 'string' || typeof data.instance !== 'string') return undefined;
    return { url: data.url, instance: data.instance };
  } catch {
    return undefined;
  }
}

/** URL of this project's running hub, or undefined when it is not running. */
export async function liveHubUrl(cwd: string): Promise<string | undefined> {
  const hub = readHub(cwd);
  if (!hub) return undefined;
  try {
    const res = await fetch(`${hub.url}/status`, { signal: AbortSignal.timeout(800) });
    const status = (await res.json()) as { instance?: string };
    return status.instance === hub.instance ? hub.url : undefined;
  } catch {
    return undefined;
  }
}
