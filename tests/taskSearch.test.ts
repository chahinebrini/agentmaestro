import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildApp } from '../src/server/index.js';
import { init } from './helpers/init.js';
import { createTask, searchTasks, updateTask } from '../src/core/services/taskService.js';
import { printTaskSearchHits } from '../src/cli/commands/task.js';
import { renderBoardHtml } from '../src/server/board/index.js';

// task-only full-text search over title AND description, combinable
// with status/role/assignedTo/priority — the index (FTS5) already carries the
// description, so this is a query feature, not an index rebuild.
describe('task search', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-tasksearch-'));
    init(cwd, { projectName: 'task-search-test', yes: true });

    createTask(cwd, {
      title: 'Resolver DNS protection hardening',
      description: 'Fall back to DoH when the profile is removed',
      role: 'implementer',
      priority: 'high',
    });
    createTask(cwd, {
      title: 'Board polishing',
      description: 'Filter bar, resolver reference in the doc notes',
      role: 'reviewer',
      priority: 'low',
    });
    createTask(cwd, {
      title: 'Mail stack classification',
      description: 'IMAP OAuth and classification of incoming mail',
      role: 'implementer',
      priority: 'medium',
    });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('finds tasks by title and by description, relevance-ordered', () => {
    const hits = searchTasks(cwd, 'resolver');
    expect(hits.map((h) => h.id)).toHaveLength(2);
    // The title hit ranks before the description-only hit.
    expect(hits[0].title).toContain('Resolver');
    expect(hits[0].titleHit).toBe(true);
    expect(hits[0].priority).toBe('high');
    expect(hits[1].titleHit).toBe(false);
    expect(hits[1].snippet).toContain('«resolver»');
  });

  it('ANDs multiple terms instead of demanding an exact phrase', () => {
    const hits = searchTasks(cwd, 'resolver doh');
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain('Resolver');
  });

  it('finds a task by its ID', () => {
    const hits = searchTasks(cwd, 'TSK-0003');
    expect(hits.map((h) => h.id)).toEqual(['TSK-0003']);
  });

  it('combines the query with status, role, assignedTo and priority filters', () => {
    updateTask(cwd, 'TSK-0002', { status: 'in_progress', assignedTo: 'kimi' });

    expect(searchTasks(cwd, 'resolver', { status: 'in_progress' }).map((h) => h.id)).toEqual(['TSK-0002']);
    expect(searchTasks(cwd, 'resolver', { role: 'reviewer' }).map((h) => h.id)).toEqual(['TSK-0002']);
    expect(searchTasks(cwd, 'resolver', { assignedTo: 'kimi' }).map((h) => h.id)).toEqual(['TSK-0002']);
    expect(searchTasks(cwd, 'resolver', { priority: 'high' }).map((h) => h.id)).toEqual(['TSK-0001']);
    expect(searchTasks(cwd, 'resolver', { priority: 'critical' })).toHaveLength(0);
  });

  it('returns no hits for an empty query', () => {
    expect(searchTasks(cwd, '   ')).toHaveLength(0);
  });

  it('GET /tasks?q=… returns search hits, without q the plain list (unchanged shape)', async () => {
    const app = buildApp(cwd);
    try {
      const res = await app.inject({ method: 'GET', url: '/tasks?q=resolver&role=reviewer' });
      expect(res.statusCode).toBe(200);
      const hits = JSON.parse(res.payload);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ id: 'TSK-0002', titleHit: false, priority: 'low' });
      expect(hits[0].snippet).toContain('«');

      const list = await app.inject({ method: 'GET', url: '/tasks' });
      const tasks = JSON.parse(list.payload);
      expect(tasks).toHaveLength(3);
      expect(tasks[0].snippet).toBeUndefined();
      expect(tasks[0].titleHit).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('CLI output: one compact line per hit plus context line for description hits', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    printTaskSearchHits(searchTasks(cwd, 'resolver'));
    const lines = logSpy.mock.calls.map((c) => c[0] as string);
    expect(lines[0]).toMatch(/^TSK-0001 \[open\] \(implementer\) <high> Resolver DNS protection/);
    expect(lines[1]).toMatch(/^TSK-0002 \[open\] \(reviewer\) <low> Board polishing/);
    expect(lines[2]).toMatch(/^\s+↳ .*«resolver»/);
    expect(lines).toHaveLength(3);

    logSpy.mockClear();
    printTaskSearchHits([]);
    expect(logSpy.mock.calls[0][0]).toBe('No tasks found.');
  });

  it('board HTML carries the search input', () => {
    const html = renderBoardHtml('test-project');
    expect(html).toContain('id="taskSearch"');
    expect(html).toContain('/tasks');
  });
});
