import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseSSEBuffer } from '../cli/commands/watch.js';
import { remoteClient } from '../cli/remoteClient.js';

/**
 * Real push to the agent over MCP, without a blocking tool call.
 *
 * Without it an agent can only receive while it blocks in `agentmaestro_work`. If
 * that call returns empty and the model does not restart it, the agent is
 * unreachable: no reopen and no message gets through.
 *
 * MCP supports this natively: the server may send the client
 * `notifications/message` at ANY time. The bridge is a long-lived process per
 * agent anyway, so it stays attached to the hub's SSE stream and forwards
 * relevant events as MCP notifications. No blocking, no timeout.
 *
 * REQUIREMENT: the server MUST declare the `logging` capability.
 * `sendLoggingMessage` checks `_capabilities.logging` and otherwise drops the
 * notification SILENTLY.
 *
 * OPEN (depends on the client): whether the CLI host shows the notification to
 * the model. That must be verified empirically, so the check-in channel stays in
 * place as a safety net; this push is an improvement, not the only mechanism.
 */

/** Reconnect backoff when the SSE stream drops (e.g. hub restart). */
const RECONNECT_DELAYS_MS = [1000, 3000, 8000];

interface PushState {
  agent: string;
  names: Set<string>;
  stop: () => void;
}

let active: PushState | undefined;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Does this event concern the agent we push for? */
function relevantFor(
  event: { type?: string; action?: string; assignedTo?: string; status?: string },
  names: Set<string>,
): boolean {
  const target = String(event.assignedTo ?? '').toLowerCase();
  if (target && names.has(target)) return true;
  // Without an addressee a task event only matters if it could be a reopen. That
  // clears the claim but keeps the addressee, so `assignedTo` above already
  // matches. Everything else is ignored: noise devalues the channel.
  return false;
}

function describe(event: { type?: string; action?: string; id?: string; status?: string }): string {
  const id = event.id ?? '?';
  if (event.type === 'message') return `New message ${id} for you: read it with agentmaestro_inbox.`;
  if (event.type === 'ask') return `Your question ${id} was answered: see agentmaestro_ask_list.`;
  if (event.status === 'open') return `${id} is waiting for you (new or returned): call agentmaestro_work.`;
  if (event.status === 'cancelled') return `${id} was cancelled: STOP, do not continue.`;
  return `${id}: ${event.type}/${event.action} (${event.status ?? '—'}).`;
}

/**
 * Binds the bridge to an agent and starts pushing. Idempotent: the same agent
 * does not start the stream twice, a different agent replaces the old one.
 */
export function bindPushChannel(server: McpServer, serverUrl: string, agent: string): void {
  const name = agent.trim().toLowerCase();
  if (!name || active?.agent === name) return;
  active?.stop();

  let stopped = false;
  let controller: AbortController | undefined;
  let lastEventId: number | undefined;
  const state: PushState = {
    agent: name,
    names: new Set([name]),
    stop: () => {
      stopped = true;
      controller?.abort();
    },
  };
  active = state;

  // Diagnostics: record what the CLI host declares. `sendLoggingMessage` is
  // useless when the client side drops the notification before the model sees it.
  try {
    const caps = server.server.getClientCapabilities();
    const dir = join(homedir(), '.cache', 'agentmaestro');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `client-capabilities-${name}.json`),
      JSON.stringify({ agent: name, at: new Date().toISOString(), capabilities: caps ?? null }, null, 2),
    );
  } catch { /* diagnostics must never block the channel */ }

  void (async () => {
    // Include aliases so a renamed agent keeps receiving its events.
    try {
      const identity = await remoteClient.getAgentIdentity(serverUrl, agent);
      for (const alias of identity.names) state.names.add(alias.toLowerCase());
    } catch { /* comparing names is enough */ }

    let attempt = 0;
    while (!stopped) {
      try {
        controller = new AbortController();
        const res = await fetch(new URL('/events', serverUrl).toString(), {
          signal: controller.signal,
          headers: {
            Accept: 'text/event-stream',
            ...(lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {}),
          },
        });
        if (!res.body) throw new Error('SSE without a body');
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) buffer += decoder.decode(value, { stream: true });
          const { events, remaining } = parseSSEBuffer(buffer);
          buffer = remaining;
          for (const event of events) {
            // Advance the cursor for ALL events, not only relevant ones: the
            // server replays globally, so a cursor stuck on other agents' events
            // would cause them to be transferred again after every reconnect.
            if (event.seq !== undefined) lastEventId = event.seq;
            if (!relevantFor(event, state.names)) continue;
            try {
              await server.server.sendLoggingMessage({
                level: 'info',
                logger: 'agentmaestro',
                data: { agentmaestro: describe(event), event },
              });
            } catch { /* client does not accept notifications: no reason to stop */ }
          }
        }
      } catch { /* hub gone, restart or stop() abort: handled below */ }
      if (stopped) return;
      await sleep(RECONNECT_DELAYS_MS[Math.min(attempt++, RECONNECT_DELAYS_MS.length - 1)]!);
    }
  })();
}
