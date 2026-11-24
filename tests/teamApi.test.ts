import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../src/cli/commands/init.js';
import { buildApp, startServer } from '../src/server/index.js';
import { hostAllowed } from '../src/server/requestGuard.js';
import { eventBus, type AgentMaestroEvent } from '../src/server/events.js';
import { loadConfig } from '../src/core/config.js';
import { liveHubUrl } from '../src/core/hubFile.js';
import { setDisplayName } from '../src/core/services/teamService.js';

let cwd: string;
beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'am-teamapi-'));
  await init(cwd, { yes: true, template: 'pair' });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('team API', () => {
  it('changes the team, reports problems and emits events', async () => {
    const events: AgentMaestroEvent[] = [];
    const collect = (e: AgentMaestroEvent) => { events.push(e); };
    eventBus.on('change', collect);
    const app = buildApp(cwd);
    const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload });
    expect((await call('POST', '/team/agents', { name: 'dev-2', cli: 'kimi' })).json().agents).toHaveLength(3);
    expect((await call('PATCH', '/team/agents/dev-2', { name: 'helper' })).json().agents[2]).toMatchObject({ name: 'helper', aliases: ['dev-2'], parent: 'lead' });
    expect((await call('POST', '/team/agents/helper/move', { parent: 'owner' })).json().agents[2].parent).toBe('owner');
    expect((await call('PUT', '/team/display-name', { displayName: 'Crew' })).json().displayName).toBe('Crew');
    expect((await call('PUT', '/team/owner', { label: 'Sam' })).json().org[0].label).toBe('Sam');
    expect((await call('DELETE', '/team/agents/helper')).json().agents).toHaveLength(2);
    expect(events.filter((e) => e.type === 'team')).toHaveLength(6);

    for (const [method, url, payload] of [
      ['POST', '/team/agents', { name: '<script>' }],
      ['POST', '/team/agents', { name: 'x', extra: 1 }],
      ['POST', '/team/agents', []],
      ['DELETE', '/team/agents/lead'],
      ['POST', '/team/template', { name: 'solo' }],
      ['POST', '/team/import', { text: 'nonsense' }],
    ] as const) {
      const res = await call(method, url, payload as object | undefined);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBeTypeOf('string');
    }
    expect(events.filter((e) => e.type === 'team')).toHaveLength(6);
    eventBus.off('change', collect);
    await app.close();
  });

  it('shows the empty state without a team and edit controls with one', async () => {
    const app = buildApp(cwd);
    expect((await app.inject('/team')).body).toContain('Edit team');
    expect((await app.inject('/team')).body).not.toContain('id="teamEmpty"');
    await app.close();
    const bare = mkdtempSync(join(tmpdir(), 'am-bare-'));
    await init(bare, { yes: true, template: 'none' });
    const other = buildApp(bare);
    expect((await other.inject('/team')).body).toContain('Set up your team');
    await other.close();
    rmSync(bare, { recursive: true, force: true });
  });

  it('shows the display name escaped, everywhere and without a restart', async () => {
    const app = buildApp(cwd);
    setDisplayName(cwd, '<b>"Crew"');
    for (const url of ['/board', '/team', '/activity', '/decisions', '/messages', '/archive', '/agent-health']) {
      const { body } = await app.inject({ url, headers: { accept: 'text/html' } });
      expect(body, url).toContain('&lt;b&gt;&quot;Crew&quot;');
      expect(body, url).not.toContain('<b>"Crew"');
    }
    expect((await app.inject('/manifest.webmanifest')).json()).toMatchObject({ name: '<b>"Crew"' });
    await app.close();
  });

  it('announces changes the local CLI makes', async () => {
    const { app } = await startServer(cwd, { port: 0 });
    const seen = new Promise((resolve) => { eventBus.on('change', (e: AgentMaestroEvent) => { if (e.type === 'team') resolve(true); }); });
    await new Promise((r) => setTimeout(r, 150));
    setDisplayName(cwd, 'Other');
    await expect(seen).resolves.toBe(true);
    await app.close();
  });
});

describe('request guard', () => {
  it('accepts only host names the hub can have', () => {
    for (const ok of ['127.0.0.1:4377', 'localhost', '[::1]:4377', '192.0.2.7', 'agentmaestro.local:80', hostname(), 'hub.example']) expect(hostAllowed(ok, ['hub.example']), ok).toBe(true);
    for (const bad of [undefined, '', 'evil.example', 'localhost.evil.example', '127.0.0.1.evil.example', 'a b']) expect(hostAllowed(bad), String(bad)).toBe(false);
  });
  it('blocks rebinding and cross-site writes on every route', async () => {
    const app = buildApp(cwd);
    expect((await app.inject({ url: '/tasks', headers: { host: 'evil.example' } })).statusCode).toBe(403);
    const write = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/tasks', headers: { host: '127.0.0.1:4377', ...headers }, payload: { title: 'x', role: 'implementer' } });
    expect((await write({ origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await write({ origin: 'null' })).statusCode).toBe(403);
    expect((await write({ origin: 'http://127.0.0.1:9999' })).statusCode).toBe(403);
    expect((await write({ 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await write({ origin: 'http://127.0.0.1:4377' })).statusCode).toBeLessThan(300);
    expect((await write({})).statusCode).toBeLessThan(300);
    await app.close();
  });
});

describe('finding the own hub', () => {
  const bin = join(process.cwd(), 'bin', 'agentmaestro.js');
  const cli = (...args: string[]) => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [bin, ...args], { cwd }, (err, stdout, stderr) => (err ? reject(new Error(stderr)) : resolve(stdout)));
  });
  it('is used while it runs and forgotten afterwards', async () => {
    const { app, url } = await startServer(cwd, { port: 0 });
    expect(await liveHubUrl(cwd)).toBe(url);
    expect(await cli('team', 'add', 'dev-2')).toContain('dev-2 added');
    expect(loadConfig(cwd).agents).toHaveProperty('dev-2');
    await app.close();
    expect(await liveHubUrl(cwd)).toBeUndefined();
    expect(await cli('team', 'list')).toContain('dev-2');
  }, 20_000);
  it('never trusts another project answering on the remembered address', async () => {
    const { app, url } = await startServer(cwd, { port: 0 });
    const other = mkdtempSync(join(tmpdir(), 'am-other-'));
    await init(other, { yes: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(other, '.agentmaestro', 'hub.json'), JSON.stringify({ url, instance: 'stale' }));
    expect(await liveHubUrl(other)).toBeUndefined();
    await app.close();
    rmSync(other, { recursive: true, force: true });
  });
});
