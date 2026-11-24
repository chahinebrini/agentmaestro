import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// A fake network on which a hub of ANOTHER project announces itself.
const network = vi.hoisted(() => ({ url: '', listens: 0 }));
vi.mock('node:dgram', () => ({
  default: {
    createSocket: () => {
      const socket = new EventEmitter() as EventEmitter & Record<string, unknown>;
      socket.close = () => {};
      socket.addMembership = () => {};
      socket.bind = (_port: number, ready: () => void) => {
        network.listens += 1;
        ready();
        setImmediate(() => socket.emit('message', Buffer.from(`AGENTMAESTRO|${network.url}`)));
      };
      return socket;
    },
  },
}));

import { init } from './helpers/init.js';
import { createProgram } from '../src/cli/index.js';
import { workAgent } from '../src/cli/commands/work.js';
import { resolveMcpContext } from '../src/mcp/server.js';
import { discoverServer, resolveReachableServerUrl } from '../src/discovery.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { listTasks } from '../src/core/services/taskService.js';
import { shouldAdvertise, startServer } from '../src/server/index.js';

const DEAD = 'http://127.0.0.1:1';

describe('a hub found on the network is never used implicitly', () => {
  let foreign: string;
  let cwd: string;
  let hub: Awaited<ReturnType<typeof startServer>>;

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    foreign = mkdtempSync(join(tmpdir(), 'ah-foreign-'));
    cwd = mkdtempSync(join(tmpdir(), 'ah-here-'));
    await init(foreign, { yes: true });
    hub = await startServer(foreign, { host: '127.0.0.1', port: 0 });
    network.url = hub.url;
    network.listens = 0;
  });

  afterEach(async () => {
    delete process.env.AGENTMAESTRO_DISCOVERY;
    vi.restoreAllMocks();
    await hub.app.close();
    rmSync(foreign, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const create = (...flags: string[]) =>
    createProgram(cwd).parseAsync(['node', 'agentmaestro', ...flags, 'task', 'create', '--title', 'Mine', '--role', 'implementer', '--priority', 'low']);

  it('the fake network really offers the foreign hub', async () => {
    expect(await discoverServer(500)).toBe(hub.url);
  });

  it('fails in a directory without a project and writes nowhere', async () => {
    await expect(create()).rejects.toThrow('not initialized');
    expect(existsSync(join(cwd, '.agentmaestro'))).toBe(false);
    expect(listTasks(foreign)).toHaveLength(0);
    expect(network.listens).toBe(0);
  });

  it('writes to local files in a project without a server', async () => {
    await init(cwd, { yes: true });
    await create();
    expect(existsSync(join(cwd, '.agentmaestro', 'tasks', 'TSK-0001.md'))).toBe(true);
    expect(listTasks(foreign)).toHaveLength(0);
    expect(loadConfig(cwd).serverUrl).toBeUndefined();
    expect(network.listens).toBe(0);
  });

  it('does not switch hubs when the configured one is down', async () => {
    await init(cwd, { yes: true, server: DEAD });
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    await expect(create()).rejects.toThrow('exit 1');
    expect(listTasks(foreign)).toHaveLength(0);
    expect(loadConfig(cwd).serverUrl).toBe(DEAD);
    expect((await resolveMcpContext(cwd)).serverUrl).toBeUndefined();
    expect(network.listens).toBe(0);
  });

  it('a waiting worker does not move to the foreign hub', async () => {
    await init(cwd, { yes: true });
    const own = await startServer(cwd, { host: '127.0.0.1', port: 0 });
    const work = workAgent({ serverUrl: own.url, projectCwd: cwd, agent: 'kimi', role: 'implementer', timeoutSec: 2, reconnectBackoffMs: [50] });
    await new Promise((r) => setTimeout(r, 200));
    own.app.server.closeAllConnections?.();
    await own.app.close();
    await fetch(`${hub.url}/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'kimi: foreign', role: 'implementer' }) });
    await work;
    expect(listTasks(foreign).map((t) => t.status)).toEqual(['open']);
    expect(network.listens).toBe(0);
  });

  it('a loopback hub does not announce itself on the network', () => {
    expect(['127.0.0.1', 'localhost', '::1', '127.0.0.2'].map(shouldAdvertise)).toEqual([false, false, false, false]);
    expect(['0.0.0.0', '::', '10.0.0.5'].map(shouldAdvertise)).toEqual([true, true, true]);
  });

  it('uses a hub that was named explicitly', async () => {
    await create('--server', hub.url);
    expect(listTasks(foreign)).toHaveLength(1);
  });

  it('follows a moved hub only with AGENTMAESTRO_DISCOVERY=1', async () => {
    expect(await resolveReachableServerUrl(DEAD)).toBeUndefined();
    process.env.AGENTMAESTRO_DISCOVERY = '1';
    expect(await resolveReachableServerUrl(DEAD)).toBe(hub.url);

    await init(cwd, { yes: true });
    saveConfig(cwd, { ...loadConfig(cwd), serverUrl: DEAD });
    await create();
    expect(listTasks(foreign)).toHaveLength(1);
    expect(loadConfig(cwd).serverUrl).toBe(hub.url);
  });
});
