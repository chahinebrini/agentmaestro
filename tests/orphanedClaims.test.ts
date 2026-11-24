import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { init } from './helpers/init.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { createTask, claimTask, getTask } from '../src/core/services/taskService.js';
import { listMessages } from '../src/core/services/messageService.js';
import { readTaskLog } from '../src/core/services/taskLogService.js';
import { createAsk } from '../src/core/services/askService.js';
import { runWatchdogScan, resetWatchdog } from '../src/server/watchdog.js';
import {
  computeHealth,
  stampSeen,
  enterLoop,
  resetPresence,
  ORPHAN_CLAIM_MS,
} from '../src/core/services/presenceService.js';

/**
 * orphaned claims of internal (dispatch=architect) agents.
 *
 * An internal agent only lives inside the architect session that started it.
 * If that session ends without submitting the task, the hub kept the claim and
 * showed the agent as 'busy' forever (hung for days). Now:
 * /health flags the agent as 'orphan' and the watchdog releases the claim.
 *
 * All scans pass `now` explicitly — no fake timers needed.
 */
describe('orphaned claims', () => {
  let cwd: string;
  let t0: number;
  const ORPHAN = 30 * 60_000; // schema default of watchdog.orphanClaimMs

  const addInternalAgent = (name: string) => {
    const config = loadConfig(cwd);
    // A non-empty roster makes identity resolution strict — the architect's
    // preferred agent must be resolvable too, or notify messages are dropped.
    config.agents = {
      ...config.agents,
      claude: { role: 'architect', dispatch: 'loop', aliases: [] },
      [name]: { role: 'implementer', dispatch: 'architect', aliases: [] },
    };
    saveConfig(cwd, config);
  };

  const claimAs = (agent: string): string => {
    const task = createTask(cwd, { title: `work for ${agent}`, assignedTo: agent });
    claimTask(cwd, task.id, agent);
    return task.id;
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-orphan-'));
    init(cwd, { projectName: 'orphan-test', yes: true });
    resetWatchdog();
    resetPresence();
    t0 = Date.now();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('flags a silent internal agent holding an in_progress claim as orphan, not busy', () => {
    addInternalAgent('compliance-agent');
    const id = claimAs('compliance-agent');

    const later = t0 + ORPHAN + 60_000;
    const health = computeHealth(cwd, t0, later);
    const agent = health.agents.find((a) => a.name === 'compliance-agent');
    expect(agent?.state).toBe('orphan');
    expect(agent?.taskId).toBe(id);
  });

  it('keeps loop-dispatch agents busy no matter how silent — their session may legitimately run long', () => {
    const config = loadConfig(cwd);
    config.agents = { ...config.agents, codex: { role: 'implementer', dispatch: 'loop', aliases: [] } };
    saveConfig(cwd, config);
    claimAs('codex');

    const health = computeHealth(cwd, t0, t0 + ORPHAN + 60_000);
    expect(health.agents.find((a) => a.name === 'codex')?.state).toBe('busy');
  });

  it('does not orphan an internal agent that was seen recently', () => {
    addInternalAgent('mail-agent');
    claimAs('mail-agent');
    // A sign of life 1 min before the snapshot — the claim is being worked.
    stampSeen('mail-agent', t0 + ORPHAN);

    const health = computeHealth(cwd, t0, t0 + ORPHAN + 60_000);
    expect(health.agents.find((a) => a.name === 'mail-agent')?.state).toBe('busy');
  });

  it('does not orphan an internal agent that sits in the work loop', () => {
    addInternalAgent('device-agent');
    claimAs('device-agent');
    enterLoop('device-agent', t0);

    const health = computeHealth(cwd, t0, t0 + ORPHAN + 60_000);
    expect(health.agents.find((a) => a.name === 'device-agent')?.state).toBe('busy');
  });

  it('watchdog releases the orphaned claim back to open and notifies the architect', () => {
    addInternalAgent('compliance-agent');
    const id = claimAs('compliance-agent');

    const alerts = runWatchdogScan(cwd, t0 + ORPHAN + 60_000);
    expect(alerts).toBeGreaterThan(0);

    const { task } = getTask(cwd, id);
    expect(task.status).toBe('open');
    expect(task.claimedBy).toBeUndefined();
    expect(task.assignedTo).toBe('compliance-agent'); // stays addressed for a re-dispatch

    const architect = loadConfig(cwd).roles.architect.preferredAgent;
    const notices = listMessages(cwd).filter((m) => m.to === architect && m.text.includes('orphaned claim'));
    expect(notices).toHaveLength(1);
    expect(notices[0].taskId).toBe(id);

    const log = readTaskLog(cwd, id);
    expect(log.some((l) => l.level === 'warn' && l.text.includes('orphaned claim'))).toBe(true);
  });

  it('does not release while the agent is blocked on a pending ask', () => {
    addInternalAgent('mail-agent');
    const id = claimAs('mail-agent');
    createAsk(cwd, { from: 'mail-agent', to: 'claude', question: 'which option?', taskId: id });

    runWatchdogScan(cwd, t0 + ORPHAN + 60_000);

    expect(getTask(cwd, id).task.status).toBe('in_progress');
  });

  /**
   * Regression: the watchdog's own stale warning (agent === 'watchdog') went to
   * the same task log and reset the silence clock. With the default thresholds
   * (stale 15min < orphan 30min) the orphan release would NEVER have fired
   * because the last log line was always younger than 30min.
   */
  it('the watchdog’s own stale warning must not reset the orphan clock', () => {
    addInternalAgent('compliance-agent');
    const id = claimAs('compliance-agent');

    // Stale alert after 16min: writes a warning line to the task log.
    runWatchdogScan(cwd, t0 + 16 * 60_000);
    expect(readTaskLog(cwd, id).some((l) => l.agent === 'watchdog')).toBe(true);

    // After the orphan period the release must still happen, measured by AGENT
    // activity (claim at t0), not by the warning line.
    runWatchdogScan(cwd, t0 + ORPHAN + 60_000);
    const { task } = getTask(cwd, id);
    expect(task.status).toBe('open');
    expect(task.claimedBy).toBeUndefined();
  });

  it('does not release a silent loop agent — stale alert only, claim stays', () => {
    const config = loadConfig(cwd);
    config.agents = { ...config.agents, codex: { role: 'implementer', dispatch: 'loop', aliases: [] } };
    saveConfig(cwd, config);
    const id = claimAs('codex');

    runWatchdogScan(cwd, t0 + ORPHAN + 60_000);

    const { task } = getTask(cwd, id);
    expect(task.status).toBe('in_progress');
    expect(task.claimedBy).toBe('codex');
  });
});

/**
 * The more common case: an ASSIGNMENT on an OPEN task whose addressee never picks
 * it up. The watchdog releases it after unassignStaleMs (default 6h) when the
 * agent is verifiably absent. Live agents keep their assignment; an overeager
 * watchdog is worse than a stuck claim.
 */
describe('stale open assignments', () => {
  let cwd: string;
  let t0: number;
  const UNASSIGN = 6 * 60 * 60_000; // schema default of watchdog.unassignStaleMs

  const assignTo = (agent: string): string => {
    const task = createTask(cwd, { title: `waiting for ${agent}`, assignedTo: agent });
    return task.id;
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'ah-unassign-'));
    init(cwd, { projectName: 'unassign-test', yes: true });
    resetWatchdog();
    resetPresence();
    t0 = Date.now();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('releases a stale open assignment whose assignee is provably absent', () => {
    const id = assignTo('ui-agent');

    const alerts = runWatchdogScan(cwd, t0 + UNASSIGN + 60_000);
    expect(alerts).toBeGreaterThan(0);

    const { task } = getTask(cwd, id);
    expect(task.status).toBe('open');
    expect(task.assignedTo).toBeUndefined();
    expect(task.claimedBy).toBeUndefined();

    const architect = loadConfig(cwd).roles.architect.preferredAgent;
    const notices = listMessages(cwd).filter((m) => m.to === architect && m.text.includes('orphaned assignment'));
    expect(notices).toHaveLength(1);
    expect(notices[0].taskId).toBe(id);

    const log = readTaskLog(cwd, id);
    expect(log.some((l) => l.level === 'warn' && l.text.includes('released'))).toBe(true);
  });

  it('NEVER takes the assignment from a living agent, even past the threshold', () => {
    const id = assignTo('claude');
    // Living: acted a minute before the scan — the assignment is merely queued.
    stampSeen('claude', t0 + UNASSIGN);

    runWatchdogScan(cwd, t0 + UNASSIGN + 60_000);

    expect(getTask(cwd, id).task.assignedTo).toBe('claude');
  });

  it('keeps assignments younger than unassignStaleMs, even from absent agents', () => {
    const id = assignTo('ui-agent');

    runWatchdogScan(cwd, t0 + UNASSIGN - 60_000);

    expect(getTask(cwd, id).task.assignedTo).toBe('ui-agent');
  });

  it('restart grace: no release right after a hub restart, release after it', () => {
    const id = assignTo('ui-agent');
    resetPresence(); // hub restart wipes presence — nobody has re-stamped yet
    const scanAt = t0 + UNASSIGN + 60_000;

    // Watchdog started 1 min ago: grace window still running ⇒ hands off.
    runWatchdogScan(cwd, scanAt, scanAt - 60_000);
    expect(getTask(cwd, id).task.assignedTo).toBe('ui-agent');

    // Watchdog up for 10 min: living agents had time to re-stamp, this one didn't.
    runWatchdogScan(cwd, scanAt, scanAt - 10 * 60_000);
    expect(getTask(cwd, id).task.assignedTo).toBeUndefined();
  });

  it('restart grace also gates the orphan in_progress release (b0)', () => {
    const config = loadConfig(cwd);
    config.agents = {
      ...config.agents,
      claude: { role: 'architect', dispatch: 'loop', aliases: [] },
      'compliance-agent': { role: 'implementer', dispatch: 'architect', aliases: [] },
    };
    saveConfig(cwd, config);
    const task = createTask(cwd, { title: 'internal work', assignedTo: 'compliance-agent' });
    claimTask(cwd, task.id, 'compliance-agent');
    resetPresence(); // simulate the restart AFTER the claim
    const scanAt = t0 + ORPHAN_CLAIM_MS + 60_000;

    runWatchdogScan(cwd, scanAt, scanAt - 60_000); // grace running
    expect(getTask(cwd, task.id).task.status).toBe('in_progress');

    runWatchdogScan(cwd, scanAt, scanAt - 10 * 60_000); // grace over
    expect(getTask(cwd, task.id).task.status).toBe('open');
  });
});
