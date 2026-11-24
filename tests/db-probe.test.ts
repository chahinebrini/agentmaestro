import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { probeIndexDb } from '../src/core/index.js';
import { getIndexPath } from '../src/core/paths.js';
import { buildApp, startServer } from '../src/server/index.js';
import { init } from './helpers/init.js';

// a hub that cannot write/read its database must be LOUD — a failed
// start at boot, a 503 on /health — never a silently degraded process that
// launchd/KeepAlive report as healthy (past incident: better-sqlite3 built
// for another NODE_MODULE_VERSION, every DB route 500'd, /health said "ok").
describe('DB self-test', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-dbprobe-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const corruptDb = () => {
    mkdirSync(join(cwd, '.agentmaestro'), { recursive: true });
    writeFileSync(getIndexPath(cwd), 'this is not a sqlite database');
  };

  it('probe passes on a fresh, healthy project directory', () => {
    const result = probeIndexDb(cwd);
    expect(result).toEqual({ ok: true });
  });

  it('probe reports a corrupted database instead of throwing', () => {
    probeIndexDb(cwd); // create a valid DB first…
    corruptDb(); // …then break it on disk
    const result = probeIndexDb(cwd);
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('GET /health answers 503 + status:error when the database is broken', async () => {
    init(cwd, { projectName: 'db-probe-test', yes: true });
    const app = buildApp(cwd);
    try {
      const healthy = await app.inject({ method: 'GET', url: '/health' });
      expect(healthy.statusCode).toBe(200);
      expect(JSON.parse(healthy.payload).db).toEqual({ ok: true });

      corruptDb();
      const broken = await app.inject({ method: 'GET', url: '/health' });
      expect(broken.statusCode).toBe(503);
      const body = JSON.parse(broken.payload);
      expect(body.status).toBe('error');
      expect(body.db.ok).toBe(false);
      expect(body.db.error).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('startServer refuses to start (loud exit, no listen) when the database is broken', async () => {
    corruptDb();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(startServer(cwd, { port: 0 })).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const printed = errorSpy.mock.calls.flat().join(' ');
    expect(printed).toContain('FATAL');
    expect(printed).toContain('pnpm rebuild better-sqlite3');
  });

  it('startServer with a healthy database starts and serves /health 200', async () => {
    init(cwd, { projectName: 'db-probe-test', yes: true });
    const { app, url } = await startServer(cwd, { port: 0 });
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.payload).status).toBe('ok');
    } finally {
      await app.close();
    }
  });
});
