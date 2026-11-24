import { liveHubUrl } from '../core/hubFile.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { findProjectRoot } from '../core/paths.js';
import { loadConfig } from '../core/config.js';
import { remoteClient } from '../cli/remoteClient.js';
import { parseSSEBuffer } from '../cli/commands/watch.js';
import { findAddressedOpenTask, listReviewTasks, isReviewerRole, type AgentContext } from '../cli/commands/start.js';
import {
  listTasks,
  getTask,
  createTask,
  claimTask,
  assignTask,
  reviewTask,
  reopenTask,
  doneTask,
} from '../core/services/taskService.js';
import { createHandoff, getHandoff } from '../core/services/handoffService.js';
import { appendTaskLog } from '../core/services/taskLogService.js';
import { resolvePending, hasPending } from '../core/services/checkinService.js';
import { bindPushChannel } from './pushChannel.js';
import { createAsk, listAsks, answerAsk, escalateAsk } from '../core/services/askService.js';
import type { Ask } from '../core/schema.js';
import { createMessage, listInbox } from '../core/services/messageService.js';
import { addMemory, searchMemory } from '../core/services/memoryService.js';
import { createDecision } from '../core/services/decisionService.js';
import { getStatus } from '../core/services/statusService.js';
import { discoverIfEnabled, resolveReachableServerUrl } from '../discovery.js';
import { VERSION } from '../version.js';
import { setPreferredAgent } from '../core/services/roleService.js';

export const DEFAULT_WORK_TIMEOUT_SEC = 50;
export const DEFAULT_TASK_LIST_LIMIT = 50;

export function boundedTaskList<T extends { updatedAt?: string; createdAt?: string }>(
  tasks: T[],
  limit: number = DEFAULT_TASK_LIST_LIMIT,
): { tasks: T[]; total: number; returned: number; omitted: number } {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const sorted = [...tasks].sort((a, b) =>
    String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')),
  );
  const selected = sorted.slice(0, safeLimit);
  return { tasks: selected, total: tasks.length, returned: selected.length, omitted: tasks.length - selected.length };
}

/**
 * AgentMaestro MCP server.
 *
 * Exposes the hub operations as structured MCP tools instead of CLI strings —
 * so an agent invokes a typed tool (it can't narrate it away, hallucinate a
 * missing command, or get the syntax wrong). It's a thin layer over the SAME
 * core: when a hub server is configured/reachable it proxies through the REST
 * API (remoteClient) — so the board, SSE stream, status auto-refresh and CLI
 * all keep working unchanged — otherwise it falls back to the local services.
 *
 * Transport: stdio (each agent's CLI spawns `agentmaestro mcp` as a subprocess).
 */
export async function resolveMcpContext(
  cwd: string,
  options: Parameters<typeof resolveReachableServerUrl>[1] = {},
): Promise<{ root: string; serverUrl?: string }> {
  const root = findProjectRoot(cwd) ?? cwd;
  let serverUrl = process.env.AGENTMAESTRO_SERVER || undefined;
  if (!serverUrl) {
    try {
      serverUrl = loadConfig(root).serverUrl;
    } catch {
      // no project config — local/none
    }
  }
  serverUrl ??= await liveHubUrl(root);
  if (!serverUrl) return { root };
  const reachable = await resolveReachableServerUrl(serverUrl, options);
  return reachable ? { root, serverUrl: reachable } : { root };
}

function asText(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function remainingMs(deadline: number | undefined): number {
  return deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline - Date.now());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveReconnectUrl(currentUrl: string): Promise<string> {
  if (process.env.AGENTMAESTRO_SERVER) return process.env.AGENTMAESTRO_SERVER;
  const discovered = await discoverIfEnabled(2000);
  return discovered || currentUrl;
}

/**
 * Block on the SSE stream until findClaim() returns a task, or timeout.
 * Exported for the auto-wake regression tests: the tests drive it
 * with a findClaim that mimics the agentmaestro_work finder, proving the wait
 * wakes on task_assign / incoming message via SSE AND via the polling
 * fallback when SSE is down.
 */
export function waitForTask<T>(
  serverUrl: string,
  findClaim: (serverUrl: string) => Promise<T | null>,
  timeoutSec: number,
): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    let controller: AbortController | undefined;
    let currentUrl = serverUrl;
    const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
    const backoffs = [2000, 5000, 10000];
    let reconnectAttempt = 0;
    let lastEventId: number | undefined;
    let poll: NodeJS.Timeout | undefined;
    const finish = (v: T | null) => {
      if (settled) return;
      settled = true;
      if (poll) clearInterval(poll);
      try { controller?.abort(); } catch { /* already */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), Math.max(1, timeoutSec) * 1000);

    // Polling fallback: a dropped SSE frame on an otherwise-open stream must
    // never mean an infinite sleep — re-run findClaim every few seconds, so a
    // lost event costs at most one poll interval (~4s).
    let polling = false;
    poll = setInterval(() => {
      if (settled || polling) return;
      polling = true;
      void (async () => {
        try {
          const hit = await findClaim(currentUrl);
          if (hit) { clearTimeout(timer); finish(hit); }
        } catch {
          /* best-effort: the SSE path and the next tick remain */
        } finally {
          polling = false;
        }
      })();
    }, 4000);
    poll.unref?.();

    const waitLoop = async () => {
      while (!settled && remainingMs(deadline) > 0) {
        controller = new AbortController();
        try {
          const res = await fetch(new URL('/events', currentUrl).toString(), {
            signal: controller.signal,
            headers: {
              Accept: 'text/event-stream',
              ...(lastEventId !== undefined ? { 'Last-Event-ID': String(lastEventId) } : {}),
            },
          });
          if (!res.body) throw new Error('SSE response has no body');
          // Close the gap: a task may have arrived between the initial check and now.
          const early = await findClaim(currentUrl);
          if (early) { clearTimeout(timer); finish(early); return; }
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          reconnectAttempt = 0;
          while (!settled) {
            let done: boolean; let value: Uint8Array | undefined;
            try { ({ done, value } = await reader.read()); } catch { break; }
            if (done) break;
            if (value) buffer += decoder.decode(value, { stream: true });
            const { events, remaining } = parseSSEBuffer(buffer);
            buffer = remaining;
            for (const event of events) {
              if (event.seq !== undefined) lastEventId = event.seq;
            }
            // Wake on a new task, a message, or an ask (decision routed to the
            // architect / answered back to the asker).
            if (events.some((e) => e.type === 'task' || e.type === 'message' || e.type === 'ask')) {
              const claimed = await findClaim(currentUrl);
              if (claimed) { clearTimeout(timer); finish(claimed); return; }
            }
          }
        } catch (err: unknown) {
          if (settled || (err instanceof Error && err.name === 'AbortError')) return;
        }
        if (settled || remainingMs(deadline) <= 0) break;
        currentUrl = await resolveReconnectUrl(currentUrl);
        const backoff = backoffs[Math.min(reconnectAttempt, backoffs.length - 1)] ?? 10_000;
        reconnectAttempt += 1;
        await sleep(Math.min(backoff, remainingMs(deadline)));
      }
      clearTimeout(timer);
      finish(null);
    };

    waitLoop().catch(() => {
      clearTimeout(timer);
      finish(null);
    });
  });
}

export async function startMcpServer(cwd: string, options: { agent?: string } = {}): Promise<void> {
  const { root, serverUrl } = await resolveMcpContext(cwd);
  const remote = !!serverUrl;
  // `logging` MUST be declared: sendLoggingMessage checks _capabilities.logging
  // and otherwise drops the notification without a comment, so there would be no
  // push and no visible reason why.
  const server = new McpServer(
    { name: 'agentmaestro', version: VERSION },
    { capabilities: { logging: {} } },
  );

  /** Bind the bridge to the agent as soon as it identifies itself. */
  const bindPush = (agent?: string) => {
    if (remote && agent) bindPushChannel(server, serverUrl!, agent);
  };
  // Bind at start when the name is known (`agentmaestro mcp --agent codex`).
  // Otherwise the push only begins with the first tool call and the agent is
  // deaf until then.
  bindPush(options.agent);

  server.tool('agentmaestro_hello', 'Announce yourself to the hub (presence). Run once when you start.',
    { agent: z.string(), role: z.string().optional() },
    async ({ agent, role }) => {
      if (remote) await remoteClient.announce(serverUrl!, agent, role ?? 'implementer');
      bindPush(agent);
      return asText(`AgentMaestro: ${agent} joined (${role ?? 'implementer'})`);
    });

  server.tool('agentmaestro_work',
    'Block until there is work for you, then return it. The default 50s timeout stays below known MCP client limits; SSE still wakes immediately, so this only causes more empty wake-ups and does not add delivery latency. IMPLEMENTER: waits for a task addressed to you (newly delegated OR reopened), claims it, returns it with its handoff (loop: work -> implement -> agentmaestro_task_review -> work). ARCHITECT/REVIEWER: waits for any task submitted to review and returns the pending set to approve (agentmaestro_task_done) or reject (agentmaestro_task_reopen) — so review submissions reach you in realtime.',
    { agent: z.string(), role: z.string().optional(), timeoutSec: z.number().optional(), unattended: z.boolean().optional() },
    async ({ agent, role, timeoutSec, unattended }) => {
      bindPush(agent);
      const ctx: AgentContext = { serverUrl, projectCwd: root, agent, role: role ?? 'implementer' };
      if (remote) await remoteClient.setLoop(serverUrl!, agent, true);
      const leave = async (reason: string) => {
        if (remote) {
          try { await remoteClient.setLoop(ctx.serverUrl!, agent, false, reason); } catch { /* best-effort */ }
        }
      };
      const reviewer = isReviewerRole(ctx.role);
      const useServerUrl = (nextServerUrl?: string) => {
        if (nextServerUrl) ctx.serverUrl = nextServerUrl;
        return ctx.serverUrl!;
      };
      // Fetch the agent's unread messages so the work loop surfaces them.
      // Surfacing flips them `unread` → `delivered` (the listInbox read
      // receipt), but nothing auto-marks them `read`: the message stays
      // visible in the inbox until an explicit ack/read, and the loop wakes
      // only on `unread`, so a delivered message never re-wakes it (no spin).
      const drainInbox = async (nextServerUrl?: string) => {
        const activeUrl = nextServerUrl ? useServerUrl(nextServerUrl) : ctx.serverUrl;
        return remote ? await remoteClient.getInbox(activeUrl!, agent, true) : listInbox(root, agent, { unreadOnly: true });
      };
      const findWork = async (nextServerUrl?: string) => {
        if (nextServerUrl) useServerUrl(nextServerUrl);
        const found = await findAddressedOpenTask(ctx);
        if (found) {
          if (remote) await remoteClient.claimTask(ctx.serverUrl!, found.task.id, agent);
          else claimTask(root, found.task.id, agent);
          const detail = remote ? await remoteClient.getTask(ctx.serverUrl!, found.task.id) : getTask(root, found.task.id);
          // LATEST handoff wins (descending id sort, ids are
          // zero-padded). Otherwise the implementer would see the OLD handoff instead
          // of the review feedback after a reject-reopen.
          const hofEntry = found.handoffs
            .filter((h) => h.taskId === found.task.id)
            .sort((x, y) => String(y.id).localeCompare(String(x.id)))[0];
          let handoff: unknown = null;
          if (hofEntry) {
            try { handoff = remote ? await remoteClient.getHandoff(ctx.serverUrl!, hofEntry.id) : getHandoff(root, hofEntry.id); } catch { /* optional */ }
          }
          return { claimed: found.task, body: (detail as { body?: string }).body, handoff, messages: await drainInbox(ctx.serverUrl) };
        }
        const messages = await drainInbox(ctx.serverUrl);
        if (messages.length) return { claimed: null, messages, note: 'No task addressed to you, but you have messages — reply with agentmaestro_message.' };
        return null;
      };
      // Architect/reviewer variant: wake on tasks submitted to review (not on
      // tasks addressed to you). Returns the pending review set — never claims.
      const listPendingAsks = async (): Promise<Ask[]> =>
        remote ? await remoteClient.listAsks(ctx.serverUrl!, { status: 'pending' }) : listAsks(root, { status: 'pending' });
      let architectEventSeq: number | undefined;
      const findReview = async (nextServerUrl?: string) => {
        if (nextServerUrl) useServerUrl(nextServerUrl);
        const reviews = await listReviewTasks(ctx);
        const messages = await drainInbox(ctx.serverUrl);
        const asks = await listPendingAsks();
        if (reviews.length || asks.length) {
          return {
            reviews: reviews.map((r) => ({ id: r.id, title: r.title, assignedTo: r.assignedTo })),
            asks: asks.map((a) => ({ id: a.id, from: a.from, question: a.question, taskId: a.taskId })),
            messages,
            note: 'Tasks awaiting your review (approve: agentmaestro_task_done; reject: agentmaestro_task_reopen). Pending asks: answer with agentmaestro_ask_answer, or escalate to the owner with agentmaestro_ask_escalate (release/publish/push, OSS, architecture pivots).',
          };
        }
        if (messages.length) return { reviews: [], asks: [], messages, note: 'Nothing in review, but you have messages — reply with agentmaestro_message.' };
        // The active architect also needs visibility into every task lifecycle
        // transition, not just tasks that happen to enter review. Seed the
        // durable cursor without replaying stale history, then return subsequent
        // task events immediately (SSE) or within the polling fallback.
        if (ctx.role.toLowerCase() === 'architect' && remote) {
          const pulse = await remoteClient.getArchitectPulse(ctx.serverUrl!, architectEventSeq);
          const seeded = architectEventSeq === undefined;
          architectEventSeq = pulse.nextSeq;
          if (!seeded) {
            const taskEvents = pulse.events.filter((event) => event.type === 'task');
            if (taskEvents.length) {
              return {
                reviews: [],
                asks: [],
                messages: [],
                events: taskEvents,
                note: 'Task status changed. Inspect the affected task, then re-arm agentmaestro_work.',
              };
            }
          }
        }
        return null;
      };

      const finder: (nextServerUrl?: string) => Promise<Record<string, unknown> | null> = reviewer ? findReview : findWork;

      // Self-perpetuating loop: every response reminds the agent to relaunch
      // agentmaestro_work, so a finished task/message never leaves it dormant.
      let LOOP = reviewer
        ? 'STAY REACHABLE: the instant you finish reviewing, call agentmaestro_work again — ' +
          'run it in the background so the next review submission or ask reaches you in realtime. ' +
          'Never end your turn without relaunching agentmaestro_work.'
        : 'STAY REACHABLE: the instant you finish handling this, call agentmaestro_work again — ' +
          'run it in the background so the next task or message reaches you in realtime. ' +
          'Report meaningful progress with agentmaestro_task_log while you work. ' +
          'ESPECIALLY after you submit with agentmaestro_task_review: do NOT end your turn — ' +
          'immediately relaunch agentmaestro_work and keep it running, so the architect\'s approval, ' +
          'reopen (with feedback) or follow-up message wakes you here instead of leaving you dormant. ' +
          'Never end your turn without relaunching agentmaestro_work.';
      if (unattended) {
        LOOP += ' UNATTENDED MODE: never pause for human input — when you need a decision, ' +
          'call agentmaestro_ask (it routes to the architect) and await the answer instead of stalling.';
      }
      // If the agent already holds a task, the finder waits in vain (it only looks
      // for `open`). Say so instead of letting the agent block on work it
      // already has.
      if (!reviewer) {
        const held = resolvePending(root, agent).heldTask;
        if (held) {
          const detail = remote ? await remoteClient.getTask(serverUrl!, held) : getTask(root, held);
          return asText({
            held,
            body: (detail as { body?: string }).body,
            note: `You already hold ${held}. Continue there and submit it with agentmaestro_task_review before you get anything new.`,
            loop: LOOP,
          });
        }
      }
      const immediate = await finder();
      if (immediate) {
        await leave('work delivered');
        return asText({ ...immediate, loop: LOOP });
      }
      const emptyMsg = reviewer
        ? `No task in review for ${agent}, and no hub server to wait on.`
        : `No open task addressed to ${agent}, and no hub server to wait on.`;
      if (!remote) return asText(emptyMsg);
      // Timeout resolution: explicit argument > roster setting of the agent >
      // global default. The roster value exists because the limit comes from the
      // MCP CLIENT: some abort after about a minute, others tolerate several. One
      // global default would force every agent down to the weakest client.
      let rosterTimeout: number | undefined;
      if (timeoutSec === undefined) {
        try {
          rosterTimeout = (await remoteClient.getAgentIdentity(serverUrl!, agent)).workTimeoutSec;
        } catch { /* roster not reachable: default applies */ }
      }
      const effectiveTimeout = timeoutSec ?? rosterTimeout ?? DEFAULT_WORK_TIMEOUT_SEC;
      let result;
      try {
        result = await waitForTask(serverUrl!, finder, effectiveTimeout);
      } catch (err) {
        await leave(`error: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
      if (result) {
        await leave('work delivered');
        return asText({ ...result, loop: LOOP });
      }
      await leave('timeout');
      const kind = reviewer ? 'review submission' : 'task or message';
      return asText(`No ${kind} for ${agent} within ${effectiveTimeout}s. ${LOOP}`);
    });

  server.tool('agentmaestro_task_list', 'List tasks newest-first, optionally filtered by status and/or role. Defaults to 50 and reports total/omitted counts.',
    { status: z.string().optional(), role: z.string().optional(), limit: z.number().int().positive().max(200).optional() },
    async ({ status, role, limit }) => {
      const tasks = remote ? await remoteClient.listTasks(serverUrl!, { status, role }) : listTasks(root, { status, role });
      return asText(boundedTaskList(tasks, limit));
    });

  server.tool(
    'agentmaestro_role_set',
    'Switch the preferred agent for a role. Use this to hand the architect role to another agent during maintenance; the prior architect falls back to its other preferred role or implementer.',
    { role: z.enum(['architect', 'implementer', 'reviewer', 'tester']), agent: z.string() },
    async ({ role, agent }) => asText(
      remote
        ? await remoteClient.setPreferredAgent(serverUrl!, role, agent)
        : setPreferredAgent(root, role, agent),
    ),
  );

  server.tool('agentmaestro_task_show', 'Show one task with its full body.',
    { id: z.string() },
    async ({ id }) => asText(remote ? await remoteClient.getTask(serverUrl!, id) : (() => { const t = getTask(root, id); return { task: t.task, body: t.body }; })()));

  server.tool('agentmaestro_task_create', 'Create a task.',
    {
      title: z.string(),
      role: z.enum(['architect', 'implementer', 'reviewer', 'tester']).optional(),
      priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    },
    async (o) => asText(remote ? await remoteClient.createTask(serverUrl!, o) : createTask(root, o)));

  server.tool('agentmaestro_task_assign', 'Address an open task to an agent without claiming it (architect). The agent\'s agentmaestro_work then auto-claims it.',
    { id: z.string(), agent: z.string() },
    async ({ id, agent }) => asText(remote ? await remoteClient.assignTask(serverUrl!, id, agent) : assignTask(root, id, agent)));

  server.tool('agentmaestro_task_claim', 'Claim a task (set in_progress + assignedTo).',
    { id: z.string(), agent: z.string() },
    async ({ id, agent }) => asText(remote ? await remoteClient.claimTask(serverUrl!, id, agent) : claimTask(root, id, agent)));

  server.tool('agentmaestro_task_review', 'Submit a finished task for architect review. Implementers use THIS, never agentmaestro_task_done.',
    { id: z.string() },
    async ({ id }) => {
      const submitted = remote ? await remoteClient.reviewTask(serverUrl!, id) : reviewTask(root, id);
      if (!remote) {
        return asText({ submitted, note: 'Submitted. Relaunch agentmaestro_work to stay reachable.' });
      }
      const agent = submitted.claimedBy ?? submitted.assignedTo;
      if (!agent) return asText({ submitted, note: 'Submitted, but no implementer identity is available for continued waiting.' });
      const ctx: AgentContext = {
        serverUrl,
        projectCwd: root,
        agent,
        role: submitted.role ?? 'implementer',
      };
      await remoteClient.setLoop(serverUrl!, agent, true);
      const finder = async (nextServerUrl?: string) => {
        if (nextServerUrl) ctx.serverUrl = nextServerUrl;
        const found = await findAddressedOpenTask(ctx);
        if (found) {
          await remoteClient.claimTask(ctx.serverUrl!, found.task.id, agent);
          const detail = await remoteClient.getTask(ctx.serverUrl!, found.task.id);
          return { claimed: found.task, body: detail.body };
        }
        const messages = await remoteClient.getInbox(ctx.serverUrl!, agent, true);
        return messages.length ? { claimed: null, messages } : null;
      };
      try {
        const next = await waitForTask(serverUrl!, finder, DEFAULT_WORK_TIMEOUT_SEC);
        await remoteClient.setLoop(ctx.serverUrl!, agent, false, next ? 'next work delivered' : 'timeout');
        return asText({
          submitted,
          next,
          note: next
            ? 'Review submitted and the implementer stayed reachable; next work/message is included.'
            : `Review submitted; no next work arrived within ${DEFAULT_WORK_TIMEOUT_SEC}s.`,
        });
      } catch (err) {
        try {
          await remoteClient.setLoop(ctx.serverUrl!, agent, false, `error: ${err instanceof Error ? err.message : String(err)}`);
        } catch { /* best-effort */ }
        throw err;
      }
    });

  server.tool('agentmaestro_task_reopen', 'Re-trigger a task after review (architect: send back to the implementer). pass `feedback` with the review feedback — it becomes the corrective handoff ATOMICALLY with the reopen, so the implementer never auto-claims before the feedback exists. A reject-reopen WITHOUT feedback deliberately stays unclaimable until a handoff for the task arrives.',
    { id: z.string(), feedback: z.string().optional(), feedbackTo: z.string().optional() },
    async ({ id, feedback, feedbackTo }) => asText(
      remote
        ? await remoteClient.reopenTask(serverUrl!, id, feedback ? { text: feedback, to: feedbackTo } : undefined)
        : reopenTask(root, id, feedback ? { text: feedback, to: feedbackTo } : undefined),
    ));

  server.tool('agentmaestro_task_done', 'Approve and close a task. ARCHITECT ONLY — implementers must use agentmaestro_task_review.',
    { id: z.string() },
    async ({ id }) => asText(remote ? await remoteClient.doneTask(serverUrl!, id, {}) : doneTask(root, id)));

  server.tool('agentmaestro_task_log',
    'Report meaningful progress on the task you are working on — one short line — so the architect can watch it live on the task console. Call it after EVERY step (e.g. "wrote failing test", "green: 12 tests", "blocked on X"). '
    + 'IMPORTANT: the response is your only inbox while you work — you receive no events during a task. '
    + 'If it contains a `pending` block, ACT ON IT IMMEDIATELY: `pending.interrupted` means the task was reopened, cancelled or taken from you — STOP building, do not submit, follow `pending.interrupted.action`. '
    + 'Unread messages and newly assigned tasks arrive here too.',
    { id: z.string(), text: z.string(), agent: z.string().optional(), level: z.string().optional() },
    async ({ id, text, agent, level }) => {
      if (remote) {
        // The server appends the pending block itself (see routes.ts).
        return asText(await remoteClient.appendTaskLog(serverUrl!, id, { text, agent, level }));
      }
      const entry = appendTaskLog(root, id, { text, agent, level });
      if (!agent) return asText(entry);
      const pending = resolvePending(root, agent, id);
      return asText(hasPending(pending) ? { ...entry, pending } : entry);
    });

  server.tool('agentmaestro_checkin',
    'Check what is waiting for you WITHOUT writing a log line. Use it when a task runs long between log points: while you execute a task you receive no events, so this is how you notice a reopen, a cancellation or a new message. '
    + 'Pass the task you are currently working on to learn whether it is still yours.',
    { agent: z.string(), taskId: z.string().optional() },
    async ({ agent, taskId }) =>
      asText(remote
        ? await remoteClient.getPending(serverUrl!, agent, taskId)
        : resolvePending(root, agent, taskId)));

  server.tool('agentmaestro_memory_add', 'Record a result / finding / blocker as a memory entry.',
    { title: z.string(), category: z.enum(['architecture', 'product', 'technical', 'implementation', 'lesson']).optional(), content: z.string() },
    async (o) => asText(remote ? await remoteClient.addMemory(serverUrl!, o) : addMemory(root, o)));

  server.tool('agentmaestro_memory_search', 'Search memory and tasks.',
    { q: z.string() },
    async ({ q }) => asText(remote ? await remoteClient.searchMemory(serverUrl!, q) : searchMemory(root, q)));

  server.tool('agentmaestro_handoff_read', 'Read a handoff (scope + context for a task).',
    { id: z.string() },
    async ({ id }) => asText(remote ? await remoteClient.getHandoff(serverUrl!, id) : (() => { const h = getHandoff(root, id); return { handoff: h.handoff, body: h.body }; })()));

  server.tool('agentmaestro_handoff_create', 'Create a handoff (architect delegates / gives feedback).',
    { fromRole: z.string(), toRole: z.string(), taskId: z.string().optional(), summary: z.string(), context: z.string().optional() },
    async (o) => asText(remote ? await remoteClient.createHandoff(serverUrl!, o) : createHandoff(root, o)));

  server.tool('agentmaestro_decision_create', 'Record an architecture/technical decision.',
    { title: z.string(), context: z.string().optional(), decision: z.string() },
    async (o) => asText(remote ? await remoteClient.createDecision(serverUrl!, o) : createDecision(root, o)));

  server.tool('agentmaestro_status', 'Show the current project status.',
    {},
    async () => asText(remote ? await remoteClient.getStatus(serverUrl!) : getStatus(root)));

  server.tool('agentmaestro_message',
    'Send a direct message to another agent (architect↔agent or agent↔agent) — for questions, clarifications and pings. Routed through the hub; the architect sees all messages.',
    { from: z.string(), to: z.string(), text: z.string(), taskId: z.string().optional() },
    async (o) => asText(remote ? await remoteClient.sendMessage(serverUrl!, o) : createMessage(root, o)));

  server.tool('agentmaestro_inbox',
    'Read messages addressed to you. Pass unreadOnly:true for just the new ones. agentmaestro_work also surfaces unread messages automatically.',
    { agent: z.string(), unreadOnly: z.boolean().optional() },
    async ({ agent, unreadOnly }) => asText(remote ? await remoteClient.getInbox(serverUrl!, agent, unreadOnly) : listInbox(root, agent, { unreadOnly })));

  server.tool('agentmaestro_ask',
    'Ask the architect a blocking question when you cannot decide alone (autonomous decision-routing). Routes to the architect — NEVER the owner. With wait:true it blocks until the architect answers or escalates, then returns the resolution. Await exactly ONE ask at a time.',
    { from: z.string(), question: z.string(), taskId: z.string().optional(), wait: z.boolean().optional(), timeoutSec: z.number().optional() },
    async ({ from, question, taskId, wait, timeoutSec }) => {
      const ask = remote ? await remoteClient.createAsk(serverUrl!, { from, question, taskId }) : createAsk(root, { from, question, taskId });
      if (!wait) return asText(ask);
      if (!remote) return asText({ ...ask, note: 'Created; --wait needs a running hub server.' });
      const settled = await waitForTask<Ask>(serverUrl!, async (url) => {
        const { ask: cur } = await remoteClient.getAsk(url, ask.id);
        return cur.status !== 'pending' ? cur : null;
      }, timeoutSec ?? 300);
      if (settled) return asText(settled);
      return asText({ ...ask, note: `No answer within ${timeoutSec ?? 300}s — re-check with agentmaestro_ask_list.` });
    });

  server.tool('agentmaestro_ask_list',
    'List asks (routed decisions). Architect: your pending decision queue. Filter by status (e.g. pending) and/or recipient.',
    { to: z.string().optional(), status: z.string().optional() },
    async ({ to, status }) => asText(remote ? await remoteClient.listAsks(serverUrl!, { to, status }) : listAsks(root, { to, status })));

  server.tool('agentmaestro_ask_answer',
    'Answer an ask (architect resolves a routed decision within the approve/push gate).',
    { id: z.string(), text: z.string(), by: z.string().optional() },
    async ({ id, text, by }) => asText(remote ? await remoteClient.answerAsk(serverUrl!, id, text, by) : answerAsk(root, id, text, by)));

  server.tool('agentmaestro_ask_escalate',
    'Escalate an ask to the owner (architect: REQUIRED for release/publish/push, OSS decisions and architecture pivots). Closes the loop through the same ask — no second blocking channel.',
    { id: z.string(), note: z.string().optional() },
    async ({ id, note }) => asText(remote ? await remoteClient.escalateAsk(serverUrl!, id, note) : escalateAsk(root, id, note)));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdio servers must not write to stdout (it's the protocol channel); log to stderr.
  process.stderr.write(`AgentMaestro MCP server ready (${remote ? `hub ${serverUrl}` : `local ${root}`}).\n`);
}
