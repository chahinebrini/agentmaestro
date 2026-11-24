import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateStatus } from '../src/core/status.js';
import { writeEntity } from '../src/core/files.js';
import { getEntityDir } from '../src/core/paths.js';
import { init } from './helpers/init.js';
import { createAsk } from '../src/core/services/askService.js';
import { loadConfig, saveConfig } from '../src/core/config.js';

describe('status', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'agentmaestro-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('generates a status file', () => {
    init(cwd, { projectName: 'status-test', yes: true });
    const taskDir = getEntityDir(cwd, 'tasks');
    writeEntity(join(taskDir, 'TSK-0001.md'), { id: 'TSK-0001', title: 'Open task', status: 'open', createdAt: '2026-06-24T10:00:00Z', updatedAt: '2026-06-24T10:00:00Z' }, 'desc');

    const status = generateStatus(cwd);
    expect(status.activeTasks).toContain('TSK-0001');
    expect(existsSync(join(cwd, '.agentmaestro', 'status', 'latest.md'))).toBe(true);
  });

  it('surfaces pending Ask ids, count and oldest age as an urgent summary', () => {
    init(cwd, { projectName: 'status-test', yes: true });
    createAsk(cwd, { from: 'codex', to: 'claude', question: 'Need a decision' });

    const status = generateStatus(cwd);

    expect(status.pendingAsks).toEqual(['ASK-0001']);
    expect(status.oldestAskAgeSec).toBeTypeOf('number');
    expect(status.summary).toContain('Pending asks: 1 (ASK-0001)');
    expect(status.summary).toContain('architect action required');
  });

  it('lists all three architect-only action queues with ids', () => {
    init(cwd, { projectName: 'status-test', yes: true });
    const config = loadConfig(cwd);
    config.agents = {
      ...config.agents,
      'qa-agent': { role: 'implementer', dispatch: 'architect', aliases: [] },
    };
    saveConfig(cwd, config);
    const taskDir = getEntityDir(cwd, 'tasks');
    const base = { createdAt: '2026-06-24T10:00:00Z', updatedAt: '2026-06-24T10:00:00Z' };
    writeEntity(join(taskDir, 'TSK-0001.md'), { ...base, id: 'TSK-0001', title: 'Review', status: 'review' }, 'desc');
    writeEntity(join(taskDir, 'TSK-0002.md'), { ...base, id: 'TSK-0002', title: 'Dispatch', status: 'open', assignedTo: 'qa-agent' }, 'desc');
    createAsk(cwd, { from: 'codex', to: 'claude', question: 'Need a decision' });

    const status = generateStatus(cwd);
    expect(status.architectActions).toEqual({ reviews: ['TSK-0001'], asks: ['ASK-0001'], dispatches: ['TSK-0002'] });
    const rendered = readFileSync(join(cwd, '.agentmaestro', 'status', 'latest.md'), 'utf8');
    expect(rendered).toContain('Reviews: TSK-0001');
    expect(rendered).toContain('Open asks: ASK-0001');
    expect(rendered).toContain('Start architect-dispatch agents for: TSK-0002');
  });
});
