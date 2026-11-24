import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { getEntityDir, getStatusPath } from './paths.js';
import { readEntity, writeEntity, listEntities } from './files.js';
import { StatusSchema } from './schema.js';
import { listAsks } from './services/askService.js';
import { getRoster } from './services/rosterService.js';

export function generateStatus(cwd: string) {
  const taskDir = getEntityDir(cwd, 'tasks');
  const decisionDir = getEntityDir(cwd, 'decisions');
  const handoffDir = getEntityDir(cwd, 'handoffs');

  const activeTasks: string[] = [];
  const blockedTasks: string[] = [];
  const architectDispatchTasks: string[] = [];
  const architectAgents = new Set(
    getRoster(cwd).filter((agent) => agent.dispatch === 'architect').map((agent) => agent.name),
  );

  if (existsSync(taskDir)) {
    for (const file of listEntities(taskDir)) {
      const { frontmatter } = readEntity(file);
      if (frontmatter.status === 'open' || frontmatter.status === 'in_progress') {
        activeTasks.push(String(frontmatter.id));
        if (frontmatter.status === 'open' && architectAgents.has(String(frontmatter.assignedTo ?? ''))) {
          architectDispatchTasks.push(String(frontmatter.id));
        }
      } else if (frontmatter.status === 'review') {
        blockedTasks.push(String(frontmatter.id));
      }
    }
  }

  const recentDecisions = recentIds(decisionDir, 5);
  const recentHandoffs = recentIds(handoffDir, 5);
  const pending = listAsks(cwd, { status: 'pending' });
  const now = Date.now();
  const oldestAskAgeSec = pending.length
    ? Math.max(0, Math.round((now - Math.min(...pending.map((a) => Date.parse(a.createdAt)))) / 1000))
    : undefined;
  const askSummary = pending.length
    ? ` Pending asks: ${pending.length} (${pending.map((a) => a.id).join(', ')}); oldest open for ${formatAge(oldestAskAgeSec!)} — architect action required.`
    : ' Pending asks: 0.';

  const status = StatusSchema.parse({
    generatedAt: new Date().toISOString(),
    activeTasks,
    blockedTasks,
    pendingAsks: pending.map((a) => a.id),
    architectActions: {
      reviews: blockedTasks,
      asks: pending.map((a) => a.id),
      dispatches: architectDispatchTasks,
    },
    oldestAskAgeSec,
    recentDecisions,
    recentHandoffs,
    summary: `Active tasks: ${activeTasks.length}. Review/blocked: ${blockedTasks.length}.${askSummary}`,
  });

  const statusPath = getStatusPath(cwd);
  mkdirSync(join(cwd, '.agentmaestro', 'status'), { recursive: true });
  writeEntity(statusPath, status, [
    '# Project Status',
    '',
    status.summary,
    '',
    '## Architect action required',
    '',
    `- Reviews: ${formatIds(blockedTasks)}`,
    `- Open asks: ${formatIds(pending.map((a) => a.id))}`,
    `- Start architect-dispatch agents for: ${formatIds(architectDispatchTasks)}`,
  ].join('\n'));

  return status;
}

function formatIds(ids: string[]): string {
  return ids.length ? ids.join(', ') : 'none';
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function recentIds(dir: string, limit: number): string[] {
  return listEntities(dir)
    .map((f) => ({ file: f, ...readEntity(f) }))
    .sort((a, b) => String(b.frontmatter.createdAt).localeCompare(String(a.frontmatter.createdAt)))
    .slice(0, limit)
    .map((entry) => String(entry.frontmatter.id));
}
