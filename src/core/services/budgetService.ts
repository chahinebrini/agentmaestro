import { getTask, listTasks } from './taskService.js';
import { listHandoffs } from './handoffService.js';
import { listMessages } from './messageService.js';
import { loadConfig } from '../config.js';
import { getRoster, type RosterEntry } from './rosterService.js';

/**
 * Token & cost accounting for the board.
 *
 * Honest by construction: external coding CLIs (Claude Code / Codex / Kimi) do
 * NOT report their own token usage back to the hub, so we cannot show a metered
 * ground truth for them. Instead we combine two clearly-labelled sources:
 *
 *   1. REAL   — `doneTokens` recorded on a task (via `task done --tokens`).
 *   2. EST.   — an estimate derived from time-on-task: an active agent burns
 *               roughly TOKENS_PER_ACTIVE_MIN while a task sits in_progress /
 *               review, capped aggressively so stale status does not dominate.
 *               Done tasks without a recorded count fall back to their total
 *               active span with a separate cap.
 *
 * Every estimated figure is flagged `estimated:true` so the UI can mark it
 * with a "~" — no silent fabrication.
 */

/** Tokens a working agent is assumed to spend per active minute (estimate). */
export const TOKENS_PER_ACTIVE_MIN = 3000;

/**
 * Hard cap on ESTIMATED done-task minutes. Wall-clock time-in-state is a
 * bad proxy for actual compute: a task can sit "in review" or "done" for days
 * while the real work was minutes. Without this cap a task open for 12 days
 * would estimate ~50M tokens. A single coding task rarely exceeds ~45 min of
 * genuine agent work, so we clamp there — real recorded tokens/duration are
 * always used in preference and are never capped.
 */
export const MAX_ACTIVE_MIN_PER_TASK = 45;

/**
 * Active in_progress/review tasks are the least reliable source: external
 * agents can stay in a state for hours/days while doing no compute. Keep the
 * live estimate useful without letting one stale task flatten the distribution.
 */
export const MAX_LIVE_ESTIMATE_MIN_PER_TASK = 12;

/**
 * Estimated tokens per architect/coordination action (review, handoff,
 * message, done/reopen decision). The architect rarely OWNS tasks, so without
 * this their work was invisible in the report. ≈ 30s of active
 * work per action — deliberately rough and flagged estimated like the rest.
 */
export const TOKENS_PER_COORDINATION_ACTION = 1500;

/** USD → EUR display rate (rough, labelled approximate in the UI). */
const USD_TO_EUR = 0.92;

/**
 * Blended USD price per 1M tokens per model family (≈ 75% input / 25% output of
 * each vendor's published rate). Deliberately conservative and clearly an
 * estimate — used only for a directional cost figure, never billing.
 */
const MODEL_PRICING: Array<{ match: RegExp; usdPerMTok: number }> = [
  { match: /opus/i, usdPerMTok: 30 },
  { match: /sonnet/i, usdPerMTok: 6 },
  { match: /haiku/i, usdPerMTok: 1.6 },
  { match: /gpt-?5|codex|o[34]/i, usdPerMTok: 3.4 },
  { match: /kimi/i, usdPerMTok: 1.1 },
];
const DEFAULT_USD_PER_MTOK = 4;

function usdPerMTok(model?: string): number {
  if (!model) return DEFAULT_USD_PER_MTOK;
  for (const p of MODEL_PRICING) if (p.match.test(model)) return p.usdPerMTok;
  return DEFAULT_USD_PER_MTOK;
}

function costEur(tokens: number, model?: string): number {
  return (tokens / 1_000_000) * usdPerMTok(model) * USD_TO_EUR;
}

interface TaskTokens {
  tokens: number;
  estimated: boolean;
}

/** Tokens attributable to a single task, real if recorded else time-estimated. */
function tokensForTask(cwd: string, id: string, status: string, createdAt: string, updatedAt: string): TaskTokens {
  const now = Date.now();
  const created = Date.parse(createdAt);
  const updated = Date.parse(updatedAt || createdAt);

  let ms = 0;
  if (status === 'done') {
    // Prefer real recorded figures; only these agents' actual numbers are exact.
    try {
      const { task } = getTask(cwd, id);
      if (typeof task.doneTokens === 'number' && task.doneTokens > 0) {
        return { tokens: task.doneTokens, estimated: false };
      }
      if (typeof task.doneDuration === 'number' && task.doneDuration > 0) {
        ms = task.doneDuration; // actual working duration, not calendar span
      } else {
        ms = (isNaN(updated) ? now : updated) - (isNaN(created) ? now : created);
      }
    } catch {
      ms = (isNaN(updated) ? now : updated) - (isNaN(created) ? now : created);
    }
  } else if (status === 'in_progress' || status === 'review') {
    ms = now - (isNaN(updated) ? now : updated); // since it was claimed / sent to review
    const minutes = Math.min(Math.max(0, ms) / 60_000, MAX_LIVE_ESTIMATE_MIN_PER_TASK);
    return { tokens: Math.round(minutes * TOKENS_PER_ACTIVE_MIN), estimated: true };
  } else {
    return { tokens: 0, estimated: true }; // open / cancelled — no work yet
  }

  // Clamp: wall-clock time-in-state wildly overcounts for stale tasks.
  const minutes = Math.min(Math.max(0, ms) / 60_000, MAX_ACTIVE_MIN_PER_TASK);
  return { tokens: Math.round(minutes * TOKENS_PER_ACTIVE_MIN), estimated: true };
}

export interface AgentBudget {
  name: string;
  role: string;
  model?: string;
  kind?: string;
  tokens: number;
  realTokens: number;
  estimatedTokens: number;
  /** True if any part of this agent's total is an estimate. */
  estimated: boolean;
  costEur: number;
  budgetEur?: number;
  /** costEur / budgetEur, clamped 0..1 (only when a budget is set). */
  budgetUsed?: number;
  taskCount: number;
  /** Coordination actions attributed to this agent (reviews, handoffs,
   *  messages, approvals) — the counter behind the activity estimate. */
  actions: number;
}

export interface BudgetReport {
  agents: AgentBudget[];
  totals: { tokens: number; costEur: number; estimated: boolean };
  assumptions: { tokensPerActiveMin: number; note: string };
  generatedAt: string;
}

/** Compute the per-agent token/cost rollup across all tasks. */
export function computeBudget(cwd: string): BudgetReport {
  const roster = getRoster(cwd);
  const byName = new Map<string, RosterEntry>();
  for (const r of roster) byName.set(r.name, r);

  const acc = new Map<string, AgentBudget>();
  const ensure = (name: string): AgentBudget => {
    let a = acc.get(name);
    if (!a) {
      const r = byName.get(name);
      a = {
        name,
        role: r?.role ?? 'implementer',
        model: r?.model,
        kind: r?.kind,
        tokens: 0,
        realTokens: 0,
        estimatedTokens: 0,
        estimated: false,
        costEur: 0,
        budgetEur: r?.budgetEur,
        taskCount: 0,
        actions: 0,
      };
      acc.set(name, a);
    }
    return a;
  };
  // Seed rostered agents so they show even at zero.
  for (const r of roster) ensure(r.name);

  const tasks = listTasks(cwd);
  for (const t of tasks) {
    const owner = t.assignedTo;
    if (!owner) continue;
    const { tokens, estimated } = tokensForTask(
      cwd,
      t.id,
      t.status ?? 'open',
      t.createdAt,
      t.updatedAt,
    );
    if (tokens <= 0 && (t.status === 'open' || t.status === 'cancelled')) continue;
    const a = ensure(owner);
    a.tokens += tokens;
    a.taskCount += 1;
    if (estimated) {
      a.estimatedTokens += tokens;
      a.estimated = true;
    } else {
      a.realTokens += tokens;
    }
  }

  // ── Architect / coordination activity ─────────────────────────
  // Reviews, handoffs, messages and done/reopen decisions rarely leave the
  // architect as a task OWNER — count them as actions and estimate activity
  // tokens so the architect's work shows up like implementer work.
  const actionCount = new Map<string, number>();
  const bump = (name: string | undefined, n = 1) => {
    if (!name) return;
    actionCount.set(name, (actionCount.get(name) ?? 0) + n);
  };
  const preferredByRole = new Map<string, string>();
  try {
    for (const [role, cfg] of Object.entries(loadConfig(cwd).roles)) preferredByRole.set(role, cfg.preferredAgent);
  } catch {
    /* no config → role fallback stays empty */
  }
  for (const t of tasks) {
    // A pending review is architect work in flight (reviewer ≠ assignee by construction).
    if (t.reviewer) bump(t.reviewer);
    // Approval: done by someone other than the task owner (e.g. architect approves).
    // doneBy isn't indexed — read the entity file for done tasks only.
    if (t.status === 'done') {
      try {
        const { task } = getTask(cwd, t.id);
        if (task.doneBy && task.doneBy !== t.assignedTo) bump(task.doneBy);
      } catch {
        /* unreadable entity → skip */
      }
    }
  }
  for (const h of listHandoffs(cwd)) {
    bump(h.fromAgent ?? (h.fromRole ? preferredByRole.get(h.fromRole) : undefined));
  }
  for (const m of listMessages(cwd)) {
    bump(m.from);
  }
  for (const [name, count] of actionCount) {
    const a = ensure(name);
    const tokens = count * TOKENS_PER_COORDINATION_ACTION;
    a.actions += count;
    a.tokens += tokens;
    a.estimatedTokens += tokens;
    a.estimated = true;
  }

  const agents = Array.from(acc.values());
  for (const a of agents) {
    a.costEur = costEur(a.tokens, a.model);
    if (a.budgetEur && a.budgetEur > 0) {
      a.budgetUsed = Math.min(1, a.costEur / a.budgetEur);
    }
  }
  agents.sort((x, y) => y.tokens - x.tokens || x.name.localeCompare(y.name));

  const totalTokens = agents.reduce((s, a) => s + a.tokens, 0);
  const totalCost = agents.reduce((s, a) => s + a.costEur, 0);
  const anyEstimated = agents.some((a) => a.estimated);

  return {
    agents,
    totals: { tokens: totalTokens, costEur: totalCost, estimated: anyEstimated },
    assumptions: {
      tokensPerActiveMin: TOKENS_PER_ACTIVE_MIN,
      note: `External CLIs do not report tokens; figures marked ~ are estimated from active time-on-task (live states capped at ${MAX_LIVE_ESTIMATE_MIN_PER_TASK} min/task, done fallbacks at ${MAX_ACTIVE_MIN_PER_TASK} min/task) plus coordination actions (reviews/handoffs/messages/approvals ≈ ${TOKENS_PER_COORDINATION_ACTION} tok each, see 'actions'). Cost is a directional estimate at blended model rates, not billing.`,
    },
    generatedAt: new Date().toISOString(),
  };
}
