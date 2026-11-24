import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/server/index.js';
import { init } from './helpers/init.js';
import { createTask, getTask, searchTasks } from '../src/core/services/taskService.js';
import { createAsk, getAsk } from '../src/core/services/askService.js';
import { readTaskLog } from '../src/core/services/taskLogService.js';
import { getTaskActivity } from '../src/core/services/activityService.js';
import { latestHubEventSeq } from '../src/server/eventLog.js';

describe('board-only notes', () => {
  let cwd: string;
  let app: ReturnType<typeof buildApp>;
  const headers = { origin: 'http://localhost:80', host: 'localhost:80' };
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-notes-'));
    init(cwd, { projectName: 'notes-test', yes: true });
    createTask(cwd, { title: 'Task' });
    createAsk(cwd, { from: 'codex', question: 'Question?' });
    app = buildApp(cwd);
  });
  afterEach(async () => { await app?.close(); rmSync(cwd, { recursive: true, force: true }); });
  const path = (kind: string) => `/board-notes/${kind}/${kind === 'tasks' ? 'TSK' : 'ASK'}-0001`;

  it.each(['tasks', 'asks'])('persists %s notes across restart, escapes HTML, preserves author/time', async kind => {
    const text = 'JustAThought <script>alert(1)</script>\nSecond line';
    const response = await app.inject({ method: 'POST', url: path(kind), headers, payload: { text } });
    expect(response.statusCode).toBe(200);
    const note = response.json();
    expect(note.author).toBe('Board note (not signed in)');
    expect(Number.isNaN(Date.parse(note.at))).toBe(false);
    expect(note.text).toBe(text);
    await app.close(); app = buildApp(cwd);
    const html = await app.inject({ url: path(kind) });
    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.body).not.toContain('<script>alert(1)</script>');
    expect(html.body).toContain(note.at);
    expect(html.body).toContain(note.author);
    const page = await app.inject({ url: kind === 'tasks' ? '/tasks/TSK-0001' : '/asks/ASK-0001', headers: { accept: 'text/html' } });
    expect(page.body).toContain('data-note-form');
    expect(page.body).toContain('JustAThought');
  });
  it('does not alter entities, logs, activity, search or durable events', async () => {
    const task = getTask(cwd, 'TSK-0001'), ask = getAsk(cwd, 'ASK-0001');
    const log = readTaskLog(cwd, 'TSK-0001'), activity = getTaskActivity(cwd, 'TSK-0001');
    const seq = latestHubEventSeq(cwd);
    for (const kind of ['tasks', 'asks']) expect((await app.inject({ method: 'POST', url: path(kind), headers, payload: { text: 'UNIQUEBOARDTHOUGHT' } })).statusCode).toBe(200);
    expect(getTask(cwd, 'TSK-0001')).toEqual(task);
    expect(getAsk(cwd, 'ASK-0001')).toEqual(ask);
    expect(readTaskLog(cwd, 'TSK-0001')).toEqual(log);
    expect(getTaskActivity(cwd, 'TSK-0001')).toEqual(activity);
    expect(searchTasks(cwd, 'UNIQUEBOARDTHOUGHT')).toEqual([]);
    expect(latestHubEventSeq(cwd)).toBe(seq);
    expect((await app.inject({ url: '/tasks/TSK-0001' })).body).not.toContain('UNIQUEBOARDTHOUGHT');
    expect((await app.inject({ url: '/asks/ASK-0001' })).body).not.toContain('UNIQUEBOARDTHOUGHT');
  });
  it.each([{}, {text:''}, {text:' \n '}, {text:3}, {text:'hi',author:'owner'}, {text:'hi',status:'done'}, [], null])('rejects invalid payload %j', async payload => {
    const response = await app.inject({ method:'POST', url:path('tasks'), headers: {...headers,'content-type':'application/json'}, payload:JSON.stringify(payload) });
    expect(response.statusCode).toBe(400);
  });
  it('enforces UTF-8 bytes and transport body limit', async () => {
    for (const [text, code] of [['é'.repeat(2048),200], ['é'.repeat(2049),413], ['x'.repeat(40000),413]] as const) {
      expect((await app.inject({method:'POST',url:path('tasks'),headers,payload:{text}})).statusCode).toBe(code);
    }
  });
  it.each([undefined, 'null','https://evil.example','http://localhost:81','https://localhost:80'])('rejects origin %s',async origin => {
    expect((await app.inject({method:'POST',url:path('tasks'),headers:{host:headers.host,...(origin ? {origin}: {})},payload:{text:'hello'}})).statusCode).toBe(403);
  });
  it('rejects wrong content type and malformed JSON',async () => {
    expect((await app.inject({method:'POST',url:path('tasks'),headers:{...headers,'content-type':'text/plain'},payload:'hello'})).statusCode).toBe(415);
    expect((await app.inject({method:'POST',url:path('tasks'),headers:{...headers,'content-type':'application/json'},payload:'{'})).statusCode).toBe(400);
  });
  it.each(['/board-notes/tasks/TSK-9999','/board-notes/asks/ASK-9999','/board-notes/tasks/ASK-0001','/board-notes/memory/MEM-0001','/board-notes/tasks/..%2Fsecret'])('rejects unknown or invalid entity %s',async url => {
    expect((await app.inject({method:'POST',url,headers,payload:{text:'hello'}})).statusCode).toBe(404);
    expect((await app.inject({url})).statusCode).toBe(404);
  });
  it('only appends, offers no edit/delete and keeps notes in submission order',async () => {
    for (const text of ['first','second']) await app.inject({method:'POST',url:path('tasks'),headers,payload:{text}});
    const raw = readFileSync(join(cwd,'.agentmaestro/board-notes/tasks/TSK-0001.jsonl'),'utf8');
    expect(raw.trim().split('\n').map(line=>JSON.parse(line).text)).toEqual(['first','second']);
    for(const method of ['PATCH','DELETE'] as const) expect((await app.inject({method,url:path('tasks'),headers})).statusCode).toBe(404);
  });
});
