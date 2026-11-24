import { getAsk } from '../core/services/askService.js';
import { loadConfig } from '../core/config.js';
import { appHeader, appHeaderCss, appHeaderJs, designTokensCss, escapeHtml, taskModalHtml } from './ui-shared.js';
import { boardNotesCss, boardNotesJs, renderBoardNotes } from './boardNotes.js';

export function renderAskDetailHtml(cwd: string, id: string): string {
  const { ask } = getAsk(cwd, id);
  const config = loadConfig(cwd);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(id)} · ${escapeHtml(config.displayName)}</title>
<style>${designTokensCss()}${appHeaderCss()}${boardNotesCss()}body{padding:var(--header-space) 20px 32px}main{max-width:1040px;margin:auto;background:var(--surface);padding:20px;border:1px solid var(--border);border-radius:8px}h1{font-size:20px}main>p{white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body>
${appHeader(config.projectName, 'board', config.displayName)}<main><a href="/board">Back to board</a><h1>${escapeHtml(id)}</h1><p>${escapeHtml(ask.from)} → ${escapeHtml(ask.to)} · ${escapeHtml(ask.status)}</p><p>${escapeHtml(ask.question)}</p>${ask.answer ? `<h2>Answer</h2><p>${escapeHtml(ask.answer)}</p>` : ''}${renderBoardNotes(cwd, 'asks', id)}</main>${taskModalHtml()}${appHeaderJs()}${boardNotesJs()}</body></html>`;
}
