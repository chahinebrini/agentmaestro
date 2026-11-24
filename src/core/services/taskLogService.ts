import { join } from 'path';
import { appendFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { getEntityDir } from '../paths.js';

/** One streamed progress line for a task's live console. */
export interface TaskLogEntry {
  ts: string;
  agent?: string;
  level?: string;
  text: string;
}

/** Log lives next to the task's markdown: `.agentmaestro/tasks/TSK-XXXX.log` (JSONL). */
function logPath(cwd: string, id: string): string {
  const dir = getEntityDir(cwd, 'tasks');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${id}.log`);
}

/** Append one progress line to a task's log. Returns the stored entry. */
export function appendTaskLog(
  cwd: string,
  id: string,
  entry: { text: string; agent?: string; level?: string; ts?: string },
): TaskLogEntry {
  if (!id) throw new Error('Task ID is required');
  const text = String(entry.text ?? '');
  if (!text.trim()) throw new Error('log text is required');
  const rec: TaskLogEntry = {
    ts: entry.ts || new Date().toISOString(),
    agent: entry.agent,
    level: entry.level || 'info',
    text,
  };
  appendFileSync(logPath(cwd, id), JSON.stringify(rec) + '\n');
  return rec;
}

/** Read a task's log (most recent `limit` lines). Empty array if none yet. */
export function readTaskLog(cwd: string, id: string, limit = 500): TaskLogEntry[] {
  if (!id) throw new Error('Task ID is required');
  const p = logPath(cwd, id);
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean).slice(-limit);
  const out: TaskLogEntry[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as TaskLogEntry);
    } catch {
      // Tolerate a torn/partial final line rather than failing the whole read.
    }
  }
  return out;
}
