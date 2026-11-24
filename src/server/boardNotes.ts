import type { FastifyInstance } from 'fastify';
import { isRemoteRequest } from './remoteAuth.js';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentMaestroDir } from '../core/paths.js';
import { getTask } from '../core/services/taskService.js';
import { getAsk } from '../core/services/askService.js';
import { escapeHtml } from './ui-shared.js';

type NoteKind = 'tasks' | 'asks';
interface BoardNote { text: string; author: string; at: string }
const AUTHOR = 'Board note (not signed in)';

function entityExists(cwd: string, kind: string, id: string): kind is NoteKind {
  if (!(kind === 'tasks' && /^TSK-\d+$/.test(id)) && !(kind === 'asks' && /^ASK-\d+$/.test(id))) return false;
  try {
    if (kind === 'tasks') getTask(cwd, id); else getAsk(cwd, id);
    return true;
  } catch { return false; }
}

// Deliberately outside entity markdown, task logs, search indexes and events.
// Board thoughts must never become work-loop context or agent instructions.
function notePath(cwd: string, kind: NoteKind, id: string): string {
  return join(getAgentMaestroDir(cwd), 'board-notes', kind, `${id}.jsonl`);
}
function readNotes(cwd: string, kind: NoteKind, id: string): BoardNote[] {
  let raw: string;
  try { raw = readFileSync(notePath(cwd, kind, id), 'utf8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as BoardNote);
}

export function renderBoardNotes(cwd: string, kind: NoteKind, id: string): string {
  const path = `/board-notes/${kind}/${encodeURIComponent(id)}`;
  const notes = readNotes(cwd, kind, id);
  return `<section class="board-notes" data-board-notes="${path}">
<h2>Notes</h2><p class="note-hint">Thoughts about this card. Notes are not passed to agents as instructions.</p>
<div class="note-list">${notes.map(n => `<article class="board-note"><small>${escapeHtml(n.author)} · <time datetime="${escapeHtml(n.at)}">${escapeHtml(new Date(n.at).toLocaleString('en-GB'))}</time></small><p>${escapeHtml(n.text)}</p></article>`).join('') || '<p class="note-hint">No notes yet.</p>'}</div>
<form data-note-form><label>New note<textarea name="text" required maxlength="4096" rows="3"></textarea></label><button type="submit">Save note</button><p role="status" aria-live="polite" data-note-status></p></form>
</section>`;
}

export function boardNotesCss(): string {
  return `.board-notes{border-top:1px solid var(--border);margin-top:16px;padding-top:16px}.board-notes h2{font-size:14px}.note-hint,.board-note small{color:var(--muted);font-size:12px}.board-note{border-bottom:1px solid var(--border);padding:10px 0}.board-note p{white-space:pre-wrap;overflow-wrap:anywhere}.note-list{max-height:300px;overflow:auto}.board-notes label{display:block;margin-top:12px}.board-notes textarea{display:block;box-sizing:border-box;width:100%;margin:6px 0 10px;padding:10px;background:var(--raised,var(--surface));color:var(--text);border:1px solid var(--border);border-radius:6px;font:inherit;resize:vertical}.board-notes button{padding:8px 12px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:6px;cursor:pointer}.board-notes button:disabled{opacity:.5}.board-notes [data-note-status]{font-size:12px}`;
}

export function boardNotesJs(): string {
  return `<script>
document.addEventListener('submit',async function(event){
  var form=event.target;if(!form.matches('[data-note-form]'))return;
  event.preventDefault();var section=form.closest('[data-board-notes]');
  var input=form.elements.namedItem('text'), status=form.querySelector('[data-note-status]'), button=form.querySelector('button');
  var text=input.value;
  if(!text.trim()){status.textContent='Please enter a note.';return;}
  if(new TextEncoder().encode(text).length>4096){status.textContent='The note is too long. Please shorten it (4096 UTF-8 bytes at most).';return;}
  button.disabled=true;status.textContent='Saving…';
  try{
    var res=await fetch(section.dataset.boardNotes,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:text})});
    if(!res.ok)throw new Error('The note could not be saved. Please try again.');
    var note=await res.json(), item=document.createElement('article');item.className='board-note';
    var meta=document.createElement('small'), time=document.createElement('time');time.dateTime=note.at;time.textContent=new Date(note.at).toLocaleString('en-GB');meta.textContent=note.author+' · ';meta.appendChild(time);
    var copy=document.createElement('p');copy.textContent=note.text;item.append(meta,copy);
    var list=section.querySelector('.note-list'), empty=list.querySelector('.note-hint');if(empty)empty.remove();list.appendChild(item);list.scrollTop=list.scrollHeight;
    input.value='';status.textContent='Note saved.';
  }catch(error){status.textContent=error.message || 'Saving failed.';}
  finally{button.disabled=false;}
});
</script>`;
}

export function registerBoardNoteRoutes(app: FastifyInstance, cwd: string): void {
  app.get('/board-notes/:kind/:id', async (request, reply) => {
    const { kind, id } = request.params as { kind: string; id: string };
    if (!entityExists(cwd, kind, id)) return reply.code(404).send({ error: 'Card not found' });
    return reply.type('text/html; charset=utf-8').send(renderBoardNotes(cwd, kind, id));
  });
  // Browser write path for board notes. Existing hub APIs already
  // write entities; this route ONLY appends notes to an existing Task or Ask.
  // Same-origin JSON, 1..4096 UTF-8 bytes, fixed unauthenticated board author.
  // NO task/ask mutation, status change, agent instructions, edit or delete.
  // Origin checking is browser CSRF protection, NOT authentication of LAN clients.
  app.post('/board-notes/:kind/:id', {
    bodyLimit: 32768,
    onRequest: async (request, reply) => {
      // Remote listener: TLS ends at the reverse proxy, the browser origin is https.
      const expectedOrigin = `${isRemoteRequest(request) ? 'https' : request.protocol}://${request.host}`;
      if (request.headers.origin !== expectedOrigin) return reply.code(403).send({ error: 'Origin not allowed' });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) return reply.code(415).send({ error: 'JSON required' });
    },
  }, async (request, reply) => {
    const { kind, id } = request.params as { kind: string; id: string };
    if (!entityExists(cwd, kind, id)) return reply.code(404).send({ error: 'Card not found' });
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => k !== 'text') || !('text' in body) || typeof body.text !== 'string' || !body.text.trim()) return reply.code(400).send({ error: 'Note text required; only "text" is allowed' });
    if (Buffer.byteLength(body.text, 'utf8') > 4096) return reply.code(413).send({ error: 'Note too long' });
    const note: BoardNote = { text: body.text, author: AUTHOR, at: new Date().toISOString() };
    mkdirSync(join(getAgentMaestroDir(cwd), 'board-notes', kind), { recursive: true });
    appendFileSync(notePath(cwd, kind, id), JSON.stringify(note) + '\n', 'utf8');
    return note;
  });
}
