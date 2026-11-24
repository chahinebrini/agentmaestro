import { displayCli } from './cliNames.js';
import type { Config } from './schema.js';

/** Text of the managed block in AGENTS.md, read by every agent. */
export function agentsMd(projectName: string): string {
  return `# AgentMaestro: ${projectName}

This project coordinates several AI coding agents via AgentMaestro. Commands use the
hub configured for this project (\`serverUrl\` in \`.agentmaestro/agentmaestro.config.json\`
or the \`AGENTMAESTRO_SERVER\` environment variable) or the local project files.
\`agentmaestro team list\` shows who is on the team.

## Start here
**If you are an implementer, RUN this on your first turn (don't just read it):**
\`agentmaestro start <your agent name>\`. It announces you, claims the task addressed
to you and prints it with its handoff so you can begin immediately.

## Rules for every agent
1. Announce yourself on start (\`agentmaestro start …\`, or \`agentmaestro hello --agent <you> --role <your-role>\`).
2. Read \`.agentmaestro/status/latest.md\` and the handoff(s) for your task first.
3. **Only the architect marks a task \`done\`.** Implementers submit finished work
   with \`agentmaestro task review <id>\`, never \`agentmaestro task done\`.
4. Report results as memory: \`agentmaestro memory add --title "<TSK> result" --content "…"\`.
5. Never delete or overwrite files in \`.agentmaestro/\` unless explicitly asked.

Drive the AgentMaestro CLI yourself; the human does not type these commands for you.
`;
}

const ARCHITECT = (name: string) => `## Architect (\`${name}\`)

You delegate work and you hold final say. Implementers cannot close their own tasks.
On start: \`agentmaestro start ${name}\`.

- **Delegate:** \`agentmaestro task create --role implementer …\` plus \`agentmaestro handoff create
  --toRole implementer …\` with scope and acceptance criteria.
- **Review gate, only you close tasks.** Inspect a submission and its memory, then:
  - Satisfied: \`agentmaestro task done <id>\`.
  - Not satisfied: \`agentmaestro task reopen <id> --feedback "<what to fix>"\`. The feedback
    becomes the corrective handoff together with the reopen. A reopen WITHOUT --feedback
    leaves the task open and unclaimable until a handoff follows.
- Record architecture choices: \`agentmaestro decision create\`.
`;

const WORKER = (name: string, role: string) => `## ${role[0]!.toUpperCase()}${role.slice(1)} (\`${name}\`)

**On your first turn, get to work, do not just summarize.**

With the AgentMaestro MCP tools: call **agentmaestro_work** with
\`{ agent: "${name}", role: "${role}" }\`. It waits until a task addressed to you is ready
(newly delegated OR reopened after review), claims it and returns the task and its handoff.

1. Do the task.
2. **Submit for review (NOT done):** **agentmaestro_task_review** \`{ id }\`, and record what
   you did with **agentmaestro_memory_add** \`{ title: "<id> result", content: "…" }\`.
3. Call **agentmaestro_work** again. Loop: work, implement, review, work.

With the CLI: \`agentmaestro start ${name}\`, then \`agentmaestro task review <id>\`, then
\`agentmaestro work --agent ${name} --role ${role}\` in the background.

When you act on a message, reply with \`agentmaestro_message\` so the sender sees progress.
NEVER close a task yourself; only the architect approves and closes.
`;

/** Text of the managed block in CLAUDE.md / CODEX.md / KIMI.md. */
export function cliGuideMd(cli: string, config: Pick<Config, 'agents'>): string {
  const members = Object.entries(config.agents ?? {}).filter(([, agent]) => agent.cli === cli);
  const intro = members.length > 1
    ? `Several agents run in this CLI (${members.map(([name]) => name).join(', ')}). Use the name your session was started with.\n\n`
    : '';
  return `# ${displayCli(cli)} in AgentMaestro

Read \`AGENTS.md\` first.

${intro}${members.map(([name, agent]) => (agent.role === 'architect' ? ARCHITECT(name) : WORKER(name, agent.role))).join('\n')}`;
}
