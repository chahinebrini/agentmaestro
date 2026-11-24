import { loadConfig } from '../../core/config.js';
import { resolveAgentName } from '../../core/services/identityService.js';
import { resolvePending } from '../../core/services/checkinService.js';
import { remoteClient } from '../remoteClient.js';

/**
 * `agentmaestro start <agent>`: the ONE command that begins a fresh agent session.
 *
 * Instead of copying a block of text into every session, this command prints the
 * binding briefing itself, including whatever is currently waiting for the agent.
 * The human types one line, the agent reads the rest here.
 *
 * Deliberately plain text (no JSON): the output ends up in the context of an LLM
 * agent and has to be readable as an instruction.
 */

export interface StartAgentOptions {
  serverUrl?: string;
  projectCwd: string;
  agent: string;
  role?: string;
}

/** The binding briefing. Used by `agentmaestro start` AND by the SessionStart hook.
 *  Both MUST print the same text, otherwise an auto-started agent works by
 *  outdated rules. */
export function agentBriefing(agent: string, role: string): string {
  return [
    `You are "${agent}" in AgentMaestro (role: ${role}).`,
    '',
    'HOW YOU WORK:',
    '1. FIRST ACTION, before anything else: start the work loop as a BACKGROUND',
    '   TASK OF YOUR OWN ENVIRONMENT (so that YOU are notified when it ends),',
    '   NOT as a tool call within the turn:',
    `     agentmaestro work --agent ${agent} --role ${role}`,
    '   WITHOUT --timeout: the CLI worker then waits indefinitely and only ends',
    '   when there is work for you. Its exit wakes you, which is the whole point.',
    '   A tool call dies with your turn, a background task does not.',
    '   Once it has delivered something: work on it AND restart the worker.',
    `   (Fallback if your host has no background tasks: the tool`,
    `   agentmaestro_work(agent="${agent}", role="${role}"), WITHOUT timeoutSec;`,
    '   the right wait time is in the roster and an explicit argument would',
    '   override it.)',
    '2. Your assignment is ALWAYS in the handoff of the task. Read it before you build.',
    `3. Log after every step: agentmaestro_task_log(id, text, agent="${agent}").`,
    '',
    'YOU GET PUSHED, even without a running tool call:',
    'The AgentMaestro bridge sends you MCP notifications as soon as something is',
    'pending for you: a new or returned task, a message, an answered question, a',
    'cancellation. These are BINDING: react immediately instead of waiting. If it',
    'is a cancellation or a return, stop and do not submit.',
    '',
    'IN ADDITION (a safety net, not a replacement): the RESPONSE of',
    'agentmaestro_task_log carries a `pending` block when something is open. Logging',
    'stays mandatory: it is your second receiving channel and shows your progress.',
    '',
    '  - If the response contains `pending.interrupted`, the task was returned,',
    '    cancelled or taken away from you: stop IMMEDIATELY, do NOT submit, and',
    '    follow `pending.interrupted.action`.',
    '  - If it contains unread messages: read and answer them with agentmaestro_inbox.',
    `  - For long stretches without a log line: agentmaestro_checkin(agent="${agent}", taskId="<your task>").`,
    '',
    'AFTER SUBMITTING:',
    'agentmaestro_task_review RELEASES YOU. The work is then with the architect and you',
    'may take the next task right away. If the architect rejects it, it comes back',
    'ASSIGNED to you (not claimed) and is picked up as soon as you are free. NEVER',
    'submit incomplete work just to free yourself: the review checks what is',
    'actually finished. Stay in the loop, you will be woken.',
    '',
    'LIMITS: you NEVER mark anything done yourself (that is the architect\'s gate).',
    'You never push without approval. If something is unclear, use agentmaestro_ask',
    'instead of guessing.',
  ].join('\n');
}

/**
 * The architect starts differently from an implementer: it cannot block in
 * `agentmaestro_work` because it is the human's interactive counterpart, so polling
 * is the right way for it. Its session start is a status report, not a loop entry.
 */
function architectBriefing(agent: string): string {
  return [
    `You are "${agent}", the architect in AgentMaestro.`,
    '',
    'HOW YOU DIFFER FROM IMPLEMENTERS:',
    'You do NOT enter agentmaestro_work. A blocking loop is impossible for you because',
    'you talk to the human at the same time. Instead you check the state yourself',
    'ON EVERY TURN:',
    '  GET /architect/pulse?since=<nextSeq>  → reviews, dormant agents,',
    '  new messages, changes. Small enough for every turn.',
    '',
    'YOUR GATES:',
    '  - Review/approve is YOUR gate. You do not ask anyone for permission.',
    '  - Pushes, release builds and fundamental decisions belong to the human.',
    '  - Whatever is in `review` waits for YOU: report it unprompted.',
    '  - Agents with an open review are FREE for the next task: only `in_progress`',
    '    binds. Your reopen goes back to the agent as assigned and is picked up as',
    '    soon as it is free.',
    '',
    'WHEN SOMETHING LOOKS SILENT:',
    'A working agent receives nothing; it is deaf until its next check-in. So "no',
    'log for X" does not mean "dead". Check the task log before you declare anyone',
    'dormant.',
  ].join('\n');
}

async function architectHealthReport(serverUrl: string | undefined): Promise<string[]> {
  const out: string[] = [];
  if (!serverUrl) {
    out.push('HUB: no server reachable, local file mode.');
    return out;
  }
  try {
    const health = await remoteClient.getHealth(serverUrl);
    const c = health.counts;
    out.push(`HUB: ${health.status} · v${health.version} · up ${Math.round(health.uptimeSec / 60)} min`);
    out.push(`BOARD: ${c.open} open · ${c.inProgress} in progress · ${c.review} in review`);

    const busy = health.agents.filter((a) => a.state === 'busy');
    const waiting = health.agents.filter((a) => a.pendingCount > 0 && a.state !== 'busy');
    if (busy.length) {
      out.push('IN PROGRESS:');
      for (const a of busy) {
        const deaf = a.deafForSec != null ? ` · no check-in for ${Math.round(a.deafForSec / 60)} min` : '';
        out.push(`  ${a.name} → ${a.taskId ?? '?'}${deaf}`);
      }
    }
    if (waiting.length) {
      out.push('WAITING TO BE PICKED UP:');
      for (const a of waiting) out.push(`  ${a.name}: ${a.pendingCount} Task(s)`);
    }
    if (c.review > 0) out.push(`${c.review} task(s) await YOUR review: do those first.`);
    if (!busy.length && !waiting.length && !c.review) out.push('Nothing is stuck. Clean start.');
  } catch {
    out.push('HUB: not reachable. Is `agentmaestro server start` running in the project root?');
  }
  return out;
}

/** Returns the resolved role so the caller knows whether implementer onboarding
 *  (claiming a task) should follow. */
export async function startAgentSession(options: StartAgentOptions): Promise<string> {
  const { projectCwd, serverUrl } = options;

  let agent = options.agent;
  let role = options.role;

  // A role name is also a stable session entry point. This lets the human use
  // `agentmaestro start architect` without knowing whether Claude, Codex, or a
  // future agent currently holds that role.
  if (!role && serverUrl) {
    try {
      const roles = await remoteClient.listRoles(serverUrl);
      const requestedRole = Object.keys(roles).find(
        (name) => name.toLowerCase() === options.agent.toLowerCase(),
      );
      if (requestedRole) {
        role = requestedRole;
        agent = roles[requestedRole].preferredAgent;
      }
    } catch {
      // Hub not reachable: the local config is tried below.
    }
  }

  if (!role) {
    try {
      const config = loadConfig(projectCwd);
      const requestedRole = Object.keys(config.roles ?? {}).find(
        (name) => name.toLowerCase() === options.agent.toLowerCase(),
      );
      if (requestedRole) {
        role = requestedRole;
        agent = config.roles[requestedRole].preferredAgent;
      }
    } catch {
      // No local config: continue with normal agent resolution.
    }
  }

  // ALWAYS take the role from the hub's roster when one is reachable: the server
  // holds the truth. The local path only applies without a hub; otherwise the
  // result would depend on the directory the command was started from.
  if (!role && serverUrl) {
    try {
      const health = await remoteClient.getHealth(serverUrl);
      const match = health.agents.find((a) => a.name.toLowerCase() === agent.toLowerCase());
      if (match) {
        agent = match.name;
        role = match.role;
      }
    } catch {
      // Hub not reachable: local path below.
    }
  }

  if (!role) {
    try {
      agent = resolveAgentName(projectCwd, options.agent);
      const config = loadConfig(projectCwd);
      const architect = config.roles?.architect?.preferredAgent;
      role = agent === architect ? 'architect' : (config.agents?.[agent]?.role ?? 'implementer');
    } catch {
      role = 'implementer';
    }
  }

  if (serverUrl) {
    try {
      await remoteClient.announce(serverUrl, agent, role);
    } catch {
      // Presence is best-effort: an unreachable hub must not prevent the start,
      // the briefing applies anyway.
    }
  }

  // Architect: status report instead of entering the loop.
  if (role === 'architect') {
    console.log(architectBriefing(agent));
    console.log('');
    for (const line of await architectHealthReport(serverUrl)) console.log(line);
    return 'architect';
  }

  console.log(agentBriefing(agent, role ?? "implementer"));

  // What is pending right now? So the session does not enter the loop blindly.
  try {
    const pending = serverUrl
      ? ((await remoteClient.getPending(serverUrl, agent)) as ReturnType<typeof resolvePending>)
      : resolvePending(projectCwd, agent);
    const lines: string[] = [];
    // First and most prominently: a task already held. Otherwise the agent waits
    // for new work after a restart while its own sits idle.
    if (pending.heldTask) {
      lines.push(`YOU ALREADY HOLD ${pending.heldTask}: continue THERE and submit it before you start anything new.`);
    }
    if (pending.waitingTasks.length) lines.push(`Open for you: ${pending.waitingTasks.join(', ')}`);
    if (pending.awaitingReview.length) lines.push(`Awaiting architect review: ${pending.awaitingReview.join(', ')}`);
    if (pending.unreadCount) lines.push(`Unread messages: ${pending.unreadCount}`);
    console.log('');
    console.log(lines.length ? `CURRENT:\n  ${lines.join('\n  ')}` : 'CURRENT: nothing open. Enter the loop and wait.');
  } catch {
    console.log('');
    console.log('CURRENT: status not available. Enter the loop anyway.');
  }
  return role ?? 'implementer';
}
