import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { getIndexPath } from './paths.js';

export interface IndexEntry {
  id: string;
  type: string;
  title: string;
  content: string;
  filePath: string;
  createdAt: string;
  updatedAt: string;
  status?: string;
  role?: string;
  assignedTo?: string;
  claimedBy?: string;
  reviewer?: string;
  tags?: string;
  // Handoff-specific routing fields
  fromRole?: string;
  toRole?: string;
  fromAgent?: string;
  toAgent?: string;
  // Handoff → task link
  taskId?: string;
  // Memory → task links (JSON array string, e.g. '["TSK-0001"]')
  relatedTasks?: string;
  // Time of a reject-reopen (review → open). The auto-claim blocks such tasks
  // until a handoff with createdAt >= reopenedAt exists.
  reopenedAt?: string;
  externalRef?: string;
}

/** One task-search hit: index columns + markup snippet + rank. */
export interface TaskSearchRow {
  id: string;
  title: string;
  externalRef?: string;
  status?: string;
  role?: string;
  assignedTo?: string;
  filePath: string;
  /** true when the query matched the title (title column of the FTS index). */
  titleHit: boolean;
  /** Content-column context around the hit, «» markers, '…' truncation. */
  snippet: string;
  /** bm25 relevance — lower is better; rows come back ordered by this. */
  score: number;
}

export class Index {
  private db: Database.Database;

  constructor(cwd: string) {
    const path = getIndexPath(cwd);
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        filePath TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        status TEXT,
        role TEXT,
        assignedTo TEXT,
        claimedBy TEXT,
        reviewer TEXT,
        tags TEXT,
        fromRole TEXT,
        toRole TEXT,
        fromAgent TEXT,
        toAgent TEXT,
        taskId TEXT,
        relatedTasks TEXT,
        reopenedAt TEXT,
        externalRef TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(id, title, content);
    `);

    // Migration: add columns to existing DBs that pre-date this schema.
    const existingCols = new Set(
      (this.db.pragma('table_info(entities)') as Array<{ name: string }>).map((r) => r.name),
    );
    for (const col of ['claimedBy', 'reviewer', 'fromRole', 'toRole', 'fromAgent', 'toAgent', 'taskId', 'relatedTasks', 'reopenedAt', 'externalRef']) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE entities ADD COLUMN ${col} TEXT`);
      }
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS entities_task_external_ref_unique ON entities(externalRef) WHERE type = 'task' AND externalRef IS NOT NULL");
  }

  /**
   * Upsert an entity into the index. Pass `{ fts: false }` to keep it out of the
   * full-text search table (e.g. Asks — transient decision-routing questions
   * that shouldn't pollute `memory search`); it still lives in the `entities`
   * table so it can be listed/filtered by type.
   */
  upsert(entry: IndexEntry, opts: { fts?: boolean } = {}): void {
    const { fts = true } = opts;
    const params = {
      status: null,
      role: null,
      assignedTo: null,
      claimedBy: null,
      reviewer: null,
      tags: null,
      fromRole: null,
      toRole: null,
      fromAgent: null,
      toAgent: null,
      taskId: null,
      relatedTasks: null,
      reopenedAt: null,
      externalRef: null,
      ...entry,
    };

    const insert = this.db.prepare(`
      INSERT INTO entities (id, type, title, content, filePath, createdAt, updatedAt, status, role, assignedTo, claimedBy, reviewer, tags, fromRole, toRole, fromAgent, toAgent, taskId, relatedTasks, reopenedAt, externalRef)
      VALUES (@id, @type, @title, @content, @filePath, @createdAt, @updatedAt, @status, @role, @assignedTo, @claimedBy, @reviewer, @tags, @fromRole, @toRole, @fromAgent, @toAgent, @taskId, @relatedTasks, @reopenedAt, @externalRef)
      ON CONFLICT(id) DO UPDATE SET
        type=@type, title=@title, content=@content, filePath=@filePath,
        createdAt=@createdAt, updatedAt=@updatedAt, status=@status, role=@role,
        assignedTo=@assignedTo, claimedBy=@claimedBy, reviewer=@reviewer, tags=@tags,
        fromRole=@fromRole, toRole=@toRole, fromAgent=@fromAgent, toAgent=@toAgent,
        taskId=@taskId, relatedTasks=@relatedTasks, reopenedAt=@reopenedAt, externalRef=@externalRef
    `);
    insert.run(params);

    if (fts) {
      // The FTS5 `search` table has no UNIQUE key on `id` (it's a plain indexed
      // column), so `INSERT OR REPLACE` would NOT replace — it would append a new
      // row on every update, and the search JOIN would then return the same id
      // multiple times. Delete-then-insert keeps exactly one FTS row per id.
      this.db.prepare('DELETE FROM search WHERE id = @id').run({ id: params.id });
      this.db.prepare('INSERT INTO search (id, title, content) VALUES (@id, @title, @content)').run(params);
    }
  }

  findTaskByExternalRef(externalRef: string): IndexEntry | undefined {
    return this.db.prepare("SELECT * FROM entities WHERE type = 'task' AND externalRef = @externalRef LIMIT 1")
      .get({ externalRef }) as IndexEntry | undefined;
  }

  /** Permanently drop an entity from both the entities table and the FTS index. */
  remove(id: string): void {
    this.db.prepare('DELETE FROM entities WHERE id = @id').run({ id });
    this.db.prepare('DELETE FROM search WHERE id = @id').run({ id });
  }

  search(query: string): Array<{ id: string; type: string; title: string }> {
    const ftsQuery = toFts5Phrase(query);
    if (!ftsQuery) return [];
    const stmt = this.db.prepare(`
      SELECT e.id, e.type, e.title
      FROM search s
      JOIN entities e ON s.id = e.id
      WHERE search MATCH @query
      ORDER BY rank
    `);
    return stmt.all({ query: ftsQuery }) as Array<{ id: string; type: string; title: string }>;
  }

  /**
   * Task-only full-text search over title AND description. Returns
   * relevance-ordered rows with a marked-up context snippet from the content
   * column («…» around the hit) and a title-hit flag, so callers can print a
   * compact one-line result plus the description context only when needed.
   * Status/role/assignedTo filter in SQL; priority is NOT an index column and
   * must be applied by the caller (taskService reads it per hit).
   */
  searchTaskRows(
    query: string,
    filters: { status?: string; role?: string; assignedTo?: string } = {},
  ): TaskSearchRow[] {
    const ftsQuery = toFts5AndQuery(query);
    if (!ftsQuery) return [];
    let sql = `
      SELECT e.id, e.title, e.externalRef, e.status, e.role, e.assignedTo, e.filePath,
             highlight(search, 1, '«', '»') AS titleHi,
             snippet(search, 2, '«', '»', '…', 14) AS snippet,
             bm25(search, 1.0, 10.0, 1.0) AS score
      FROM search
      JOIN entities e ON e.id = search.id
      WHERE search MATCH @query AND e.type = 'task'
    `;
    const params: Record<string, string> = { query: ftsQuery };
    if (filters.status) {
      sql += ' AND e.status = @status';
      params.status = filters.status;
    }
    if (filters.role) {
      sql += ' AND e.role = @role';
      params.role = filters.role;
    }
    if (filters.assignedTo) {
      sql += ' AND e.assignedTo = @assignedTo';
      params.assignedTo = filters.assignedTo;
    }
    sql += ' ORDER BY score'; // bm25: lower = more relevant
    const rows = this.db.prepare(sql).all(params) as Array<TaskSearchRow & { titleHi: string }>;
    return rows.map(({ titleHi, ...row }) => ({ ...row, titleHit: titleHi.includes('«') }));
  }

  list(type?: string, filters?: { status?: string; role?: string; assignedTo?: string }): IndexEntry[] {
    let sql = 'SELECT * FROM entities WHERE 1=1';
    const params: Record<string, string> = {};

    if (type) {
      sql += ' AND type = @type';
      params.type = type;
    }
    if (filters?.status) {
      sql += ' AND status = @status';
      params.status = filters.status;
    }
    if (filters?.role) {
      sql += ' AND role = @role';
      params.role = filters.role;
    }
    if (filters?.assignedTo) {
      sql += ' AND assignedTo = @assignedTo';
      params.assignedTo = filters.assignedTo;
    }

    sql += ' ORDER BY createdAt DESC';

    const stmt = this.db.prepare(sql);
    return stmt.all(params) as IndexEntry[];
  }

  /** Returns all handoff entries whose taskId matches the given task ID. */
  listHandoffsByTask(taskId: string): IndexEntry[] {
    const stmt = this.db.prepare(
      "SELECT * FROM entities WHERE type = 'handoff' AND taskId = @taskId ORDER BY createdAt ASC",
    );
    return stmt.all({ taskId }) as IndexEntry[];
  }

  /**
   * Returns all memory entries whose relatedTasks JSON array contains the given
   * task ID. Uses a LIKE search on the serialised JSON string — safe because
   * task IDs follow the form TSK-NNNN and cannot be substrings of each other.
   */
  listMemoryByTask(taskId: string): IndexEntry[] {
    const stmt = this.db.prepare(
      "SELECT * FROM entities WHERE type = 'memory' AND relatedTasks LIKE @pattern ORDER BY createdAt ASC",
    );
    return stmt.all({ pattern: `%${taskId}%` }) as IndexEntry[];
  }

  close(): void {
    this.db.close();
  }

  /**
   * Write+read roundtrip that proves the database is actually workable, not
   * merely openable. A past incident showed the difference: a better-sqlite3
   * build against the wrong NODE_MODULE_VERSION let the hub listen on HTTP while
   * every DB-backed route 500'd. A real write and read-back surfaces that class
   * of failure immediately instead of at the first agent request.
   */
  probe(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS _probe (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const value = `probe-${Date.now()}-${Math.random()}`;
    this.db
      .prepare('INSERT INTO _probe (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('selftest', value);
    const row = this.db.prepare('SELECT value FROM _probe WHERE key = ?').get('selftest') as
      | { value: string }
      | undefined;
    if (row?.value !== value) {
      throw new Error('DB self-test failed: read-back did not match the written value');
    }
  }
}

export interface DbProbeResult {
  ok: boolean;
  error?: string;
}

/**
 * Open the project index and run the write+read probe. Never throws — the
 * caller decides whether a broken DB is fatal (server startup) or a degraded
 * report (GET /health).
 */
export function probeIndexDb(cwd: string): DbProbeResult {
  let index: Index | undefined;
  try {
    index = new Index(cwd);
    index.probe();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      index?.close();
    } catch {
      /* ignore close errors on an already-suspect handle */
    }
  }
}

function toFts5Phrase(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return '';
  return `"${trimmed.replace(/"/g, '""')}"`;
}

/**
 * Multi-term AND query for the task search: each whitespace-separated
 * term becomes a quoted phrase, so `cache dns` finds tasks containing both —
 * unlike toFts5Phrase, which would demand the exact verbatim string.
 */
function toFts5AndQuery(query: string): string {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replace(/"/g, '""')}"`);
  return terms.join(' ');
}
