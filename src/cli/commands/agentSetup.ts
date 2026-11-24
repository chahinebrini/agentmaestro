import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { findProjectRoot } from '../../core/paths.js';
import { agentBriefing } from './startAgent.js';
import { workAgent } from './work.js';
import type { AgentContext } from './start.js';
import { remoteClient } from '../remoteClient.js';
import { upsertBlock } from '../../core/managedBlock.js';
import { readJsonObject, writeFileAtomic } from '../../core/safeWrite.js';
import type { TeamView } from '../../core/services/teamService.js';

/**
 * Auto-start: make an agent enter the agentmaestro work-loop the moment its CLI
 * session starts — no manual "call agentmaestro_work" needed.
 *
 * Every supported CLI exposes a `SessionStart` lifecycle hook whose command runs
 * `agentmaestro hook-context`, which prints the work-loop instruction. Codex also
 * gets a `Stop` hook that waits in `agentmaestro work` and uses Codex's native
 * continuation decision to wake the same thread. We write hooks to the RIGHT
 * place per CLI:
 *   - Claude Code  → `.claude/settings.json`      (project, or ~/ with --user)
 *   - Codex        → `~/.codex/config.toml`        (global; TUI SessionStart hook)
 *   - Kimi Code    → `~/.kimi-code/config.toml`    (global; SessionStart hook)
 *
 * Honest limits: SessionStart context is a strong NUDGE the model reads, not a
 * hard directive it must obey. Codex fires the hook in interactive TUI sessions
 * from the global config; Kimi fires the command on SessionStart but its docs
 * don't confirm stdout is injected as context — so for Kimi the guide (KIMI.md)
 * still reinforces it. The old behaviour (Claude-only, codex/kimi guide-text) is
 * replaced by real hooks for all three.
 */

export interface SetupOptions { agent: string; role: string; cli: string; user?: boolean }

/** Role and CLI of a team member, with explicit overrides. */
export function resolveSetup(
  team: Pick<TeamView, 'agents'>,
  name: string,
  overrides: { role?: string; cli?: string; user?: boolean } = {},
): SetupOptions {
  const key = name.toLowerCase();
  const member = team.agents.find((a) => a.name.toLowerCase() === key || a.aliases.some((alias) => alias.toLowerCase() === key));
  if (!member) throw new Error(`"${name}" is not on the team. Add it first: agentmaestro team add ${name} --cli <cli>`);
  return { agent: member.name, role: overrides.role ?? member.role, cli: overrides.cli ?? member.cli ?? 'other', user: overrides.user };
}

/** Printed by the SessionStart hook → injected as session context. */
export function hookContext(opts: { agent: string; role: string }): void {
  const { agent, role } = opts;
  // Print the same text as `agentmaestro start`. For many sessions the hook is the
  // ONLY entry point (Codex/Kimi start automatically); a separate, older text
  // here would leave auto-started agents unaware of the check-in channel.
  process.stdout.write(`${agentBriefing(agent, role)}\n`);
}

/**
 * Codex-native wake adapter. A host-managed `Stop` hook can continue the same
 * thread with `decision:block`, so it may safely wait in `agentmaestro work`
 * without relying on a detached PTY or MCP logging to wake the model.
 */
export async function codexStopHook(ctx: AgentContext): Promise<void> {
  const lines: string[] = [];
  let failed = false;
  const originalLog = console.log;
  const originalError = console.error;
  const capture = (...args: unknown[]) => {
    lines.push(args.map((v) => typeof v === 'string' ? v : JSON.stringify(v)).join(' '));
  };

  console.log = capture;
  console.error = capture;
  try {
    if (ctx.role.toLowerCase() === 'architect') await waitForArchitectChange(ctx);
    else await workAgent(ctx);
  } catch (err) {
    failed = true;
    capture(`AgentMaestro: Stop hook failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }

  const reason = [
    ...lines,
    '',
    'AgentMaestro woke you through the host. Work on the delivered task/message now.',
    'When this turn ends, the Stop hook arms the work loop again automatically.',
  ].join('\n').trim();
  if (failed || lines.some((line) =>
    line.includes('and no server to wait on') || line.includes('no server available for architect')
  )) {
    process.stdout.write(`${JSON.stringify({ continue: false, stopReason: reason })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
}

async function waitForArchitectChange(ctx: AgentContext): Promise<void> {
  if (!ctx.serverUrl) {
    console.log(`AgentMaestro: no server available for architect ${ctx.agent}.`);
    return;
  }

  let pulse = await remoteClient.getArchitectPulse(ctx.serverUrl);
  let seq = pulse.nextSeq; // Seed only: do not replay stale historical events.
  console.log(`AgentMaestro: architect ${ctx.agent} waiting for reviews, messages, questions or task status changes…`);

  for (;;) {
    const [reviews, messages, asks, nextPulse] = await Promise.all([
      remoteClient.listTasks(ctx.serverUrl, { status: 'review' }),
      remoteClient.getInbox(ctx.serverUrl, ctx.agent, true),
      remoteClient.listAsks(ctx.serverUrl, { status: 'pending' }),
      remoteClient.getArchitectPulse(ctx.serverUrl, seq),
    ]);
    seq = nextPulse.nextSeq;
    const taskEvents = nextPulse.events.filter((event) => event.type === 'task');
    if (reviews.length || messages.length || asks.length || taskEvents.length) {
      if (reviews.length) console.log(`Reviews: ${reviews.map((task) => task.id).join(', ')}`);
      for (const message of messages) console.log(`Message ${message.id} from ${message.from}: ${message.text}`);
      for (const ask of asks) console.log(`Question ${ask.id} from ${ask.from}: ${ask.question}`);
      for (const event of taskEvents) {
        console.log(`Task status: ${event.id} → ${event.status ?? event.action}${event.assignedTo ? ` @${event.assignedTo}` : ''}`);
      }
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

// Codex/Kimi configs are TOML; we only own a marked block in them. A `[[hooks…]]`
// header at the end starts its own table-array element, so appending is valid TOML.
const TOML_MARKERS = {
  start: '# >>> agentmaestro autostart (managed, do not edit inside) >>>',
  end: '# <<< agentmaestro autostart (managed) <<<',
};

function upsertMarkerBlock(path: string, block: string): void {
  const before = existsSync(path) ? readFileSync(path) : undefined;
  let after: Buffer;
  try {
    after = upsertBlock(before, block, TOML_MARKERS);
  } catch (err) {
    throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!before?.equals(after)) writeFileAtomic(path, after);
}

// ─── Per-CLI writers ─────────────────────────────────────────────────────────

function setupClaude(cwd: string, opts: { agent: string; role: string; user?: boolean }, out: (s: string) => void): void {
  const base = opts.user ? homedir() : (findProjectRoot(cwd) ?? cwd);
  const dir = join(base, '.claude');
  const settingsPath = join(dir, 'settings.json');
  const command = `agentmaestro hook-context --agent ${opts.agent} --role ${opts.role}`;
  const hookGroup = { matcher: 'startup|resume', hooks: [{ type: 'command', command }] };

  const settings = readJsonObject(settingsPath) as { hooks?: { SessionStart?: unknown[] } };
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks.SessionStart)) settings.hooks.SessionStart = [];

  // Idempotent: drop any prior agentmaestro hook (identified by the command), re-add.
  settings.hooks.SessionStart = (settings.hooks.SessionStart as Array<{ hooks?: Array<{ command?: string }> }>).filter(
    (g) => !(g?.hooks ?? []).some((h) => typeof h?.command === 'string' && h.command.includes('agentmaestro hook-context')),
  );
  (settings.hooks.SessionStart as unknown[]).push(hookGroup);

  writeFileAtomic(settingsPath, JSON.stringify(settings, null, 2) + '\n');

  out(`AgentMaestro: Claude Code auto-start hook written -> ${settingsPath}`);
  out(`  New Claude Code sessions ${opts.user ? '(all projects)' : 'in this project'} start as "${opts.agent}" (${opts.role}) and enter the work loop.`);
  out('  Note: SessionStart context is a strong nudge, not a hard guarantee.');
}

export function codexHookBlock(agent: string, role: string): string {
  // Deliberately omit --role: the active role is resolved from AgentMaestro on
  // every hook run, so switching codex implementer ↔ architect takes effect
  // in the next continuation without reinstalling the hook.
  const startCommand = `agentmaestro hook-context --agent ${agent}`;
  const stopCommand = `agentmaestro hook-stop --agent ${agent}`;
  return (
    `[[hooks.SessionStart]]\n` +
    `matcher = "startup|resume"\n\n` +
    `[[hooks.SessionStart.hooks]]\n` +
    `type = "command"\n` +
    `command = ${JSON.stringify(startCommand)}\n` +
    `timeout = 30\n` +
    `statusMessage = "AgentMaestro auto-start (${agent})"\n\n` +
    `[[hooks.Stop]]\n\n` +
    `[[hooks.Stop.hooks]]\n` +
    `type = "command"\n` +
    `command = ${JSON.stringify(stopCommand)}\n` +
    `timeout = 86400\n` +
    `statusMessage = "AgentMaestro: waiting for work for ${agent}"`
  );
}

function setupCodex(opts: { agent: string; role: string }, out: (s: string) => void): void {
  const path = join(homedir(), '.codex', 'config.toml');
  const block = codexHookBlock(opts.agent, opts.role);
  upsertMarkerBlock(path, block);
  out(`AgentMaestro: Codex auto-start hook written -> ${path}`);
  out(`  New Codex TUI sessions start as "${opts.agent}" (${opts.role}).`);
  out('  The Stop hook waits in agentmaestro work and resumes this thread natively when work arrives.');
}

function setupKimi(opts: { agent: string; role: string }, out: (s: string) => void): void {
  const home = process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
  const path = join(home, 'config.toml');
  const command = `agentmaestro hook-context --agent ${opts.agent} --role ${opts.role}`;
  const block =
    `[[hooks]]\n` +
    `event = "SessionStart"\n` +
    `command = ${JSON.stringify(command)}\n` +
    `timeout = 30`;
  upsertMarkerBlock(path, block);
  out(`AgentMaestro: Kimi auto-start hook written -> ${path}`);
  out(`  New Kimi Code sessions run the work-loop nudge on SessionStart as "${opts.agent}" (${opts.role}).`);
  out('  Note: Kimi fires the hook command; if it does not inject stdout as context, KIMI.md still nudges agentmaestro_work.');
}

export function agentSetup(cwd: string, opts: SetupOptions): void {
  const out = (s: string) => process.stdout.write(s + '\n');
  if (opts.cli === 'claude') setupClaude(cwd, opts, out);
  else if (opts.cli === 'codex') setupCodex(opts, out);
  else if (opts.cli === 'kimi') setupKimi(opts, out);
  else out(`AgentMaestro: no start hook for this CLI. Run in its session: agentmaestro start ${opts.agent}`);
}
