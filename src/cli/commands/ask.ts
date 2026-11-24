import { createAsk, listAsks, answerAsk, escalateAsk } from '../../core/services/askService.js';
import { parseSSEBuffer } from './watch.js';
import { remoteClient } from '../remoteClient.js';
import type { Ask } from '../../core/schema.js';

export function askCreate(cwd: string, opts: { from: string; question: string; taskId?: string }): Ask {
  const a = createAsk(cwd, { from: opts.from, question: opts.question, taskId: opts.taskId });
  console.log(`AgentMaestro: Ask sent ${a.id} (${a.from} → ${a.to})${a.taskId ? ` [${a.taskId}]` : ''}: ${a.question}`);
  return a;
}

export function askList(cwd: string, opts: { pending?: boolean } = {}): void {
  const asks = listAsks(cwd, opts.pending ? { status: 'pending' } : {});
  if (asks.length === 0) {
    console.log('No asks.');
    return;
  }
  for (const a of asks) {
    const flag = a.status === 'pending' ? '●' : ' ';
    let line = `${flag} ${a.id}  ${a.from} → ${a.to} [${a.status}]${a.taskId ? ` (${a.taskId})` : ''}: ${a.question}`;
    if (a.answer) line += `\n    ↳ ${a.answeredBy ?? a.to}: ${a.answer}`;
    if (a.status === 'escalated') line += `\n    ↳ escalated to ${a.escalatedTo ?? 'owner'}`;
    console.log(line);
  }
}

export function askAnswer(cwd: string, id: string, text: string, by?: string): void {
  const a = answerAsk(cwd, id, text, by);
  console.log(`AgentMaestro: Ask answered ${a.id}${by ? ` by ${by}` : ''}`);
}

export function askEscalate(cwd: string, id: string, note?: string): void {
  const a = escalateAsk(cwd, id, note);
  console.log(`AgentMaestro: Ask escalated ${a.id} → ${a.escalatedTo ?? 'owner'}`);
}

/**
 * Block on the SSE stream until the Ask leaves `pending` (answered/escalated),
 * or the timeout elapses. Mirrors the work-loop wait (reconnect-friendly) but
 * wakes on `ask` events. Resolves with the settled Ask, or null on timeout.
 */
export function waitForAsk(serverUrl: string, askId: string, timeoutSec?: number): Promise<Ask | null> {
  return new Promise((resolve) => {
    let settled = false;
    let controller: AbortController | undefined;
    const finish = (v: Ask | null) => {
      if (settled) return;
      settled = true;
      try {
        controller?.abort();
      } catch {
        /* already aborted */
      }
      resolve(v);
    };
    const deadline = timeoutSec ? Date.now() + timeoutSec * 1000 : undefined;
    const timer = timeoutSec ? setTimeout(() => finish(null), timeoutSec * 1000) : undefined;

    const check = async (): Promise<boolean> => {
      try {
        const { ask } = await remoteClient.getAsk(serverUrl, askId);
        if (ask.status !== 'pending') {
          if (timer) clearTimeout(timer);
          finish(ask);
          return true;
        }
      } catch {
        /* transient — keep listening */
      }
      return false;
    };

    const loop = async () => {
      while (!settled && (deadline === undefined || Date.now() < deadline)) {
        controller = new AbortController();
        try {
          const res = await fetch(`${serverUrl}/events`, { signal: controller.signal, headers: { Accept: 'text/event-stream' } });
          if (!res.body) throw new Error('SSE response has no body');
          if (await check()) return; // close the gap after subscribing
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!settled) {
            let done: boolean;
            let value: Uint8Array | undefined;
            try {
              ({ done, value } = await reader.read());
            } catch {
              break;
            }
            if (done) break;
            if (value) buffer += decoder.decode(value, { stream: true });
            const { events, remaining } = parseSSEBuffer(buffer);
            buffer = remaining;
            if (events.some((e) => e.type === 'ask')) {
              if (await check()) return;
            }
          }
        } catch (err: unknown) {
          if (settled || (err instanceof Error && err.name === 'AbortError')) return;
        }
        if (settled) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (timer) clearTimeout(timer);
      finish(null);
    };

    loop().catch(() => {
      if (timer) clearTimeout(timer);
      finish(null);
    });
  });
}
