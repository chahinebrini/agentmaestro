/**
 * A reject-reopen must not trigger the auto-claim BEFORE the review feedback
 * exists.
 *
 * With "reopen" AND then a feedback handoff as two separate operations, the
 * auto-claim fired on the reopen event before the handoff existed and the
 * implementer resubmitted IDENTICAL work.
 *
 * (a) `reopen --feedback` creates the handoff atomically with the reopen;
 * (b) the auto-claim (findAddressedOpenTask, tested here through startAgent)
 * blocks a reopened task (reopenedAt set) until a handoff with
 * createdAt >= reopenedAt exists. A withdrawal from in_progress (watchdog/orphan)
 * is exempt: there is no feedback to wait for.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { init } from './helpers/init.js';
import { startAgent } from '../src/cli/commands/start.js';
import {
  createTask, getTask, claimTask, reviewTask, reopenTask,
} from '../src/core/services/taskService.js';
import { createHandoff, listHandoffs } from '../src/core/services/handoffService.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('reopen feedback race', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-reopen-'));
    init(cwd, { projectName: 'reopen-test', yes: true });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Moves a task to review and reopens it from there (reject path). */
  function setupReviewedTask(title = 'Fix the thing') {
    const t = createTask(cwd, { title, role: 'implementer', assignedTo: 'kimi' });
    claimTask(cwd, t.id, 'kimi');
    reviewTask(cwd, t.id);
    return t;
  }

  it('reject-reopen WITHOUT feedback stays unclaimable — the task waits for the architect', async () => {
    const t = setupReviewedTask();
    reopenTask(cwd, t.id);

    const { task } = getTask(cwd, t.id);
    expect(task.status).toBe('open');
    expect(task.reopenedAt).toBeTruthy();

    // The auto-claim must NOT fire.
    await startAgent({ projectCwd: cwd, agent: 'kimi', role: 'implementer' });
    expect(getTask(cwd, t.id).task.status).toBe('open');
  });

  it('reject-reopen WITH --feedback creates the handoff atomically and is claimable at once', async () => {
    const t = setupReviewedTask();
    const reopened = reopenTask(cwd, t.id, { text: 'Rework: the fix falls short.' });

    const hofs = listHandoffs(cwd).filter((h) => h.taskId === t.id);
    expect(hofs).toHaveLength(1);
    // The handoff is guaranteed not to be older than the reopen (>= because of ms resolution).
    expect(String(hofs[0].createdAt) >= String(reopened.reopenedAt)).toBe(true);

    await startAgent({ projectCwd: cwd, agent: 'kimi', role: 'implementer' });
    expect(getTask(cwd, t.id).task.status).toBe('in_progress');
  });

  it('an OLD handoff (pre-reopen) does NOT satisfy the feedback guard', async () => {
    // The original delegation handoff exists BEFORE the reopen. It must not
    // release the claim, otherwise the guard would be void.
    const t = createTask(cwd, { title: 'Delegated work', role: 'implementer', assignedTo: 'kimi' });
    createHandoff(cwd, {
      fromRole: 'architect', toRole: 'implementer', toAgent: 'kimi',
      taskId: t.id, summary: 'Original delegation',
    });
    await sleep(5); // ms resolution: the reopen must be measurably AFTER the handoff
    claimTask(cwd, t.id, 'kimi');
    reviewTask(cwd, t.id);
    reopenTask(cwd, t.id);

    await startAgent({ projectCwd: cwd, agent: 'kimi', role: 'implementer' });
    expect(getTask(cwd, t.id).task.status).toBe('open');

    // Only a handoff NEWER than the reopen releases the task (the old order
    // "reopen, then handoff" still works: the claim waits for the handoff).
    await sleep(5);
    createHandoff(cwd, {
      fromRole: 'architect', toRole: 'implementer', toAgent: 'kimi',
      taskId: t.id, summary: 'Rework: here is the feedback',
    });
    await startAgent({ projectCwd: cwd, agent: 'kimi', role: 'implementer' });
    expect(getTask(cwd, t.id).task.status).toBe('in_progress');
  });

  it('in_progress → open (watchdog/orphan withdrawal) needs no feedback and stays claimable', async () => {
    const t = createTask(cwd, { title: 'Stuck work', role: 'implementer', assignedTo: 'kimi' });
    claimTask(cwd, t.id, 'kimi');
    const reopened = reopenTask(cwd, t.id); // NO review step in between

    expect(reopened.status).toBe('open');
    expect(reopened.reopenedAt).toBeUndefined();

    await startAgent({ projectCwd: cwd, agent: 'kimi', role: 'implementer' });
    expect(getTask(cwd, t.id).task.status).toBe('in_progress');
  });
});
