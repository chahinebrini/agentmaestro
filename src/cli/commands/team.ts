import { Command } from 'commander';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../../core/config.js';
import { TEAM_TEMPLATES, addAgent, applyTemplate, editAgent, exportTeam, getTeam, importTeam, moveAgent, removeAgent, setDisplayName, setOwnerLabel, viewTeam, type AgentInput, type TeamView } from '../../core/services/teamService.js';
import { parseClis } from './init.js';
import { remoteClient } from '../remoteClient.js';

export function printTeam(team: TeamView): void {
  if (team.agents.length === 0) {
    console.log(`No team yet. Set one up: agentmaestro team template <${team.templates.map((t) => t.name).join('|')}>, or agentmaestro team add <name>`);
    return;
  }
  const children = (id: string | undefined) => team.org.filter((node) => node.parentId === id);
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    const node = team.org.find((n) => n.id === id);
    if (!node || seen.has(id)) return;
    seen.add(id);
    const agent = team.agents.find((a) => a.name === node.agent);
    const details = agent
      ? [agent.role, agent.cli ?? 'other', agent.model, agent.aliases.length ? `formerly ${agent.aliases.join(', ')}` : ''].filter(Boolean).join(', ')
      : node.role ?? '';
    const label = agent && node.label !== agent.name ? `${agent.name} "${node.label}"` : node.label;
    console.log(`${'  '.repeat(depth)}${label}${details ? `  (${details})` : ''}`);
    for (const child of children(id)) walk(child.id, depth + 1);
  };
  for (const root of children(undefined)) walk(root.id, 0);
  for (const problem of team.problems) console.log(`Problem: ${problem}`);
}

interface Context { serverUrl?: string; projectCwd: string }
export interface TeamCommandDeps {
  cwd: string;
  context: () => Promise<Context>;
  remote: (serverUrl: string, fn: () => Promise<void>) => Promise<void>;
}

export function teamCommand({ cwd, context, remote }: TeamCommandDeps): Command {
  const team = new Command('team').description('Set up and change the team');
  const run = async (viaHub: (url: string) => Promise<TeamView>, local: (root: string) => TeamView, done?: string) => {
    const { serverUrl, projectCwd } = await context();
    const finish = (view: TeamView) => {
      if (done) console.log(`AgentMaestro: ${done}`);
      printTeam(view);
    };
    if (serverUrl) await remote(serverUrl, async () => finish(await viaHub(serverUrl)));
    else finish(local(projectCwd));
  };
  const fields = (cmd: Command) => cmd
    .option('--role <role>', 'architect | implementer | reviewer | tester')
    .option('--cli <cli>', 'Coding CLI: claude | codex | kimi | other')
    .option('--model <model>', 'Model name to display')
    .option('--title <text>', 'What this agent does')
    .option('--parent <name>', 'Agent it reports to, or "owner"')
    .option('--dispatch <mode>', 'loop (claims work itself) | architect (started by the architect)');

  team.command('list').description('Show the team').action(() => run((url) => remoteClient.getTeam(url), getTeam));

  fields(team.command('add <name>').description('Add an agent')).action((name: string, options: Omit<AgentInput, 'name'>) =>
    run((url) => remoteClient.addAgent(url, { name, ...options }), (root) => viewTeam(addAgent(root, { name, ...options })), `${name} added`));

  fields(team.command('edit <name>').description('Change or rename an agent').option('--name <name>', 'New name; the old one keeps working as an alias'))
    .action((name: string, options: Partial<AgentInput>) =>
      run((url) => remoteClient.editAgent(url, name, options), (root) => viewTeam(editAgent(root, name, options)), `${name} updated`));

  team.command('remove <name>').description('Remove an agent').option('--reassign <name>', 'Hand its unfinished tasks to this agent')
    .action((name: string, options: { reassign?: string }) =>
      run((url) => remoteClient.removeAgent(url, name, options.reassign), (root) => viewTeam(removeAgent(root, name, options)), `${name} removed`));

  team.command('move <name>').description('Let an agent report to someone else').requiredOption('--parent <name>', 'Agent it reports to, or "owner"')
    .action((name: string, options: { parent: string }) =>
      run((url) => remoteClient.moveAgent(url, name, options.parent), (root) => viewTeam(moveAgent(root, name, options.parent)), `${name} now reports to ${options.parent}`));

  team.command('set-owner <label>').description('Name shown for the human at the top')
    .action((label: string) => run((url) => remoteClient.setOwner(url, label), (root) => viewTeam(setOwnerLabel(root, label)), `owner is now "${label}"`));

  team.command('display-name <name>').description('Name shown in titles and header of the board')
    .action((name: string) => run((url) => remoteClient.setDisplayName(url, name), (root) => viewTeam(setDisplayName(root, name)), `display name is now "${name}"`));

  team.command('validate').description('Check the team; exits with 1 when something is wrong').action(async () => {
    const { serverUrl, projectCwd } = await context();
    const { problems } = serverUrl ? await remoteClient.getTeam(serverUrl) : getTeam(projectCwd);
    for (const problem of problems) console.error(`Problem: ${problem}`);
    if (problems.length) process.exitCode = 1;
    else console.log('The team is valid.');
  });

  team.command('template [name]').description('Set up the team from a template')
    .option('--clis <list>', 'CLIs per agent, e.g. lead=claude,dev-1=kimi')
    .option('--force', 'Replace an existing team')
    .action(async (name: string | undefined, options: { clis?: string; force?: boolean }) => {
      if (!name) {
        for (const [key, t] of Object.entries(TEAM_TEMPLATES)) console.log(`${key.padEnd(6)} ${t.summary}`);
        return;
      }
      const request = { force: !!options.force, clis: parseClis(options.clis) };
      await run((url) => remoteClient.applyTemplate(url, { name, ...request }), (root) => viewTeam(applyTemplate(root, name, request)), `team set up from "${name}"`);
    });

  team.command('import <file>').description('Replace the team with an agentmaestro-org block from a Markdown or YAML file')
    .action(async (file: string) => {
      const text = readFileSync(resolve(cwd, file), 'utf-8');
      await run((url) => remoteClient.importTeam(url, text), (root) => viewTeam(importTeam(root, text)), `team imported from ${file}`);
    });

  team.command('export [file]').description('Print the team as an agentmaestro-org block, or write it to a new file')
    .action(async (file?: string) => {
      const { serverUrl, projectCwd } = await context();
      const text = serverUrl ? await remoteClient.exportTeam(serverUrl) : exportTeam(loadConfig(projectCwd));
      if (!file) process.stdout.write(text);
      else {
        writeFileSync(resolve(cwd, file), text, { flag: 'wx' }); // never overwrite
        console.log(`AgentMaestro: team written to ${file}`);
      }
    });

  return team;
}
