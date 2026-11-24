import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTask, claimTask, reviewTask, reopenTask, cancelTask, assignTask } from '../src/core/services/taskService.js';
import { createMessage, markMessageDelivered } from '../src/core/services/messageService.js';
import { resolvePending, hasPending } from '../src/core/services/checkinService.js';
import { createAsk, answerAsk } from '../src/core/services/askService.js';

/**
 * The check-in channel.
 *
 * An agent that EXECUTES a task receives no events. These tests cover the only
 * way it still learns that something about ITS work has changed.
 */

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'agentmaestro-checkin-'));

});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function openTaskFor(agent: string, title = 'test task') {
  const task = createTask(cwd, { title: `${agent}: ${title}`, role: 'implementer' });
  assignTask(cwd, task.id, agent);
  return task.id;
}

describe('resolvePending: reopen while work is running', () => {
  it('reports interrupted when the held task was returned', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');
    reviewTask(cwd, id);
    reopenTask(cwd, id);

    const pending = resolvePending(cwd, 'codex', id);

    expect(pending.interrupted).toBeDefined();
    expect(pending.interrupted?.taskId).toBe(id);
    expect(pending.interrupted?.status).toBe('open');
    // The instruction must be unmistakable: the agent must NOT continue and must
    // NOT submit.
    expect(pending.interrupted?.action).toMatch(/STOP:/);
    expect(hasPending(pending)).toBe(true);
  });

  it('reports interrupted when the architect withdraws running work (in_progress → open)', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');

    reopenTask(cwd, id); // withdrawal without going through review

    const pending = resolvePending(cwd, 'codex', id);
    expect(pending.interrupted?.taskId).toBe(id);
    expect(pending.interrupted?.status).toBe('open');
  });

  it('reports interrupted on cancel', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');
    cancelTask(cwd, id);

    const pending = resolvePending(cwd, 'codex', id);
    expect(pending.interrupted?.status).toBe('cancelled');
    expect(pending.interrupted?.reason).toMatch(/cancelled/i);
  });

  it('does NOT report interrupted while the task runs normally', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');

    const pending = resolvePending(cwd, 'codex', id);
    expect(pending.interrupted).toBeUndefined();
    expect(hasPending(pending)).toBe(false);
  });

  it('does not confuse agents: a claim by someone else counts as interrupted', () => {
    const id = openTaskFor('kimi');
    claimTask(cwd, id, 'kimi');

    // codex believes it works on this task, but it does not.
    const pending = resolvePending(cwd, 'codex', id);
    expect(pending.interrupted?.taskId).toBe(id);
  });
});

describe('resolvePending: messages and assignments', () => {
  it('returns unread messages with a preview', () => {
    createMessage(cwd, { from: 'claude', to: 'codex', text: 'Please reverse the order.' });

    const pending = resolvePending(cwd, 'codex');
    expect(pending.unreadCount).toBe(1);
    expect(pending.messages[0]?.from).toBe('claude');
    expect(pending.messages[0]?.preview).toContain('reverse the order');
    expect(pending.note).toMatch(/unanswered/i);
  });

  it('lists open tasks addressed to the agent', () => {
    const id = openTaskFor('codex');
    const pending = resolvePending(cwd, 'codex');
    expect(pending.waitingTasks).toContain(id);
  });

  it('lists submitted tasks that await review', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');
    reviewTask(cwd, id);

    const pending = resolvePending(cwd, 'codex');
    expect(pending.awaitingReview).toContain(id);
  });

  it('stays small when nothing is pending', () => {
    const pending = resolvePending(cwd, 'codex');
    expect(hasPending(pending)).toBe(false);
    expect(pending.note).toBeUndefined();
    expect(JSON.stringify(pending).length).toBeLessThan(200);
  });

  it('limits message previews so the response stays small', () => {
    for (let i = 0; i < 12; i += 1) {
      createMessage(cwd, { from: 'claude', to: 'codex', text: `A message ${i} `.repeat(40) });
    }
    const pending = resolvePending(cwd, 'codex');
    expect(pending.unreadCount).toBe(12);
    expect(pending.messages.length).toBeLessThanOrEqual(3);
    // The response is part of EVERY log call and must not grow without bounds.
    expect(JSON.stringify(pending).length).toBeLessThan(1500);
  });
});

describe('resolvePending: answered questions (ask timeout gap)', () => {
  it('delivers the answer to its own question, even long after the 300s wait', () => {
    const ask = createAsk(cwd, { from: 'kimi', to: 'claude', question: 'Which way?' });
    answerAsk(cwd, ask.id, 'Take option B.', 'claude');

    const pending = resolvePending(cwd, 'kimi');

    // agentmaestro_ask(wait) gives up after 300s; if the architect needs longer, the
    // answer would otherwise NEVER reach the dormant agent.
    expect(pending.answeredAsks.map((a) => a.id)).toContain(ask.id);
    expect(pending.answeredAsks[0]?.answer).toContain('option B');
    expect(pending.note).toMatch(/ANSWERED/);
    expect(hasPending(pending)).toBe(true);
  });

  it('does not show answers to other agents', () => {
    const ask = createAsk(cwd, { from: 'codex', to: 'claude', question: 'X?' });
    answerAsk(cwd, ask.id, 'Y', 'claude');
    expect(resolvePending(cwd, 'kimi').answeredAsks).toHaveLength(0);
  });
});

describe('resolvePending: `delivered` still counts', () => {
  it('keeps showing a delivered but unanswered message', () => {
    const msg = createMessage(cwd, { from: 'claude', to: 'kimi', text: 'Correction: take option A after all.' });
    markMessageDelivered(cwd, msg.id);

    const pending = resolvePending(cwd, 'kimi');

    // `delivered` only means "showed up once". If the check-in filtered for
    // `unread`, an architect's correction would be lost silently.
    expect(pending.unreadCount).toBe(1);
    expect(hasPending(pending)).toBe(true);
  });
});

describe('resolvePending: addressing as in the work loop', () => {
  it('recognises a task by its title prefix, even without assignedTo', () => {
    // The task carries the prefix but no assignedTo; the work loop would claim it
    // immediately, so the session start must report it too.
    const task = createTask(cwd, { title: 'codex: Blocker-Redesign', role: 'implementer' });

    const pending = resolvePending(cwd, 'codex');

    expect(pending.waitingTasks).toContain(task.id);
    expect(hasPending(pending)).toBe(true);
  });

  it('does not claim a task addressed to someone else', () => {
    createTask(cwd, { title: 'kimi: not mine', role: 'implementer' });
    expect(resolvePending(cwd, 'codex').waitingTasks).toHaveLength(0);
  });
});

describe('resolvePending: task already held', () => {
  it('reports the in_progress task held by the agent', () => {
    const id = openTaskFor('codex');
    claimTask(cwd, id, 'codex');

    const pending = resolvePending(cwd, 'codex');

    // The work loop only looks for `open`; without this hint an agent would wait
    // for new work after a restart while its own task sits idle.
    expect(pending.heldTask).toBe(id);
    expect(pending.note).toMatch(/already hold/i);
    expect(hasPending(pending)).toBe(true);
  });

  it('does not report a foreign in_progress task as held', () => {
    const id = openTaskFor('kimi');
    claimTask(cwd, id, 'kimi');
    expect(resolvePending(cwd, 'codex').heldTask).toBeUndefined();
  });
});
