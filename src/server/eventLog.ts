import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { getIndexPath } from '../core/paths.js';
import type { AgentMaestroEvent } from './events.js';

export interface LoggedAgentMaestroEvent extends AgentMaestroEvent {
  seq: number;
}

let cachedPath: string | undefined;
let cachedDb: Database.Database | undefined;

function dbFor(cwd: string): Database.Database {
  const path = getIndexPath(cwd);
  if (cachedDb && cachedPath === path) return cachedDb;
  cachedDb?.close();
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      createdAt TEXT NOT NULL,
      eventJson TEXT NOT NULL
    );
  `);
  cachedPath = path;
  cachedDb = db;
  return db;
}

export function appendHubEvent(cwd: string, event: AgentMaestroEvent): LoggedAgentMaestroEvent {
  const eventJson = JSON.stringify({ ...event, seq: undefined });
  const info = dbFor(cwd)
    .prepare('INSERT INTO hub_events (createdAt, eventJson) VALUES (@createdAt, @eventJson)')
    .run({ createdAt: new Date().toISOString(), eventJson });
  return { ...event, seq: Number(info.lastInsertRowid) };
}

export function listHubEventsAfter(cwd: string, afterSeq: number, limit = 1000): LoggedAgentMaestroEvent[] {
  const rows = dbFor(cwd)
    .prepare('SELECT seq, eventJson FROM hub_events WHERE seq > @afterSeq ORDER BY seq ASC LIMIT @limit')
    .all({ afterSeq, limit }) as Array<{ seq: number; eventJson: string }>;
  const events: LoggedAgentMaestroEvent[] = [];
  for (const row of rows) {
    try {
      events.push({ ...(JSON.parse(row.eventJson) as AgentMaestroEvent), seq: row.seq });
    } catch {
      // Ignore corrupt historical rows; new appends always write valid JSON.
    }
  }
  return events;
}

export function countHubEventsAfter(cwd: string, afterSeq: number): number {
  const row = dbFor(cwd)
    .prepare('SELECT COUNT(*) AS count FROM hub_events WHERE seq > ?')
    .get(afterSeq) as { count: number };
  return row.count;
}

export function latestHubEventSeq(cwd: string): number {
  const row = dbFor(cwd)
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM hub_events')
    .get() as { seq: number };
  return row.seq;
}

export function closeHubEventLogForTests(): void {
  cachedDb?.close();
  cachedDb = undefined;
  cachedPath = undefined;
}
