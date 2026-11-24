/**
 * Regression tests for single-claim semantics in the work loop.
 *
 * Bug: after the auto-wake, an agent's waiting work
 * loop claimed EVERY task assigned to it in parallel (codex held two
 * at once) — the board lied about who works on what.
 *
 * Expected:
 *   (a) several assigned tasks ⇒ the loop claims exactly ONE (highest
 *       priority, oldest createdAt breaks ties); the rest stays open.
 *   (b) the next auto-claim happens as soon as the active task reaches
 *       review (the claim ends at review, not at done).
 *   (c) server-side guard: a claim while holding an in_progress task → error
 *       (architect exempt, no --force for agents).
 *   (d) the auto-wake suite keeps passing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { init } from './helpers/init.js';
import { workAgent } from '../src/cli/commands/work.js';
import { startServer } from '../src/server/index.js';
import { createTask, claimTask, getTask, reviewTask } from '../src/core/services/taskService.js';
import type { Task } from '../src/core/schema.js';

const AGENT = 'kimi';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function createAndAssign(serverUrl: string, title: string, priority: string): Promise<string> {
  const res = await fetch(`${serverUrl}/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, role: 'implementer', priority }),
  });
  const task = (await res.json()) as Task;
  await fetch(`${serverUrl}/tasks/${task.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assignedTo: AGENT }),
  });
  return task.id;
}

async function taskViaApi(serverUrl: string, id: string): Promise<Task> {
  const res = (await fetch(`${serverUrl}/tasks/${id}`).then((r) => r.json())) as { task: Task };
  return res.task;
}

async function claimViaApi(serverUrl: string, id: string, agent: string): Promise<Response> {
  return fetch(`${serverUrl}/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress', assignedTo: agent }),
  });
}

describe('single-claim semantics', () => {
  let cwd: string;
  let server: Awaited<ReturnType<typeof startServer>>;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-single-claim-'));
    init(cwd, { projectName: 'single-claim-test', yes: true });
    server = await startServer(cwd, { host: '127.0.0.1', port: 0 });
  });

  afterEach(async () => {
    await server.app.close().catch(() => undefined);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('(a) claims exactly ONE of several assigned tasks — highest priority first', async () => {
    const low = await createAndAssign(server.url, 'kimi: low prio', 'low');
    await sleep(10);
    const high = await createAndAssign(server.url, 'kimi: high prio', 'high');

    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });

    const highTask = await taskViaApi(server.url, high);
    expect(highTask.status).toBe('in_progress');
    expect(highTask.assignedTo).toBe(AGENT);

    // The other task must stay open — no parallel claim.
    const lowTask = await taskViaApi(server.url, low);
    expect(lowTask.status).toBe('open');
    expect(lowTask.assignedTo).toBe(AGENT);

    // A second work run while busy claims nothing (single-claim), it just waits.
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 1 });
    expect((await taskViaApi(server.url, low)).status).toBe('open');
  }, 10_000);

  it('(a2) breaks priority ties by oldest createdAt', async () => {
    const older = await createAndAssign(server.url, 'kimi: older medium', 'medium');
    await sleep(10);
    const newer = await createAndAssign(server.url, 'kimi: newer medium', 'medium');

    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });

    expect((await taskViaApi(server.url, older)).status).toBe('in_progress');
    expect((await taskViaApi(server.url, newer)).status).toBe('open');
  }, 10_000);

  /**
   * `review` no longer binds the agent. Once the work is with the architect the
   * agent may take the next task; only a second concurrent `in_progress` task
   * stays forbidden.
   */
  it('(b) claims the next task as soon as the first is in review', async () => {
    const first = await createAndAssign(server.url, 'kimi: first', 'high');
    await sleep(10);
    const second = await createAndAssign(server.url, 'kimi: second', 'medium');

    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });
    expect((await taskViaApi(server.url, first)).status).toBe('in_progress');
    expect((await taskViaApi(server.url, second)).status).toBe('open');

    const patch = (id: string, body: Record<string, unknown>) =>
      fetch(`${server.url}/tasks/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Submitted: the claim ends, the agent is free immediately.
    await patch(first, { status: 'review' });
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });
    const firstAfter = await taskViaApi(server.url, first);
    expect(firstAfter.status).toBe('review');
    expect((await taskViaApi(server.url, second)).status).toBe('in_progress');

    // A THIRD claim while one is in_progress is still forbidden.
    const third = await createAndAssign(server.url, 'kimi: third', 'medium');
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 1 });
    expect((await taskViaApi(server.url, third)).status).toBe('open');
  }, 14_000);

  /**
   * If a review is rejected WHILE the agent holds another in_progress task, the
   * reopened task is assigned to it again but NOT claimed automatically. It waits
   * open/addressed until the agent is free. There is never a second in_progress
   * claim, and the rejection is not lost.
   */
  it('(b2) reopen while the agent is busy: assigned, not claimed, picked up once free', async () => {
    const first = await createAndAssign(server.url, 'kimi: first', 'high');
    await sleep(10);
    const second = await createAndAssign(server.url, 'kimi: second', 'medium');

    const patch = (id: string, body: Record<string, unknown>) =>
      fetch(`${server.url}/tasks/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });
    expect((await taskViaApi(server.url, first)).status).toBe('in_progress');

    // Submit → free → next task.
    await patch(first, { status: 'review' });
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });
    expect((await taskViaApi(server.url, second)).status).toBe('in_progress');

    // The architect rejects the FIRST while the agent works on the second, WITH
    // feedback in the same call. The reopened task must NOT be claimed now
    // (otherwise: two in_progress).
    await patch(first, { status: 'open', feedback: 'Rework: reasons in the handoff.' });
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 1 });
    const reopened = await taskViaApi(server.url, first);
    expect(reopened.status).toBe('open');
    expect(reopened.assignedTo).toBe(AGENT);
    expect(reopened.claimedBy ?? null).toBeNull();

    // Once the agent is free (second one submitted) it picks up the rejected work;
    // the rejection is not lost.
    await patch(second, { status: 'review' });
    await workAgent({ serverUrl: server.url, projectCwd: cwd, agent: AGENT, role: 'implementer', timeoutSec: 2 });
    expect((await taskViaApi(server.url, first)).status).toBe('in_progress');
  }, 16_000);

  it('(c) server guard: claim while holding an in_progress task → 400, architect exempt', async () => {
    const t1 = await createAndAssign(server.url, 'kimi: held', 'medium');
    const t2 = await createAndAssign(server.url, 'kimi: blocked', 'medium');

    const ok = await claimViaApi(server.url, t1, AGENT);
    expect(ok.status).toBe(200);

    const blocked = await claimViaApi(server.url, t2, AGENT);
    expect(blocked.status).toBe(400);
    const body = (await blocked.json()) as { error?: string; message?: string };
    expect(JSON.stringify(body)).toContain(t1);
    // The blocked task stays open.
    expect((await taskViaApi(server.url, t2)).status).toBe('open');

    // Architect (default config: claude) may hold several threads.
    const t3 = await createAndAssign(server.url, 'claude: thread one', 'medium');
    const t4 = await createAndAssign(server.url, 'claude: thread two', 'medium');
    expect((await claimViaApi(server.url, t3, 'claude')).status).toBe(200);
    expect((await claimViaApi(server.url, t4, 'claude')).status).toBe(200);
  }, 10_000);

  it('(c2) claimTask unit: guard throws, same-task re-claim stays idempotent', () => {
    const a = createTask(cwd, { title: 'kimi: a', role: 'implementer' });
    const b = createTask(cwd, { title: 'kimi: b', role: 'implementer' });

    claimTask(cwd, a.id, AGENT);
    expect(() => claimTask(cwd, b.id, AGENT)).toThrowError(new RegExp(a.id));
    // Idempotent re-claim of the SAME task is still a no-op.
    expect(() => claimTask(cwd, a.id, AGENT)).not.toThrow();
    // Architect exempt.
    const c = createTask(cwd, { title: 'claude: x', role: 'architect' });
    const d = createTask(cwd, { title: 'claude: y', role: 'architect' });
    claimTask(cwd, c.id, 'claude');
    expect(() => claimTask(cwd, d.id, 'claude')).not.toThrow();

    const { task } = getTask(cwd, b.id);
    expect(task.status).toBe('open');
  });

  it('(c3) claimTask unit: a task in review does NOT bind', () => {
    const a = createTask(cwd, { title: 'kimi: submitted', role: 'implementer' });
    const b = createTask(cwd, { title: 'kimi: next', role: 'implementer' });

    claimTask(cwd, a.id, AGENT);
    reviewTask(cwd, a.id);
    // The claim ended with the submission: claiming succeeds.
    expect(() => claimTask(cwd, b.id, AGENT)).not.toThrow();
    expect(getTask(cwd, b.id).task.status).toBe('in_progress');

    // But still only ONE active task: a second in_progress claim fails even when a
    // review is open as well.
    const c = createTask(cwd, { title: 'kimi: third', role: 'implementer' });
    expect(() => claimTask(cwd, c.id, AGENT)).toThrowError(new RegExp(b.id));
  });
});
