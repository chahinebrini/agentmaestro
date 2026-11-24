import { Command } from 'commander';
import { init } from './commands/init.js';
import { status } from './commands/status.js';
import { memoryAdd, memorySearch, memoryList, type MemoryAddOptions } from './commands/memory.js';
import { taskCreate, taskDescribe, taskList, taskShow, taskClaim, taskDispatch, taskRecord, taskDone, taskReview, taskReopen, taskAssign, taskLog, taskSearch, printTaskSearchHits } from './commands/task.js';
import { handoffCreate, handoffRead, handoffList } from './commands/handoff.js';
import { decisionCreate, decisionList } from './commands/decision.js';
import { messageSend, inboxList, messageRead, inboxMarkRead, messageAck, messageReply } from './commands/message.js';
import { askCreate, askList, askAnswer, askEscalate, waitForAsk } from './commands/ask.js';
import { agentSetup, codexStopHook, hookContext, resolveSetup } from './commands/agentSetup.js';
import { teamCommand } from './commands/team.js';
import { getTeam, type TeamView } from '../core/services/teamService.js';
import { delegate } from './commands/delegate.js';
import { serverStart } from './commands/server.js';
import { update } from './commands/update.js';
import { watchEvents } from './commands/watch.js';
import { startAgent } from './commands/start.js';
import { workAgent } from './commands/work.js';
import { startAgentSession } from './commands/startAgent.js';
import { startMcpServer } from '../mcp/server.js';
import { installMcp } from '../mcp/install.js';
import { loadConfig, saveConfig } from '../core/config.js';
import { findProjectRoot } from '../core/paths.js';
import { discoverIfEnabled, resolveReachableServerUrl } from '../discovery.js';
import { liveHubUrl } from '../core/hubFile.js';
import { remoteClient, RemoteError } from './remoteClient.js';
import { printHealth } from './commands/health.js';
import { VERSION } from '../version.js';
import { setPreferredAgent } from '../core/services/roleService.js';

interface ResolvedContext {
  serverUrl?: string;
  projectCwd: string;
}

/**
 * Decide, for a single command invocation, whether to talk to a remote server
 * or operate on local files, and which directory holds the project.
 *
 * Precedence:
 *   1. --server flag / AGENTMAESTRO_SERVER env var (explicit wins)
 *   2. Nearest `.agentmaestro` project found by walking up from cwd (cwd-robust):
 *      a. config has serverUrl → use it (instant).
 *      b. config has NO serverUrl → the project's own running hub, else local files.
 *   3. No project anywhere → error (session commands may still run).
 *
 * A hub found on the network is never used implicitly: it may belong to another
 * project. See discoveryEnabled().
 */
// The project root for the current invocation, set by resolveContext and read
// by runRemote for IP-change self-heal. Safe as module state: the CLI runs
// exactly one command per process.
let activeProjectCwd: string | undefined;

async function resolveContext(
  program: Command,
  cwd: string,
  options: { projectOptional?: boolean } = {},
): Promise<ResolvedContext> {
  activeProjectCwd = cwd;
  const flag = (program.opts().server as string | undefined) || process.env.AGENTMAESTRO_SERVER;
  if (flag) return { serverUrl: flag, projectCwd: cwd };

  const root = findProjectRoot(cwd);
  if (root) {
    activeProjectCwd = root;
    let config;
    try {
      config = loadConfig(root);
    } catch {
      return { projectCwd: root };
    }
    if (config.serverUrl) {
      // Self-heal a stale saved URL (e.g. agentmaestro.local after a network
      // change): probe it with a short timeout; if it's dead, re-discover the
      // live server (only with AGENTMAESTRO_DISCOVERY=1), persist it and use it for this call — no hard failure.
      const reachable = await resolveReachableServerUrl(config.serverUrl);
      if (reachable === config.serverUrl) return { serverUrl: config.serverUrl, projectCwd: root };
      if (reachable) {
        try {
          saveConfig(root, { ...config, serverUrl: reachable });
          console.error(`AgentMaestro: ${config.serverUrl} unreachable — switched to discovered server ${reachable} (config updated).`);
        } catch {
          console.error(`AgentMaestro: ${config.serverUrl} unreachable — using discovered server ${reachable} for this call.`);
        }
        return { serverUrl: reachable, projectCwd: root };
      }
      // Nothing discovered: keep the configured URL so runRemote reports its
      // usual friendly "not reachable" error (and re-attempts discovery).
      return { serverUrl: config.serverUrl, projectCwd: root };
    }

    // No server configured: use this project's own running hub, otherwise the
    // local project files. Never pick a hub
    // from the network here, it may belong to another project.
    const own = await liveHubUrl(root);
    return own ? { serverUrl: own, projectCwd: root } : { projectCwd: root };
  }

  // Session commands (hooks, start, work, …) may run anywhere; everything else
  // needs a project, otherwise a write would leave stray files behind.
  if (!options.projectOptional) throw new Error('AgentMaestro not initialized. Run: agentmaestro init');
  return { projectCwd: cwd };
}

async function runRemote(serverUrl: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof RemoteError) {
      if (err.status === 0) {
        console.error(`AgentMaestro server at ${serverUrl} is not reachable. Is 'agentmaestro server start' running?`);
        // Self-heal on IP change: the saved address may be stale. Try to
        // re-discover the live server and update the project config, so the
        // next command connects automatically.
        if (activeProjectCwd) {
          const found = await discoverIfEnabled(2000);
          if (found && found !== serverUrl) {
            try {
              const config = loadConfig(activeProjectCwd);
              saveConfig(activeProjectCwd, { ...config, serverUrl: found });
              console.error(`AgentMaestro: server moved to ${found} — updated config. Re-run your command.`);
            } catch {
              console.error(`AgentMaestro: found server at ${found} — re-run with --server ${found}.`);
            }
          }
        }
      } else {
        console.error(`AgentMaestro server error (${err.status}): ${err.message}`);
      }
      process.exit(1);
    }
    throw err;
  }
}

/** An agent's role as configured right now, so a role change needs no new hooks. */
async function currentRole(agent: string, serverUrl: string | undefined, projectCwd: string): Promise<string> {
  const team = serverUrl ? await remoteClient.getTeam(serverUrl) : getTeam(projectCwd);
  const key = agent.toLowerCase();
  const member = team.agents.find((a) => a.name.toLowerCase() === key || a.aliases.some((alias) => alias.toLowerCase() === key));
  return member?.role ?? 'implementer';
}

export function createProgram(cwd: string): Command {
  const program = new Command('agentmaestro')
    .description('Local coordination layer for AI coding agents')
    .version(VERSION)
    .option('--server <url>', 'AgentMaestro server URL (env: AGENTMAESTRO_SERVER)');

  program
    .command('init')
    .description('Set up AgentMaestro in the current directory; existing files are kept')
    .option('-n, --project-name <name>', 'Project name')
    .option('-d, --display-name <name>', 'Name in titles and header of the board (default: AgentMaestro)')
    .option('-t, --template <name>', 'Team: solo | pair | team | none (default: pair)')
    .option('--clis <list>', 'CLIs per agent, e.g. lead=claude,dev-1=kimi')
    .option('--gitignore', 'Add runtime data (database, logs) to .gitignore')
    .option('--dry-run', 'Show what would change')
    .option('--reset', 'Start with a fresh config; the old one is kept as a backup')
    .option('-y, --yes', 'Use defaults without prompts')
    .option('--server <url>', 'Connect to an existing hub; use "auto" to look for one on the network')
    .action(async (options) => {
      await init(cwd, { ...options, server: options.server || (program.opts().server as string | undefined) });
    });

  program
    .command('status')
    .description('Show project status')
    .option('-u, --update', 'Regenerate status before showing')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const body = options.update ? await remoteClient.updateStatus(serverUrl) : await remoteClient.getStatus(serverUrl);
          console.log(body);
        });
      } else {
        status(projectCwd, options);
      }
    });

  program
    .command('health')
    .description('Hub health: status, uptime and per-agent traffic lights')
    .action(async () => {
      const { serverUrl } = await resolveContext(program, cwd, { projectOptional: true });
      if (!serverUrl) {
        console.error('agentmaestro health needs a running server. Start one with: agentmaestro server start --host 0.0.0.0');
        process.exit(1);
        return;
      }
      await runRemote(serverUrl, async () => {
        printHealth(await remoteClient.getHealth(serverUrl));
      });
    });

  const memoryCmd = new Command('memory').description('Manage memory entries');
  memoryCmd
    .command('add')
    .description('Add a memory entry')
    .option('--title <title>', 'Title')
    .option('--category <category>', 'Category')
    .option('--content <content>', 'Content')
    .option(
      '--task <ids>',
      'Link to task IDs (comma-separated, e.g. TSK-0001 or TSK-0001,TSK-0002)',
    )
    .option('--tokens <n>', 'Tokens consumed (optional, for activity timeline)')
    .option('--duration <ms>', 'Duration in milliseconds (optional, for activity timeline)')
    .option('--by <agent>', 'Agent that produced this result (optional)')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);

      // Parse CLI string values into the types the service expects.
      const relatedTasks: string[] = options.task
        ? (Array.isArray(options.task)
            ? options.task
            : options.task
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean))
        : [];
      const tokens = options.tokens != null ? Number(options.tokens) : undefined;
      const duration = options.duration != null ? Number(options.duration) : undefined;

      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const memory = await remoteClient.addMemory(serverUrl, {
            title: options.title as string | undefined,
            category: options.category as string | undefined,
            content: options.content as string | undefined,
            relatedTasks,
            tokens,
            duration,
            by: options.by as string | undefined,
          } as Partial<import('../core/schema.js').Memory>);
          console.log(`AgentMaestro: Memory saved    ${memory.id}  ${memory.title}`);
        });
      } else {
        await memoryAdd(projectCwd, {
          title: options.title as string | undefined,
          category: options.category as MemoryAddOptions['category'],
          content: options.content as string | undefined,
          relatedTasks,
          tokens,
          duration,
          by: options.by as string | undefined,
        });
      }
    });
  memoryCmd
    .command('search <query>')
    .description('Search memory and tasks')
    .action(async (query) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const results = await remoteClient.searchMemory(serverUrl, query);
          if (results.length === 0) { console.log('No results found.'); return; }
          for (const r of results) console.log(`[${r.type}] ${r.id}: ${r.title}`);
        });
      } else {
        memorySearch(projectCwd, query);
      }
    });
  memoryCmd
    .command('list')
    .description('List memory entries')
    .action(async () => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const memories = await remoteClient.listMemory(serverUrl);
          if (memories.length === 0) { console.log('No memory entries found.'); return; }
          for (const m of memories) console.log(`${m.id}: ${m.title}`);
        });
      } else {
        memoryList(projectCwd);
      }
    });
  program.addCommand(memoryCmd);

  const taskCmd = new Command('task').description('Manage tasks');
  taskCmd
    .command('create')
    .description('Create a task')
    .option('--title <title>', 'Title')
    .option('--description <text>', 'Short description')
    .option('--acceptance <criterion>', 'Acceptance criterion (repeatable)', (value, previous: string[] = []) => [...previous, value])
    .option('--architect-decision <text>', 'Decision needed from the architect')
    .option('--owner-decision <text>', 'Decision needed from the owner')
    .option('--role <role>', 'Role')
    .option('--priority <priority>', 'Priority')
    .option('--external-ref <externalRef>', 'External system reference (deduplicated)')
    .action(async (options) => {
      const payload = {
        ...options,
        acceptanceCriteria: options.acceptance,
        architectDecision: options.architectDecision,
        ownerDecision: options.ownerDecision,
      };
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const task = await remoteClient.createTask(serverUrl, payload);
          console.log(`AgentMaestro: Task created   ${task.id}  ${task.title}`);
        });
      } else {
        await taskCreate(projectCwd, payload);
      }
    });
  taskCmd
    .command('describe <id>')
    .description('Set a task description, decisions, and acceptance criteria')
    .option('--description <text>', 'Short description')
    .option('--acceptance <criterion>', 'Acceptance criterion (repeatable)', (value, previous: string[] = []) => [...previous, value])
    .option('--architect-decision <text>', 'Decision needed from the architect')
    .option('--owner-decision <text>', 'Decision needed from the owner')
    .action(async (id, options) => {
      const payload = {
        description: options.description,
        acceptanceCriteria: options.acceptance,
        architectDecision: options.architectDecision,
        ownerDecision: options.ownerDecision,
      };
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.describeTask(serverUrl, id, payload);
          console.log(`AgentMaestro: Task described ${id}`);
        });
      } else {
        taskDescribe(projectCwd, id, payload);
      }
    });
  taskCmd
    .command('list')
    .description('List tasks')
    .option('--status <status>', 'Filter by status')
    .option('--role <role>', 'Filter by role')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const tasks = await remoteClient.listTasks(serverUrl, options);
          if (tasks.length === 0) { console.log('No tasks found.'); return; }
          for (const t of tasks) console.log(`${t.id} [${t.status}] (${t.role ?? 'unassigned'}) ${t.title}`);
        });
      } else {
        taskList(projectCwd, options);
      }
    });
  taskCmd
    .command('search <query>')
    .description('Full-text search over task titles AND descriptions (combinable with filters)')
    .option('--status <status>', 'Filter by status')
    .option('--role <role>', 'Filter by role')
    .option('--assigned-to <agent>', 'Filter by assigned agent')
    .option('--priority <priority>', 'Filter by priority')
    .action(async (query: string, options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          printTaskSearchHits(await remoteClient.searchTasks(serverUrl, query, options));
        });
      } else {
        taskSearch(projectCwd, query, options);
      }
    });
  taskCmd
    .command('show <id>')
    .description('Show a task')
    .action(async (id) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const { task, body } = await remoteClient.getTask(serverUrl, id);
          console.log(`# ${task.title}`);
          console.log(`Status: ${task.status} | Role: ${task.role ?? '-'} | Priority: ${task.priority}`);
          if (task.externalRef) console.log(`External ref: ${task.externalRef}`);
          console.log('\n' + body);
        });
      } else {
        taskShow(projectCwd, id);
      }
    });
  taskCmd
    .command('claim <id>')
    .description('Claim a task')
    .requiredOption('--agent <agent>', 'Agent name')
    .action(async (id, options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.claimTask(serverUrl, id, options.agent);
          console.log(`AgentMaestro: Task claimed   ${id}  by ${options.agent}`);
        });
      } else {
        taskClaim(projectCwd, id, options.agent);
      }
    });
  taskCmd
    .command('dispatch <id>')
    .description('Architect: explicitly start a session-less agent for an open task')
    .requiredOption('--agent <agent>', 'Architect-dispatched agent')
    .action(async (id, options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.dispatchTask(serverUrl, id, options.agent);
          console.log(`AgentMaestro: Architect started ${options.agent} for ${id}`);
        });
      } else taskDispatch(projectCwd, id, options.agent);
    });
  taskCmd
    .command('record')
    .description('Record work already completed outside AgentMaestro')
    .requiredOption('--title <title>', 'Completed work')
    .requiredOption('--by <agent>', 'Who completed it')
    .option('--description <description>', 'Details')
    .option('--role <role>', 'Role')
    .option('--priority <priority>', 'Priority')
    .action(async (options) => {
      const payload = { title: options.title, doneBy: options.by, description: options.description, role: options.role, priority: options.priority };
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const task = await remoteClient.recordExternalTask(serverUrl, payload);
          console.log(`AgentMaestro: External work recorded ${task.id} by ${task.doneBy}`);
        });
      } else taskRecord(projectCwd, payload);
    });
  taskCmd
    .command('done <id>')
    .description('Mark a task as done')
    .option('--tokens <n>', 'Tokens consumed (optional, for activity timeline)')
    .option('--duration <ms>', 'Duration in milliseconds (optional, for activity timeline)')
    .option('--by <agent>', 'Agent that completed the task (optional)')
    .action(async (id, options) => {
      const meta = {
        tokens: options.tokens != null ? Number(options.tokens) : undefined,
        duration: options.duration != null ? Number(options.duration) : undefined,
        by: options.by as string | undefined,
      };
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.doneTask(serverUrl, id, meta);
          console.log(`AgentMaestro: Task done      ${id}`);
        });
      } else {
        taskDone(projectCwd, id, meta);
      }
    });
  taskCmd
    .command('assign <id>')
    .description('Address an open task to an agent (architect): it stays open and the agent\'s `work` auto-claims it')
    .requiredOption('--agent <agent>', 'Agent name')
    .action(async (id, options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.assignTask(serverUrl, id, options.agent);
          console.log(`AgentMaestro: Task assigned  ${id} → ${options.agent}`);
        });
      } else {
        taskAssign(projectCwd, id, options.agent);
      }
    });
  taskCmd
    .command('review <id>')
    .description('Submit a task for architect review (implementer: use this instead of done)')
    .action(async (id) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.reviewTask(serverUrl, id);
          console.log(`AgentMaestro: Task review    ${id}  (awaiting architect review)`);
        });
      } else {
        taskReview(projectCwd, id);
      }
    });
  taskCmd
    .command('reopen <id>')
    .description('Re-trigger a task after review (architect: send back to implementer)')
    .option('--feedback <text>', 'Review feedback — becomes the corrective handoff atomically with the reopen')
    .action(async (id, opts: { feedback?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.reopenTask(serverUrl, id, opts.feedback ? { text: opts.feedback } : undefined);
          console.log(`AgentMaestro: Task reopened  ${id}${opts.feedback ? ' (feedback attached)' : ' — WITHOUT feedback: the task stays unclaimable until a handoff for it exists'}`);
        });
      } else {
        taskReopen(projectCwd, id, opts.feedback);
      }
    });
  taskCmd
    .command('log <id>')
    .description('Append a progress line to a task\'s live console (streams to open task-detail pages)')
    .requiredOption('--text <text>', 'Progress line')
    .option('--agent <agent>', 'Reporting agent')
    .option('--level <level>', 'Log level (info | status | warn | error)')
    .action(async (id, options: { text: string; agent?: string; level?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.appendTaskLog(serverUrl, id, { text: options.text, agent: options.agent, level: options.level });
          console.log(`AgentMaestro: logged ${id}  ${options.text}`);
        });
      } else {
        taskLog(projectCwd, id, { text: options.text, agent: options.agent, level: options.level });
      }
    });
  program.addCommand(taskCmd);

  const handoffCmd = new Command('handoff').description('Manage handoffs');
  handoffCmd
    .command('create')
    .description('Create a handoff')
    .option('--fromRole <role>', 'From role')
    .option('--toRole <role>', 'To role')
    .option('--taskId <id>', 'Related task id')
    .option('--summary <summary>', 'Summary')
    .option('--context <context>', 'Context')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const handoff = await remoteClient.createHandoff(serverUrl, options);
          console.log(`AgentMaestro: Handoff created ${handoff.id} → ${handoff.toRole}`);
        });
      } else {
        await handoffCreate(projectCwd, options);
      }
    });
  handoffCmd
    .command('read <id>')
    .description('Read a handoff')
    .action(async (id) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const { handoff, body } = await remoteClient.getHandoff(serverUrl, id);
          console.log(`# ${handoff.summary}`);
          console.log(`From: ${handoff.fromRole} → ${handoff.toRole}`);
          if (handoff.taskId) console.log(`Task: ${handoff.taskId}`);
          console.log('\n' + body);
        });
      } else {
        handoffRead(projectCwd, id);
      }
    });
  handoffCmd
    .command('list')
    .description('List handoffs')
    .action(async () => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const handoffs = await remoteClient.listHandoffs(serverUrl);
          if (handoffs.length === 0) { console.log('No handoffs found.'); return; }
          for (const h of handoffs) console.log(`${h.id}: ${h.title}`);
        });
      } else {
        handoffList(projectCwd);
      }
    });
  program.addCommand(handoffCmd);

  const decisionCmd = new Command('decision').description('Manage decisions');
  decisionCmd
    .command('create')
    .description('Create a decision record')
    .option('--title <title>', 'Title')
    .option('--context <context>', 'Context')
    .option('--decision <decision>', 'Decision')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const decision = await remoteClient.createDecision(serverUrl, options);
          console.log(`AgentMaestro: Decision recorded ${decision.id}`);
        });
      } else {
        await decisionCreate(projectCwd, options);
      }
    });
  decisionCmd
    .command('list')
    .description('List decisions')
    .action(async () => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const decisions = await remoteClient.listDecisions(serverUrl);
          if (decisions.length === 0) { console.log('No decisions found.'); return; }
          for (const d of decisions) console.log(`${d.id}: ${d.title}`);
        });
      } else {
        decisionList(projectCwd);
      }
    });
  program.addCommand(decisionCmd);

  // ─── messaging ───────────────────────────────────────────────────────────
  const messageCmd = new Command('message')
    .description('Send and manage direct messages')
    .argument('[to]', 'Recipient agent/role')
    .argument('[text]', 'Message text')
    .option('--from <agent>', 'Sender agent name')
    .option('--task <id>', 'Related task ID')
    .action(async (to: string | undefined, text: string | undefined, options: { from?: string; task?: string }) => {
      if (!to || !text || !options.from) {
        messageCmd.help({ error: true });
        return;
      }
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      const payload = { from: options.from, to, text, taskId: options.task };
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const m = await remoteClient.sendMessage(serverUrl, payload);
          console.log(`AgentMaestro: Message sent ${m.id} (${m.from} → ${m.to})`);
        });
      } else {
        messageSend(projectCwd, payload);
      }
    });
  messageCmd
    .command('read <id>')
    .description('Mark a message as read')
    .action(async (id: string) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const m = await remoteClient.markMessageRead(serverUrl, id);
          console.log(`AgentMaestro: Message read ${m.id} (${m.from} → ${m.to})`);
        });
      } else {
        messageRead(projectCwd, id);
      }
    });
  messageCmd
    .command('ack <id>')
    .description('Acknowledge a message (strongest read-receipt: you actioned it)')
    .option('--by <agent>', 'Agent acknowledging the message')
    .action(async (id: string, options: { by?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const m = await remoteClient.ackMessage(serverUrl, id, options.by);
          console.log(`AgentMaestro: Message acked ${m.id} (${m.from} → ${m.to})${options.by ? ` by ${options.by}` : ''}`);
        });
      } else {
        messageAck(projectCwd, id, options.by);
      }
    });
  messageCmd
    .command('reply <parentId>')
    .description('Reply to a message: sends back to its sender, links via replyTo, inherits its task')
    .requiredOption('--from <agent>', 'Sender agent name')
    .requiredOption('--text <text>', 'Reply text')
    .option('--task <id>', 'Related task ID (defaults to the parent message\'s task)')
    .action(async (parentId: string, options: { from: string; text: string; task?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const { message: parent } = await remoteClient.getMessage(serverUrl, parentId);
          const m = await remoteClient.sendMessage(serverUrl, {
            from: options.from,
            to: parent.from,
            text: options.text,
            taskId: options.task ?? parent.taskId,
            replyTo: parentId,
          });
          console.log(`AgentMaestro: Reply sent ${m.id} (${m.from} → ${m.to}) ↩ ${parentId}`);
        });
      } else {
        messageReply(projectCwd, parentId, { from: options.from, text: options.text, taskId: options.task });
      }
    });
  messageCmd
    .command('send <to> <text>')
    .description('Send a direct message to another agent')
    .option('--from <agent>', 'Sender agent name')
    .option('--task <id>', 'Related task ID')
    .action(async (to: string, text: string) => {
      // `message` has the same options, so the parser stores them there.
      const options = messageCmd.opts<{ from?: string; task?: string }>();
      if (!options.from) throw new Error('--from <agent> is required');
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      const payload = { from: options.from, to, text, taskId: options.task };
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const m = await remoteClient.sendMessage(serverUrl, payload);
          console.log(`AgentMaestro: Message sent ${m.id} (${m.from} → ${m.to})`);
        });
      } else {
        messageSend(projectCwd, payload);
      }
    });
  program.addCommand(messageCmd);

  program
    .command('inbox')
    .description('Read messages addressed to an agent')
    .requiredOption('--agent <agent>', 'Agent whose inbox to read')
    .option('--unread', 'Only unread messages')
    .option('--mark-read', 'Mark listed messages as read')
    .option('--wait', 'Wait until a new unread message arrives for this agent')
    .action(async (options: { agent: string; unread?: boolean; markRead?: boolean; wait?: boolean }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (options.wait) {
        if (!serverUrl) {
          console.error('No AgentMaestro server found. Start one with: agentmaestro server start --host 0.0.0.0');
          process.exit(1);
          return;
        }
        await watchEvents(serverUrl, { awaitMessage: options.agent, newOnly: true });
        return;
      }
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const msgs = await remoteClient.getInbox(serverUrl, options.agent, !!options.unread);
          if (msgs.length === 0) { console.log(`No messages for ${options.agent}.`); return; }
          for (const m of msgs) {
            console.log(`${m.status === 'unread' ? '●' : ' '} ${m.id}  ${m.from} → ${m.to}${m.taskId ? ` [${m.taskId}]` : ''}: ${m.text}`);
          }
          if (options.markRead) {
            for (const m of msgs) await remoteClient.markMessageRead(serverUrl, m.id);
            console.log(`AgentMaestro: marked ${msgs.length} message${msgs.length === 1 ? '' : 's'} read for ${options.agent}`);
          }
        });
      } else {
        if (options.markRead) inboxMarkRead(projectCwd, { agent: options.agent, unreadOnly: !!options.unread });
        else inboxList(projectCwd, { agent: options.agent, unreadOnly: !!options.unread });
      }
    });

  // ─── asks (autonomous decision-routing) ────────────────────────────────────
  const askCmd = new Command('ask')
    .description('Ask the architect a blocking question (routes to the architect, never the owner)')
    .argument('[question]', 'Question to route to the architect')
    .option('--from <agent>', 'Asking agent')
    .option('--task <id>', 'Related task ID')
    .option('--wait', 'Block until the architect answers or escalates')
    .option('--timeout <sec>', 'With --wait: stop waiting after N seconds')
    .action(async (question: string | undefined, options: { from?: string; task?: string; wait?: boolean; timeout?: string }) => {
      if (!question || !options.from) {
        askCmd.help({ error: true });
        return;
      }
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      const payload = { from: options.from, question, taskId: options.task };
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const a = await remoteClient.createAsk(serverUrl, payload);
          console.log(`AgentMaestro: Ask sent ${a.id} (${a.from} → ${a.to})${a.taskId ? ` [${a.taskId}]` : ''}: ${a.question}`);
          if (options.wait) {
            const timeoutSec = options.timeout != null ? Number(options.timeout) : undefined;
            console.log(`AgentMaestro: waiting for an answer to ${a.id}…${timeoutSec ? ` (timeout ${timeoutSec}s)` : ''}`);
            const answered = await waitForAsk(serverUrl, a.id, timeoutSec);
            if (!answered) {
              console.log(`AgentMaestro: no answer to ${a.id}${timeoutSec ? ` within ${timeoutSec}s` : ''} — re-check with: agentmaestro ask list`);
              return;
            }
            if (answered.status === 'answered') {
              console.log(`AgentMaestro: ${a.id} answered by ${answered.answeredBy ?? answered.to}: ${answered.answer}`);
            } else {
              console.log(`AgentMaestro: ${a.id} escalated to ${answered.escalatedTo ?? 'owner'} — await the owner decision.`);
            }
          }
        });
      } else {
        askCreate(projectCwd, payload);
        if (options.wait) console.log('AgentMaestro: --wait needs a running server; the ask was created without waiting.');
      }
    });
  askCmd
    .command('list')
    .description('List asks (● = pending)')
    .option('--pending', 'Only pending asks')
    .action(async (options: { pending?: boolean }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const asks = await remoteClient.listAsks(serverUrl, options.pending ? { status: 'pending' } : undefined);
          if (asks.length === 0) { console.log('No asks.'); return; }
          for (const a of asks) {
            console.log(`${a.status === 'pending' ? '●' : ' '} ${a.id}  ${a.from} → ${a.to} [${a.status}]${a.taskId ? ` (${a.taskId})` : ''}: ${a.question}`);
          }
        });
      } else {
        askList(projectCwd, { pending: options.pending });
      }
    });
  askCmd
    .command('answer <id>')
    .description('Answer an ask (architect)')
    .requiredOption('--text <text>', 'Answer text')
    .option('--by <agent>', 'Answering agent')
    .action(async (id: string, options: { text: string; by?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const a = await remoteClient.answerAsk(serverUrl, id, options.text, options.by);
          console.log(`AgentMaestro: Ask answered ${a.id}${options.by ? ` by ${options.by}` : ''}`);
        });
      } else {
        askAnswer(projectCwd, id, options.text, options.by);
      }
    });
  askCmd
    .command('escalate <id>')
    .description('Escalate an ask to the owner (architect: release/publish/push, OSS, architecture pivots)')
    .option('--note <note>', 'Escalation note')
    .action(async (id: string, options: { note?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const a = await remoteClient.escalateAsk(serverUrl, id, options.note);
          console.log(`AgentMaestro: Ask escalated ${a.id} → ${a.escalatedTo ?? 'owner'}`);
        });
      } else {
        askEscalate(projectCwd, id, options.note);
      }
    });
  program.addCommand(askCmd);

  // ─── auto-start ──────────────────────────────────────────────────────────
  const agentCmd = new Command('agent').description('Per-agent machine setup');
  agentCmd
    .command('setup <name>')
    .description('Install start hooks for a team member; its role and CLI come from the team')
    .option('--role <role>', 'Override the role')
    .option('--cli <cli>', 'Override the CLI: claude | codex | kimi')
    .option('--user', 'Claude Code only: install for all projects (~/.claude) instead of just this one')
    .action(async (name: string, options: { role?: string; user?: boolean; cli?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      const setup = (team: TeamView) => agentSetup(projectCwd, resolveSetup(team, name, options));
      if (serverUrl) await runRemote(serverUrl, async () => setup(await remoteClient.getTeam(serverUrl)));
      else setup(getTeam(projectCwd));
    });
  program.addCommand(agentCmd);

  const roleCmd = new Command('role').description('Inspect or change the agent assigned to a team role');
  roleCmd
    .command('show [role]')
    .description('Show preferred agents for one role or all roles')
    .action(async (role?: string) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        const health = await remoteClient.getHealth(serverUrl);
        const roles = await remoteClient.listRoles(serverUrl);
        const entries = Object.entries(roles).filter(([name]) => !role || name === role);
        if (!entries.length) throw new Error(`Unknown role: ${role}`);
        for (const [name, spec] of entries) {
          const live = health.agents.find((a) => a.name === spec.preferredAgent);
          console.log(`${name}: ${spec.preferredAgent}${live ? ` (${live.state})` : ''}`);
        }
        return;
      }
      const config = loadConfig(projectCwd);
      const entries = Object.entries(config.roles).filter(([name]) => !role || name === role);
      if (!entries.length) throw new Error(`Unknown role: ${role}`);
      for (const [name, spec] of entries) console.log(`${name}: ${spec.preferredAgent}`);
    });
  roleCmd
    .command('set <role>')
    .description('Atomically switch a role to another configured agent')
    .requiredOption('--agent <name>', 'Agent that should hold the role')
    .action(async (role: string, options: { agent: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      const result = serverUrl
        ? await remoteClient.setPreferredAgent(serverUrl, role, options.agent)
        : setPreferredAgent(projectCwd, role, options.agent);
      console.log(`AgentMaestro: ${result.role} switched ${result.previousAgent} → ${result.agent}`);
      if (result.role === 'architect') {
        console.log(`Start the new architect with: agentmaestro start ${result.agent}`);
      }
    });
  program.addCommand(roleCmd);

  program.addCommand(teamCommand({ cwd, context: () => resolveContext(program, cwd), remote: runRemote }));

  // Called by the SessionStart hook; prints the work-loop instruction as context.
  program
    .command('hook-context')
    .description('Print the auto-start work-loop instruction (used by the SessionStart hook)')
    .requiredOption('--agent <name>', 'Agent name')
    .option('--role <role>', 'Agent role override (normally resolved dynamically)')
    .action(async (options: { agent: string; role?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd, { projectOptional: true });
      if (!serverUrl && !findProjectRoot(cwd)) return; // not an AgentMaestro project
      const role = options.role ?? await currentRole(options.agent, serverUrl, projectCwd);
      hookContext({ agent: options.agent, role });
    });

  program
    .command('hook-stop')
    .description('Wait for AgentMaestro work and resume the current Codex thread (used by the Stop hook)')
    .requiredOption('--agent <name>', 'Agent name')
    .option('--role <role>', 'Agent role override (normally resolved dynamically)')
    .action(async (options: { agent: string; role?: string }) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd, { projectOptional: true });
      if (!serverUrl && !findProjectRoot(cwd)) return; // not an AgentMaestro project
      const role = options.role ?? await currentRole(options.agent, serverUrl, projectCwd);
      await codexStopHook({
        serverUrl,
        projectCwd,
        agent: options.agent,
        role,
      });
    });

  program
    .command('delegate')
    .description('Suggest or auto-delegate open tasks')
    .option('--auto', 'Create handoff automatically')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd);
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          const result = await remoteClient.delegate(serverUrl, options.auto ?? false);
          if (!result.suggestion) { console.log('No open tasks to delegate.'); return; }
          const s = result.suggestion;
          console.log('Suggested delegation:');
          console.log(`  Task: ${s.task.id} — ${s.task.title}`);
          console.log(`  Role: ${s.role}`);
          console.log(`  Preferred agent: ${s.preferredAgent}`);
          if (result.handoff) console.log('AgentMaestro: Handoff created automatically');
          else console.log('Run with --auto to create the handoff.');
        });
      } else {
        await delegate(projectCwd, options);
      }
    });

  program
    .command('update')
    .description('Update AgentMaestro to the latest version')
    .action(async () => {
      await update();
    });

  // ─── mcp ───────────────────────────────────────────────────────────────────
  program
    .command('mcp [action]')
    .description('Start the MCP server (stdio). `agentmaestro mcp install` writes .mcp.json so MCP-aware agents auto-register.')
    .option('--print', 'Dry run: print the config instead of writing .mcp.json')
    .option('--agent <name>', 'Bind the MCP push channel to this agent at startup (recommended: the bridge then pushes from the first second, without waiting for a tool call)')
    .action(async (action: string | undefined, options: { print?: boolean; agent?: string }) => {
      if (action === 'install') {
        installMcp(cwd, { print: options.print, agent: options.agent });
        return;
      }
      await startMcpServer(cwd, { agent: options.agent });
    });

  // ─── hello (presence) ──────────────────────────────────────────────────────
  program
    .command('hello')
    .description('Announce this agent to the hub (shows "<agent> joined" in watchers)')
    .requiredOption('--agent <name>', 'Agent name')
    .option('--role <role>', 'Agent role (architect/implementer/reviewer/tester)')
    .action(async (options) => {
      const { serverUrl } = await resolveContext(program, cwd, { projectOptional: true });
      const role = options.role as string | undefined;
      if (serverUrl) {
        await runRemote(serverUrl, async () => {
          await remoteClient.announce(serverUrl, options.agent, role);
          console.log(`AgentMaestro: ${options.agent} joined${role ? ` (${role})` : ''}`);
        });
      } else {
        // No server: nothing to announce to, but confirm locally.
        console.log(`AgentMaestro: ${options.agent} joined${role ? ` (${role})` : ''} (local — no server to notify)`);
      }
    });

  // ─── start (onboarding) ────────────────────────────────────────────────────
  // Session entry point for an agent. `agentmaestro start codex` (positional) is the
  // form a human types into a fresh session: it prints the binding briefing
  // (loop, check-in channel) first and then does the onboarding (announce, claim
  // the addressed task, show the handoff). `--agent` is kept for scripts/hooks.
  program
    .command('start [agent]')
    .description('Start an agent session: briefing + announce + claim the task addressed to you')
    .option('--agent <name>', 'Agent name (alternative to the positional argument)')
    .option('--role <role>', 'Role (default: from the roster, else implementer)')
    .option('--no-briefing', 'Skip the standing briefing (onboarding output only)')
    .action(async (positional: string | undefined, options: { agent?: string; role?: string; briefing?: boolean }) => {
      const agent = positional ?? options.agent;
      if (!agent) {
        console.error('Which agent? Usage: agentmaestro start <agent>   (e.g. agentmaestro start codex)');
        process.exit(1);
      }
      const { serverUrl, projectCwd } = await resolveContext(program, cwd, { projectOptional: true });
      let role = options.role ?? 'implementer';
      if (options.briefing !== false) {
        role = await startAgentSession({ serverUrl, projectCwd, agent, role: options.role });
        console.log('');
      }
      // The architect claims nothing; its start is the status report.
      if (role === 'architect') return;
      if (serverUrl) {
        await runRemote(serverUrl, () => startAgent({ serverUrl, projectCwd, agent, role }));
      } else {
        await startAgent({ projectCwd, agent, role });
      }
    });

  // ─── work (auto-claim) ──────────────────────────────────────────────────────
  program
    .command('work')
    .description('Wait for a task addressed to you, claim it, and print it (auto-claim loop)')
    .requiredOption('--agent <name>', 'Agent name')
    .option('--role <role>', 'Role (default: implementer)', 'implementer')
    .option('--timeout <sec>', 'Stop waiting after N seconds (default: wait indefinitely)')
    .option('--unattended', 'Unattended mode: never pause for human input — route decisions via `agentmaestro ask`')
    .action(async (options) => {
      const { serverUrl, projectCwd } = await resolveContext(program, cwd, { projectOptional: true });
      const timeoutSec = options.timeout != null ? Number(options.timeout) : undefined;
      const ctx = { serverUrl, projectCwd, agent: options.agent, role: options.role, timeoutSec, unattended: !!options.unattended };
      if (serverUrl) {
        await runRemote(serverUrl, () => workAgent(ctx));
      } else {
        await workAgent(ctx);
      }
    });

  // ─── watch ───────────────────────────────────────────────────────────────
  program
    .command('watch')
    .description('Stream live AgentMaestro events from a running server (SSE)')
    .option('--once', 'Exit 0 after the first event (useful as a blocking wait for agents)')
    .option('--role <role>', 'Client-side role filter (only show events for this role)')
    .option('--await-review', 'Exit when an implementer submits (task → review); architect review-queue notifier')
    .option('--await-message <agent>', 'Exit when an unread message arrives for agent/role; architect message notifier')
    .option('--await-ask', 'Exit when a pending Ask arrives for the architect')
    .option('--await-any <agent>', 'ONE watcher for the whole board: review, Ask, message for <agent>, or a new task. Replaces juggling three separate --await flags')
    .option('--new-only', 'With --await-review/--await-message/--await-ask/--await-any: ignore existing backlog on connect (re-armable without spinning)')
    .option('--ignore-from <agents>', 'With --await-message/--await-any: comma-separated senders to ignore (e.g. "agentmaestro" to mute watchdog reminders)')
    .action(async (options) => {
      const { serverUrl } = await resolveContext(program, cwd, { projectOptional: true });
      if (!serverUrl) {
        console.error('No AgentMaestro server found. Start one with: agentmaestro server start --host 0.0.0.0');
        process.exit(1);
        return;
      }
      await watchEvents(serverUrl, {
        once: options.once as boolean | undefined,
        role: options.role as string | undefined,
        awaitReview: options.awaitReview as boolean | undefined,
        awaitMessage: options.awaitMessage as string | undefined,
        awaitAsk: options.awaitAsk as boolean | undefined,
        awaitAny: options.awaitAny as string | undefined,
        ignoreFrom: typeof options.ignoreFrom === 'string' ? options.ignoreFrom.split(',') : undefined,
        newOnly: options.newOnly as boolean | undefined,
      });
    });

  // ─── server ──────────────────────────────────────────────────────────────
  const serverCmd = new Command('server').description('Optional local API server');
  serverCmd
    .command('start')
    .description('Start the optional AgentMaestro API server')
    .option('-p, --port <port>', 'Port', '4377')
    .option('-h, --host <host>', 'Host to bind to', '127.0.0.1')
    .action((options) => {
      // Serve the project root if we are inside one, so `server start` works
      // from any subdirectory and always serves the single source of truth.
      const projectCwd = findProjectRoot(cwd) ?? cwd;
      serverStart(projectCwd, { port: parseInt(options.port, 10), host: options.host });
    });
  program.addCommand(serverCmd);

  return program;
}
