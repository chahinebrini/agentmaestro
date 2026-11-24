import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createTask, listTasks, getTask, updateTask,
  claimTask, doneTask, reviewTask, cancelTask, reopenTask, deleteTask, recordExternalTask, dispatchTask,
} from '../src/core/services/taskService.js';
import { init } from './helpers/init.js';
import { Index } from '../src/core/index.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { getNextId } from '../src/core/counter.js';
import { taskShow } from '../src/cli/commands/task.js';

describe('taskService', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-task-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('creates a task', () => {
    const task = createTask(cwd, { title: 'Test', role: 'implementer' });
    expect(task.id).toBe('TSK-0001');
    expect(task.title).toBe('Test');
    expect(task.status).toBe('open');
  });

  it('deduplicates imported tasks by externalRef and indexes the reference', () => {
    init(cwd, { projectName: 'external-ref-test', yes: true });
    const options = {
      title: 'EXT-0042 Bug: synthetic issue',
      description: 'Synthetic test content only.',
      assignedTo: 'claude',
      origin: 'external' as const,
      externalRef: 'tracker:EXT-0042:fake-id',
    };
    const first = createTask(cwd, options);
    expect(first).toMatchObject({ externalRef: options.externalRef, assignedTo: 'claude', origin: 'external' });
    expect(listTasks(cwd)[0].externalRef).toBe(options.externalRef);
    expect(() => createTask(cwd, options)).toThrow(/externalRef already exists/);
    expect(listTasks(cwd)).toHaveLength(1);
  });

  it('still reads tasks whose origin was written by a removed module', () => {
    const task = createTask(cwd, { title: 'Legacy', origin: 'ticket' });
    expect(getTask(cwd, task.id).task.origin).toBe('ticket');
  });

  it('rejects assigning another task\'s externalRef before changing the task', () => {
    const first = createTask(cwd, { title: 'First', externalRef: 'tracker:first' });
    const second = createTask(cwd, { title: 'Second' });
    expect(() => updateTask(cwd, second.id, { externalRef: first.externalRef })).toThrow(/externalRef already exists/);
    expect(getTask(cwd, second.id).task.externalRef).toBeUndefined();
  });

  it('shows externalRef in task show output', () => {
    const task = createTask(cwd, { title: 'Imported task', externalRef: 'tracker:EXT-0042:synthetic-id' });
    const output: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((value?: unknown) => output.push(String(value ?? '')));
    try {
      taskShow(cwd, task.id);
    } finally {
      log.mockRestore();
    }
    expect(output.join('\n')).toContain('External ref: tracker:EXT-0042:synthetic-id');
  });

  it('never overwrites an existing task when the counter repeats an id', () => {
    const first = createTask(cwd, { title: 'Original', role: 'implementer' });
    writeFileSync(join(cwd, '.agentmaestro', '.counter.json'), JSON.stringify({ task: 0 }));
    expect(() => createTask(cwd, { title: 'Collision', role: 'implementer' })).toThrow(/EEXIST|already exists/);
    expect(getTask(cwd, first.id).task.title).toBe('Original');
  });

  it('recovers a stale counter lock instead of hanging forever', () => {
    const lock = join(cwd, '.agentmaestro', '.counter.json.lock');
    mkdirSync(join(cwd, '.agentmaestro'), { recursive: true });
    mkdirSync(lock);
    const stale = new Date(Date.now() - 10_000);
    utimesSync(lock, stale, stale);

    expect(getNextId(cwd, 'task')).toBe('TSK-0001');
  });

  it('lists tasks', () => {
    createTask(cwd, { title: 'A', role: 'implementer' });
    expect(listTasks(cwd)).toHaveLength(1);
  });

  it('claims and completes a task', () => {
    const task = createTask(cwd, { title: 'B', role: 'implementer' });
    const claimed = claimTask(cwd, task.id, 'codex');
    expect(claimed.status).toBe('in_progress');
    expect(claimed.assignedTo).toBe('codex');
    expect(claimed.claimedBy).toBe('codex');
    expect(listTasks(cwd, { status: 'in_progress' })[0]).toMatchObject({ assignedTo: 'codex', claimedBy: 'codex' });
    reviewTask(cwd, task.id);
    const done = doneTask(cwd, task.id);
    expect(done.status).toBe('done');
    expect(done.claimedBy).toBe('codex');
  });

  it('transitions a task to review', () => {
    const task = createTask(cwd, { title: 'C', role: 'implementer' });
    claimTask(cwd, task.id, 'codex');
    const inReview = reviewTask(cwd, task.id);
    expect(inReview.status).toBe('review');
    // Verify index is updated
    const listed = listTasks(cwd, { status: 'review' });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(task.id);
  });

  it('records an explicit reviewer separately from the assignee', () => {
    const task = createTask(cwd, { title: 'Review me', role: 'implementer', assignedTo: 'codex' });
    claimTask(cwd, task.id, 'codex');
    const inReview = reviewTask(cwd, task.id, 'claude');
    expect(inReview.status).toBe('review');
    expect(inReview.assignedTo).toBe('codex');
    expect(inReview.reviewer).toBe('claude');

    const listed = listTasks(cwd, { status: 'review' });
    expect(listed[0].assignedTo).toBe('codex');
    expect(listed[0].reviewer).toBe('claude');
  });

  it('uses the preferred reviewer when reviewTask is called without one', () => {
    init(cwd, { projectName: 'reviewer-test', yes: true });
    const task = createTask(cwd, { title: 'Review default', role: 'implementer', assignedTo: 'codex' });
    claimTask(cwd, task.id, 'codex');
    const inReview = reviewTask(cwd, task.id);
    expect(inReview.reviewer).toBe('claude');
  });

  it('cancels a task', () => {
    const task = createTask(cwd, { title: 'D', role: 'implementer' });
    const cancelled = cancelTask(cwd, task.id);
    expect(cancelled.status).toBe('cancelled');
    const listed = listTasks(cwd, { status: 'cancelled' });
    expect(listed).toHaveLength(1);
  });

  it('reopens a task (any status → open)', () => {
    const task = createTask(cwd, { title: 'E', role: 'implementer', assignedTo: 'kimi' });
    claimTask(cwd, task.id, 'kimi');
    reviewTask(cwd, task.id);
    const reopened = reopenTask(cwd, task.id);
    expect(reopened.status).toBe('open');
    expect(reopened.assignedTo).toBe('kimi');
    expect(reopened.claimedBy).toBeUndefined();
    const listed = listTasks(cwd, { status: 'open' });
    expect(listed).toHaveLength(1);
  });

  it('getTask reads back the correct task', () => {
    const task = createTask(cwd, { title: 'F', role: 'architect' });
    const { task: read } = getTask(cwd, task.id);
    expect(read.title).toBe('F');
    expect(read.role).toBe('architect');
  });

  it('deletes a task: gone from the list, file, and search index', () => {
    const keep = createTask(cwd, { title: 'keep me', role: 'implementer' });
    const ghost = createTask(cwd, { title: 'ghost purge me', role: 'implementer' });
    expect(listTasks(cwd)).toHaveLength(2);

    const res = deleteTask(cwd, ghost.id);
    expect(res.id).toBe(ghost.id);

    // Removed from the index list…
    const remaining = listTasks(cwd);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(keep.id);

    // …its markdown file is gone (getTask throws)…
    expect(() => getTask(cwd, ghost.id)).toThrow();

    // …and it no longer surfaces in the FTS search index.
    const index = new Index(cwd);
    const hits = index.search('purge').map((h) => h.id);
    index.close();
    expect(hits).not.toContain(ghost.id);
  });

  it('deleteTask is idempotent (deleting a missing task does not throw)', () => {
    expect(() => deleteTask(cwd, 'TSK-9999')).not.toThrow();
  });

  it('dispatches a session-less agent explicitly', () => {
    init(cwd, { projectName: 'dispatch-test', yes: true });
    const config = loadConfig(cwd);
    config.agents = { ...(config.agents ?? {}), 'backend-agent': { role: 'implementer', dispatch: 'architect' } };
    saveConfig(cwd, config);
    const task = createTask(cwd, { title: 'Backend', assignedTo: 'backend-agent' });
    expect(dispatchTask(cwd, task.id, 'backend-agent')).toMatchObject({
      status: 'in_progress', assignedTo: 'backend-agent', claimedBy: 'backend-agent',
    });
  });

  it('records external work directly as a provenance-marked done task', () => {
    init(cwd, { projectName: 'record-test', yes: true });
    const task = recordExternalTask(cwd, { title: 'Already shipped', doneBy: 'codex' });
    expect(task).toMatchObject({ status: 'done', origin: 'external', doneBy: 'codex', claimedBy: 'codex' });
    expect(task.recordedAt).toBeTruthy();
    expect(getTask(cwd, task.id).body).toContain('Recorded afterwards');
  });
});
