import { parseSSEBuffer } from './watch.js';
import { announceAgent, findAddressedOpenTask, claimAndPrintTask, type AgentContext } from './start.js';
import { resolvePending } from '../../core/services/checkinService.js';
import { discoverIfEnabled } from '../../discovery.js';
import { remoteClient } from '../remoteClient.js';

/**
 * `agentmaestro work --agent <name> --role <role>` — the auto-claim primitive
 * announces the agent, then:
 *   - if a task addressed to this agent is already open → claim + print it now;
 *   - otherwise block on the SSE stream until one appears (newly created OR
 *     reopened after review), then claim + print it.
 *
 * Returns after claiming exactly one task (or on timeout). An agent loops it:
 * work → implement → `task review` → work → … so new/reopened tasks are picked
 * up automatically without a human prompt. Best run in the background so the
 * wait doesn't tie up the foreground.
 */
interface WorkAgentContext extends AgentContext {
  timeoutSec?: number;
  discoverServer?: (timeoutMs?: number) => Promise<string | undefined>;
  reconnectBackoffMs?: number[];
  /** Polling-fallback interval while the SSE wait is open (default 4000 ms). */
  pollIntervalMs?: number;
  /**
   * Unattended mode: the agent runs without a human at the keyboard.
   * It must never pause for human input — when it needs a decision it routes an
   * `agentmaestro ask` to the architect and awaits the answer, instead of stalling.
   */
  unattended?: boolean;
}

/**
 * Fetch + print the agent's unread messages. Returns how many were surfaced.
 * This is what lets the work loop wake on an architect follow-up / question.
 * After a `task review` submit the implementer re-arms `work` and
 * stays reachable — a reopen or a new assignment wakes it via a task event,
 * and a plain message wakes it here instead of leaving it dormant.
 *
 * Surfacing flips each message `unread` → `delivered` (the listInbox read
 * receipt), but deliberately does NOT mark it `read`: the message stays
 * visible in the inbox until the agent explicitly acks/reads it, so a
 * surfaced-but-missed message is never lost. The loop wakes only on `unread`,
 * so a delivered message never re-wakes it (no spin).
 */
async function drainAgentMessages(ctx: WorkAgentContext): Promise<number> {
  if (!ctx.serverUrl) return 0;
  let msgs;
  try {
    msgs = await remoteClient.getInbox(ctx.serverUrl, ctx.agent, true);
  } catch {
    return 0;
  }
  if (!msgs.length) return 0;
  console.log(`AgentMaestro: ${msgs.length} message${msgs.length === 1 ? '' : 's'} for ${ctx.agent}:`);
  for (const m of msgs) {
    console.log(`  ${m.id}  ${m.from} → ${m.to}${m.taskId ? ` [${m.taskId}]` : ''}: ${m.text}`);
  }
  return msgs.length;
}

export async function workAgent(ctx: WorkAgentContext): Promise<void> {
  await announceAgent(ctx.serverUrl, ctx.agent, ctx.role);

  // Does the agent already hold a task? The finder below only looks for `open`,
  // so after a session restart the worker would wait for new work while its own
  // claimed task sits idle.
  try {
    const held = resolvePending(ctx.projectCwd, ctx.agent).heldTask;
    if (held) {
      console.log(
        `AgentMaestro: you already hold ${held}. Continue there and submit it with `
          + `\`agentmaestro task review ${held}\` before taking new work.`,
      );
      return;
    }
  } catch { /* no project context: continue as before */ }

  // Already-waiting task?
  const found = await findAddressedOpenTask(ctx);
  if (found) {
    await claimAndPrintTask(ctx, found.task, found.handoffs);
    return;
  }

  if (!ctx.serverUrl) {
    console.log(`AgentMaestro: no task for ${ctx.agent}, and no server to wait on. Re-run when a task is delegated.`);
    return;
  }

  // A message may already be waiting (architect followed up while we implemented
  // + submitted). Surface it now instead of blocking past a pending question.
  if (await drainAgentMessages(ctx)) return;

  console.log(
    `AgentMaestro: waiting for a task or message addressed to ${ctx.agent}…${ctx.timeoutSec ? ` (timeout ${ctx.timeoutSec}s)` : ''}`,
  );
  if (ctx.unattended) {
    console.log('AgentMaestro: unattended mode — never pause for human input; route decisions via `agentmaestro ask` to the architect.');
  }
  await waitAndClaim(ctx);
}

function remainingMs(deadline: number | undefined): number {
  return deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline - Date.now());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveReconnectUrl(ctx: WorkAgentContext, currentUrl: string): Promise<string> {
  if (process.env.AGENTMAESTRO_SERVER) return process.env.AGENTMAESTRO_SERVER;
  const discovered = await (ctx.discoverServer ?? discoverIfEnabled)(2000);
  return discovered || currentUrl;
}

function waitAndClaim(ctx: WorkAgentContext): Promise<void> {
  let serverUrl = ctx.serverUrl as string;
  return new Promise((resolve) => {
    let settled = false;
    let controller: AbortController | undefined;
    let poll: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (poll) clearInterval(poll);
      try {
        controller?.abort();
      } catch {
        /* already aborted */
      }
      resolve();
    };

    const timer = ctx.timeoutSec
      ? setTimeout(() => {
          console.log(`AgentMaestro: no task for ${ctx.agent} after ${ctx.timeoutSec}s — exiting.`);
          finish();
        }, ctx.timeoutSec * 1000)
      : undefined;
    const deadline = ctx.timeoutSec ? Date.now() + ctx.timeoutSec * 1000 : undefined;
    const backoffs = ctx.reconnectBackoffMs ?? [2000, 5000, 10000];
    let reconnectAttempt = 0;
    let lastEventId: number | undefined;
    // Guards against overlapping checks (SSE-triggered vs. polling fallback).
    let checking = false;

    // Re-query then claim if a task addressed to us is now open. Returns true
    // if a task was claimed (so the caller can stop).
    const tryClaim = async (): Promise<boolean> => {
      if (checking) return false;
      checking = true;
      try {
        ctx.serverUrl = serverUrl;
        const f = await findAddressedOpenTask(ctx);
        if (!f) return false;
        if (timer) clearTimeout(timer);
        await claimAndPrintTask(ctx, f.task, f.handoffs);
        finish();
        return true;
      } finally {
        checking = false;
      }
    };

    // Wake on an architect follow-up message (not just tasks): surface it and
    // stop, so the implementer never sits dormant on a pending question.
    const trySurfaceMessages = async (): Promise<boolean> => {
      if (checking) return false;
      checking = true;
      try {
        ctx.serverUrl = serverUrl;
        const n = await drainAgentMessages(ctx);
        if (n === 0) return false;
        if (timer) clearTimeout(timer);
        finish();
        return true;
      } finally {
        checking = false;
      }
    };

    // Polling fallback: SSE is instant when it works, but a dropped frame on an
    // otherwise-open stream must never mean an infinite sleep — re-check tasks
    // and messages every few seconds, so a lost event costs at most one
    // poll interval (~4s by default).
    poll = setInterval(() => {
      if (settled) return;
      void (async () => {
        try {
          if (await tryClaim()) return;
          await trySurfaceMessages();
        } catch {
          /* best-effort: the SSE path and the next tick remain */
        }
      })();
    }, ctx.pollIntervalMs ?? 4000);
    poll.unref?.();

    const waitLoop = async () => {
      while (!settled && remainingMs(deadline) > 0) {
        controller = new AbortController();
        try {
          ctx.serverUrl = serverUrl;
          const res = await fetch(`${serverUrl}/events`, {
            signal: controller.signal,
            headers: {
              Accept: 'text/event-stream',
              ...(lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {}),
            },
          });
          if (!res.body) throw new Error('SSE response has no body');

          // Close the gap: a task or message may have appeared between the initial
          // check and this subscription — check once more now that we're listening.
          if (await tryClaim()) return;
          if (await trySurfaceMessages()) return;

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          reconnectAttempt = 0;
          while (!settled) {
            let done: boolean;
            let value: Uint8Array | undefined;
            try {
              ({ done, value } = await reader.read());
            } catch {
              break; // aborted or connection closed
            }
            if (done) break;
            if (value) buffer += decoder.decode(value, { stream: true });

            const { events, remaining } = parseSSEBuffer(buffer);
            buffer = remaining;
            for (const event of events) {
              if (event.seq !== undefined) lastEventId = event.seq;
            }
            // Any task event may mean a task addressed to us just opened/reopened.
            if (events.some((e) => e.type === 'task')) {
              if (await tryClaim()) return;
            }
            // A message event may be an architect follow-up/question for us.
            if (events.some((e) => e.type === 'message')) {
              if (await trySurfaceMessages()) return;
            }
          }
        } catch (err: unknown) {
          if (settled || (err instanceof Error && err.name === 'AbortError')) return;
        }
        if (settled || remainingMs(deadline) <= 0) break;
        serverUrl = await resolveReconnectUrl(ctx, serverUrl);
        ctx.serverUrl = serverUrl;
        const backoff = backoffs[Math.min(reconnectAttempt, backoffs.length - 1)] ?? 10_000;
        reconnectAttempt += 1;
        const delay = deadline === undefined ? backoff : Math.min(backoff, remainingMs(deadline));
        if (delay > 0) await sleep(delay);
      }
      if (!settled) {
        if (timer) {
          clearTimeout(timer);
          console.log(`AgentMaestro: no task for ${ctx.agent} after ${ctx.timeoutSec}s — exiting.`);
        }
        finish();
      }
    };

    waitLoop().catch((err: unknown) => {
      console.error(`AgentMaestro: wait failed: ${err instanceof Error ? err.message : String(err)}`);
      if (timer) clearTimeout(timer);
      finish();
    });
  });
}
