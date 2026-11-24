import { input, select } from '@inquirer/prompts';
import { createTask, recordExternalTask, dispatchTask, listTasks, getTask, claimTask, doneTask, reviewTask, reopenTask, assignTask, describeTask, searchTasks, type TaskSearchFilters, type TaskSearchHit } from '../../core/services/taskService.js';
import { appendTaskLog } from '../../core/services/taskLogService.js';
import type { Task } from '../../core/schema.js';

/** Compact one-line-per-hit output for `task search` — shared by the local and the remote path. */
export function printTaskSearchHits(hits: TaskSearchHit[]): void {
  if (hits.length === 0) {
    console.log('No tasks found.');
    return;
  }
  for (const h of hits) {
    console.log(`${h.id} [${h.status ?? '-'}] (${h.role ?? 'unassigned'}) <${h.priority ?? '-'}> ${h.title}`);
    // Context line only when the hit is NOT in the title — one line, not the paragraph.
    if (!h.titleHit && h.snippet) {
      console.log(`  ↳ ${h.snippet.replace(/\s+/g, ' ').trim()}`);
    }
  }
}

export function taskSearch(cwd: string, query: string, filters: TaskSearchFilters = {}): void {
  printTaskSearchHits(searchTasks(cwd, query, filters));
}

export async function taskCreate(cwd: string, options: Partial<Task> = {}): Promise<void> {
  const title = options.title ?? await input({ message: 'Task title:' });
  const role = options.role ?? await select({
    message: 'Role:',
    choices: [
      { name: 'architect', value: 'architect' },
      { name: 'implementer', value: 'implementer' },
      { name: 'reviewer', value: 'reviewer' },
      { name: 'tester', value: 'tester' },
    ],
  });
  const priority = options.priority ?? 'medium';

  const task = createTask(cwd, { ...options, title, role, priority });
  console.log(`AgentMaestro: Task created   ${task.id}  ${task.title}`);
}

export function taskDescribe(cwd: string, id: string, options: Partial<Task>): void {
  describeTask(cwd, id, options);
  console.log(`AgentMaestro: Task described ${id}`);
}

export function taskList(cwd: string, filters?: { status?: string; role?: string }): void {
  const tasks = listTasks(cwd, filters);
  if (tasks.length === 0) {
    console.log('No tasks found.');
    return;
  }
  for (const t of tasks) {
    console.log(`${t.id} [${t.status}] (${t.role ?? 'unassigned'}) ${t.title}`);
  }
}

export function taskShow(cwd: string, id: string): void {
  const { task, body } = getTask(cwd, id);
  console.log(`# ${task.title}`);
  console.log(`Status: ${task.status} | Role: ${task.role ?? '-'} | Priority: ${task.priority}`);
  if (task.externalRef) console.log(`External ref: ${task.externalRef}`);
  console.log('\n' + body);
}

export function taskClaim(cwd: string, id: string, agentName: string): void {
  claimTask(cwd, id, agentName);
  console.log(`AgentMaestro: Task claimed   ${id}  by ${agentName}`);
}
export function taskDispatch(cwd: string, id: string, agentName: string): void {
  dispatchTask(cwd, id, agentName);
  console.log(`AgentMaestro: Architect started ${agentName} for ${id}`);
}
export function taskRecord(cwd: string, options: { title: string; doneBy: string; description?: string; role?: Task['role']; priority?: Task['priority'] }): void {
  const task = recordExternalTask(cwd, options);
  console.log(`AgentMaestro: External work recorded ${task.id} by ${task.doneBy}`);
}

export function taskDone(
  cwd: string,
  id: string,
  meta?: { tokens?: number; duration?: number; by?: string },
): void {
  doneTask(cwd, id, {
    doneBy: meta?.by,
    doneTokens: meta?.tokens,
    doneDuration: meta?.duration,
  });
  console.log(`AgentMaestro: Task done      ${id}`);
}

export function taskReview(cwd: string, id: string): void {
  reviewTask(cwd, id);
  console.log(`AgentMaestro: Task review    ${id}  (awaiting architect review)`);
}

export function taskReopen(cwd: string, id: string, feedback?: string): void {
  reopenTask(cwd, id, feedback ? { text: feedback } : undefined);
  console.log(`AgentMaestro: Task reopened  ${id}${feedback ? ' (feedback attached)' : ' — WITHOUT feedback: the task stays unclaimable until a handoff for it exists'}`);
}

export function taskAssign(cwd: string, id: string, agentName: string): void {
  assignTask(cwd, id, agentName);
  console.log(`AgentMaestro: Task assigned  ${id} → ${agentName}`);
}

export function taskLog(
  cwd: string,
  id: string,
  entry: { text: string; agent?: string; level?: string },
): void {
  const rec = appendTaskLog(cwd, id, entry);
  console.log(`AgentMaestro: logged ${id}  ${rec.text}`);
}
