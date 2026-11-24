import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from './helpers/init.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
import {
  DEFAULT_TASK_LIST_LIMIT,
  DEFAULT_WORK_TIMEOUT_SEC,
  boundedTaskList,
  resolveMcpContext,
} from '../src/mcp/server.js';
import { installMcp } from '../src/mcp/install.js';

describe('MCP context resolution', () => {
  let cwd: string;
  const originalEnv = process.env.AGENTMAESTRO_SERVER;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-mcp-'));
    init(cwd, { projectName: 'mcp-test', yes: true });
    delete process.env.AGENTMAESTRO_SERVER;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.AGENTMAESTRO_SERVER;
    else process.env.AGENTMAESTRO_SERVER = originalEnv;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('self-heals a stale configured server URL before MCP tools call remote APIs', async () => {
    const config = loadConfig(cwd);
    config.serverUrl = 'http://agentmaestro.local:4377';
    saveConfig(cwd, config);

    const context = await resolveMcpContext(cwd, {
      probe: async () => false,
      discover: async () => 'http://127.0.0.1:4377',
    });

    expect(context).toEqual({ root: cwd, serverUrl: 'http://127.0.0.1:4377' });
  });
});

describe('MCP bounded defaults', () => {
  it('uses a client-safe work timeout', () => {
    expect(DEFAULT_WORK_TIMEOUT_SEC).toBe(50);
  });

  it('returns task lists newest-first with explicit truncation metadata', () => {
    const tasks = Array.from({ length: 55 }, (_, i) => ({
      id: `TSK-${String(i).padStart(4, '0')}`,
      updatedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    }));
    const result = boundedTaskList(tasks);
    expect(result).toMatchObject({ total: 55, returned: DEFAULT_TASK_LIST_LIMIT, omitted: 5 });
    expect(result.tasks[0].id).toBe('TSK-0054');
    expect(result.tasks.at(-1)?.id).toBe('TSK-0005');
  });
});

describe('MCP installation', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-mcp-install-'));
    init(cwd, { projectName: 'mcp-install-test', yes: true });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('binds the push bridge at process startup when --agent is provided', () => {
    installMcp(cwd, { agent: 'codex' });

    const json = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf-8')) as {
      mcpServers: { agentmaestro: { args: string[] } };
    };
    expect(json.mcpServers.agentmaestro.args).toEqual(['mcp', '--agent', 'codex']);
  });

  it('keeps the shared project config agent-neutral by default', () => {
    installMcp(cwd);

    const json = JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf-8')) as {
      mcpServers: { agentmaestro: { args: string[] } };
    };
    expect(json.mcpServers.agentmaestro.args).toEqual(['mcp']);
  });
});
