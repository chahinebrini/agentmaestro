/**
 * `agentmaestro watch` — subscribe to live events from a running AgentMaestro server.
 *
 * Connects to GET /events (Server-Sent Events) and prints each change
 * compactly to stdout. No new dependencies: uses Node's built-in fetch +
 * ReadableStream reader.
 *
 * Flags:
 *   --once          Exit 0 after the first event is received. Lets a
 *                   turn-based agent use this as a blocking wait: run in
 *                   background, get woken up when something changes.
 *   --role <role>   Client-side filter: suppress events whose `role` field
 *                   doesn't match. (The server also accepts ?role= for a
 *                   server-side filter, reducing traffic; both can be used.)
 */

import type { AgentMaestroEvent } from '../../server/events.js';

// Re-export so tests can import type + helpers from one place.
export type { AgentMaestroEvent } from '../../server/events.js';

/**
 * Parse all complete SSE events from a text buffer.
 *
 * SSE wire format:  "data: <json>\n\n" per event, ": \n\n" for keepalives.
 * Frame separators are CRLF-tolerant: both "\n\n" and "\r\n\r\n" (and mixed
 * line endings inside a frame) are accepted. An event with multiple `data:`
 * lines is joined with "\n" before parsing, per the SSE spec.
 * Anything that didn't end with a blank line is returned as `remaining`
 * (to be prepended to the next chunk).
 */
export function parseSSEBuffer(buffer: string): { events: AgentMaestroEvent[]; remaining: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const remaining = parts.pop() ?? ''; // last segment may be incomplete
  const events: AgentMaestroEvent[] = [];

  for (const part of parts) {
    // A keepalive block looks like ":" — no data line.
    const lines = part.split(/\r?\n/);
    const eventName = lines.find((l) => l.startsWith('event: '))?.slice(7);
    if (eventName && eventName !== 'message') continue;
    const idLine = lines.find((l) => l.startsWith('id: '));
    const seq = idLine ? Number.parseInt(idLine.slice(4), 10) : undefined;
    const dataLines = lines.filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
    if (dataLines.length === 0) continue;
    try {
      const event = JSON.parse(dataLines.join('\n')) as AgentMaestroEvent;
      if (seq !== undefined && Number.isFinite(seq)) event.seq = seq;
      events.push(event);
    } catch {
      // Ignore malformed JSON — should never happen in practice.
    }
  }

  return { events, remaining };
}

/**
 * Map an event to a human label + trailing detail. Keeps the wire-level
 * type/action out of the user-facing line in favor of a verb the user reads
 * at a glance ("Task received", "Task done", "Handoff", ...).
 */
function describeEvent(event: AgentMaestroEvent): { label: string; detail: string } {
  switch (event.type) {
    case 'task': {
      if (event.action === 'created') {
        const status = event.status ? `[${event.status}]` : '';
        return { label: 'Task received', detail: [event.title, status].filter(Boolean).join('  ') };
      }
      switch (event.status) {
        case 'done':
          return { label: 'Task done', detail: event.assignedTo ? `by ${event.assignedTo}` : '' };
        case 'in_progress':
          return { label: 'Task claimed', detail: event.assignedTo ? `by ${event.assignedTo}` : '' };
        case 'review':
          return { label: 'Task review', detail: event.assignedTo ? `by ${event.assignedTo}` : '' };
        case 'cancelled':
          return { label: 'Task cancelled', detail: '' };
        case 'open':
          return { label: 'Task reopened', detail: '' };
        default:
          return { label: 'Task updated', detail: event.status ? `status=${event.status}` : '' };
      }
    }
    case 'handoff':
      return { label: 'Handoff', detail: [event.title, event.role ? `→ ${event.role}` : ''].filter(Boolean).join('  ') };
    case 'decision':
      return { label: 'Decision', detail: event.title ?? '' };
    case 'memory':
      return { label: 'Memory', detail: event.title ?? '' };
    case 'message':
      // A read message surfaces to the SENDER as a delivery/read receipt.
      if (event.action === 'updated' && event.status === 'read') {
        return { label: '✓ Read', detail: event.assignedTo ? `read by ${event.assignedTo}` : 'read' };
      }
      return { label: 'Message', detail: event.title ?? '' };
    case 'ask':
      return { label: 'Ask', detail: event.title ?? '' };
    default:
      // 'agent' presence events are formatted in formatEvent() before reaching
      // here; this fallback only satisfies exhaustiveness.
      return { label: 'Event', detail: event.title ?? '' };
  }
}

/**
 * Format an event as a single branded log line, e.g.:
 *   AgentMaestro: Task received  TSK-0019  codex: API audit  [open]
 *   AgentMaestro: Task done      TSK-0014  by remote-claude
 *   AgentMaestro: Handoff        HOF-0012  → implementer
 *
 * Every line carries the `AgentMaestro:` prefix so it's recognizable in any
 * agent's console (Claude / Codex / Kimi) regardless of surrounding output.
 */
export function formatEvent(event: AgentMaestroEvent): string {
  // Presence events read more naturally as "<agent> joined (<role>)" than the
  // padded "<Label> <id>" form used for entities.
  if (event.type === 'agent') {
    const verb = event.action === 'left' ? 'left' : 'joined';
    const role = event.role ? ` (${event.role})` : '';
    return `AgentMaestro: ${event.id} ${verb}${role}`;
  }
  const { label, detail } = describeEvent(event);
  const head = `AgentMaestro: ${label.padEnd(14)} ${event.id}`;
  return detail ? `${head}  ${detail}` : head;
}

/** Fetch any tasks currently in `review` (an implementer is awaiting a verdict). */
async function fetchReviewTasks(serverUrl: string): Promise<AgentMaestroEvent[]> {
  try {
    const res = await fetch(new URL('/tasks', serverUrl).toString());
    if (!res.ok) return [];
    const tasks = (await res.json()) as Array<{
      id: string;
      title?: string;
      status?: string;
      role?: string;
      assignedTo?: string;
    }>;
    return tasks
      .filter((t) => t.status === 'review')
      .map((t) => ({ type: 'task', action: 'updated', id: t.id, title: t.title, status: 'review', role: t.role, assignedTo: t.assignedTo }));
  } catch {
    return [];
  }
}

/** Fetch unread messages currently addressed to an agent or its role alias. */
async function fetchUnreadMessages(serverUrl: string, agent: string): Promise<AgentMaestroEvent[]> {
  try {
    const res = await fetch(new URL(`/messages?agent=${encodeURIComponent(agent)}&unread=1`, serverUrl).toString());
    if (!res.ok) return [];
    const messages = (await res.json()) as Array<{
      id: string;
      from?: string;
      to?: string;
      status?: string;
    }>;
    return messages.map((m) => ({
      type: 'message',
      action: 'created',
      id: m.id,
      title: `${m.from ?? ''} → ${m.to ?? ''}`,
      status: m.status ?? 'unread',
      assignedTo: m.to,
    }));
  } catch {
    return [];
  }
}

/** Every name (roster name, aliases, role) that reaches `who`, lower case. */
async function recipientNames(serverUrl: string, who: string): Promise<Set<string>> {
  const key = who.toLowerCase();
  const names = new Set([key]);
  try {
    const res = await fetch(new URL('/team/data', serverUrl).toString());
    if (!res.ok) return names;
    const team = (await res.json()) as { agents?: Array<{ name: string; role: string; aliases: string[] }>; roles?: Record<string, { preferredAgent: string }> };
    const preferred = team.roles?.architect?.preferredAgent.toLowerCase();
    if (preferred && (key === 'architect' || key === preferred)) names.add('architect').add(preferred);
    for (const agent of team.agents ?? []) {
      const own = [agent.name, ...agent.aliases].map((name) => name.toLowerCase());
      const isArchitect = agent.role === 'architect';
      if (!own.includes(key) && !(isArchitect && key === 'architect')) continue;
      for (const name of own) names.add(name);
      if (isArchitect) names.add('architect');
    }
  } catch {
    /* hub without a team: the name itself is enough */
  }
  return names;
}

/** Fetch pending Asks addressed to the architect. */
async function fetchPendingArchitectAsks(serverUrl: string, recipients: Set<string>): Promise<AgentMaestroEvent[]> {
  try {
    const res = await fetch(new URL('/asks?status=pending', serverUrl).toString());
    if (!res.ok) return [];
    const asks = (await res.json()) as Array<{ id: string; from?: string; to?: string; status?: string }>;
    return asks
      .filter((a) => a.to && recipients.has(a.to.toLowerCase()))
      .map((a) => ({
        type: 'ask', action: 'created', id: a.id,
        title: `${a.from ?? ''} → ${a.to ?? ''}`,
        status: a.status ?? 'pending', assignedTo: a.to,
      }));
  } catch {
    return [];
  }
}

function isAskForArchitect(event: AgentMaestroEvent, architect: Set<string>): boolean {
  return event.type === 'ask'
    && event.action === 'created'
    && !!event.assignedTo
    && architect.has(event.assignedTo.toLowerCase());
}

function isMessageFor(event: AgentMaestroEvent, names: Set<string>, ignoreFrom: string[] = []): boolean {
  if (event.type !== 'message' || event.action !== 'created') return false;
  const to = event.assignedTo;
  if (!to || !names.has(String(to).toLowerCase())) return false;
  // Hide senders that only add noise, e.g. the watchdog, which sends the
  // architect periodic reminders. Without this filter the notifier would wake
  // up on every reminder although nothing new happened.
  const sender = String(event.from ?? (event.title ?? '').split('→')[0] ?? '').trim().toLowerCase();
  return !ignoreFrom.some((ignored) => ignored.trim().toLowerCase() === sender);
}

/**
 * Every board event the architect must react to, in ONE predicate:
 * a task submitted for review, a blocking Ask, a direct message, or a newly
 * created task. Watchdog reminders stay filtered via `ignoreFrom` — an alarm
 * that fires every few minutes on nothing trains its recipient to ignore it.
 */
function isBoardEvent(event: AgentMaestroEvent, names: Set<string>, architect: Set<string>, ignoreFrom: string[] = []): boolean {
  if (event.type === 'task' && event.status === 'review') return true;
  if (isAskForArchitect(event, architect)) return true;
  if (isMessageFor(event, names, ignoreFrom)) return true;
  if (event.type === 'task' && event.action === 'created') return true;
  return false;
}

/**
 * Connect to the AgentMaestro server's SSE endpoint and stream events to stdout.
 *
 * Exits the process when:
 *   - `--once` is set and the first event arrives (exit 0).
 *   - `--await-review` is set and a task enters `review` (an implementer
 *     submitted) — including any task already in review on connect. Lets the
 *     architect run it in the background and be notified the moment a
 *     submission needs a verdict.
 *   - The server closes the stream (normal exit).
 *   - A connection error occurs (exit 1).
 */
export async function watchEvents(
  serverUrl: string,
  options: { once?: boolean; role?: string; awaitReview?: boolean; awaitMessage?: string; awaitAsk?: boolean; awaitAny?: string; newOnly?: boolean; ignoreFrom?: string[] } = {},
): Promise<void> {
  const url = new URL('/events', serverUrl);
  // Pass role to the server for an additional server-side filter (saves
  // bandwidth on high-volume setups, optional).
  if (options.role) url.searchParams.set('role', options.role);

  const wantsAsks = options.awaitAsk || options.awaitAny;
  const architect = wantsAsks ? await recipientNames(serverUrl, 'architect') : new Set<string>();
  const me = options.awaitAny ?? options.awaitMessage;
  const names = me ? await recipientNames(serverUrl, me) : new Set<string>();

  let response: Response;
  let lastEventId: number | undefined;
  try {
    response = await fetch(url.toString(), {
      headers: { Accept: 'text/event-stream' },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Cannot reach AgentMaestro server at ${serverUrl}: ${msg}`);
    process.exit(1);
    return; // unreachable; satisfies TypeScript
  }

  if (!response.ok || !response.body) {
    console.error(`AgentMaestro server returned ${response.status} for /events`);
    process.exit(1);
    return;
  }

  console.log(options.role ? `AgentMaestro: connected (${options.role})` : 'AgentMaestro: connected');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  // --await-review: surface a submission that's ALREADY pending on connect,
  // so the architect isn't blind to reviews submitted before this watcher.
  // --new-only suppresses this backlog check so the notifier can be re-armed
  // without instantly exiting on a still-non-empty review queue (no spin) —
  // it then fires only on the NEXT genuine task→review transition.
  if (options.awaitReview && !options.newOnly) {
    const pending = await fetchReviewTasks(serverUrl);
    if (pending.length > 0) {
      for (const ev of pending) console.log(formatEvent(ev));
      await reader.cancel();
      return;
    }
  }
  if (options.awaitMessage && !options.newOnly) {
    const pending = await fetchUnreadMessages(serverUrl, options.awaitMessage);
    if (pending.length > 0) {
      for (const ev of pending) console.log(formatEvent(ev));
      await reader.cancel();
      return;
    }
  }
  if (options.awaitAsk && !options.newOnly) {
    const pending = await fetchPendingArchitectAsks(serverUrl, architect);
    if (pending.length > 0) {
      for (const ev of pending) console.log(formatEvent(ev));
      await reader.cancel();
      return;
    }
  }
  // --await-any checks the whole standing backlog, not just future events.
  // A review or Ask that was already waiting when the watcher connected is
  // exactly the case that goes unnoticed otherwise — the architect arms a
  // watcher, believes he is covered, and the thing needing him sits there.
  if (options.awaitAny && !options.newOnly) {
    const standing = [
      ...(await fetchReviewTasks(serverUrl)),
      ...(await fetchPendingArchitectAsks(serverUrl, architect)),
      ...(await fetchUnreadMessages(serverUrl, options.awaitAny)).filter((ev) =>
        isMessageFor(ev, names, options.ignoreFrom),
      ),
    ];
    if (standing.length > 0) {
      for (const ev of standing) console.log(formatEvent(ev));
      await reader.cancel();
      return;
    }
  }

  while (true) {
    let done: boolean;
    let value: Uint8Array | undefined;
    try {
      ({ done, value } = await reader.read());
    } catch {
      // Connection closed (e.g. AbortController or server shutdown).
      break;
    }
    if (done) break;
    if (value) {
      buffer += decoder.decode(value, { stream: true });
    }

    const { events, remaining } = parseSSEBuffer(buffer);
    buffer = remaining;

    for (const event of events) {
      if (event.seq !== undefined) lastEventId = event.seq;
      // Client-side role filter: skip tasks that don't match the requested
      // role. Non-task events (handoffs, decisions, memory) always print.
      if (options.role && event.type === 'task' && event.role !== undefined && event.role !== options.role) {
        continue;
      }

      console.log(formatEvent(event));

      if (options.once) {
        await reader.cancel();
        return;
      }

      // --await-review: exit the moment an implementer submits (task → review),
      // so the architect (running this in the background) gets notified.
      if (options.awaitReview && event.type === 'task' && event.status === 'review') {
        await reader.cancel();
        return;
      }
      if (options.awaitMessage && isMessageFor(event, names, options.ignoreFrom)) {
        await reader.cancel();
        return;
      }
      if (options.awaitAsk && isAskForArchitect(event, architect)) {
        await reader.cancel();
        return;
      }
      // --await-any: ONE watcher for the whole board. The architect has to
      // re-arm after every wake-up, and juggling three separate watchers means
      // one of them silently lapses — that happened and a pending
      // Ask sat unseen. A single arm-and-forget flag removes the bookkeeping.
      if (options.awaitAny && isBoardEvent(event, names, architect, options.ignoreFrom)) {
        await reader.cancel();
        return;
      }
    }
  }
}
