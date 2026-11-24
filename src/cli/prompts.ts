import { input, confirm, select } from '@inquirer/prompts';
import { discoverServer } from '../discovery.js';
import { AgentCli, DisplayName } from '../core/schema.js';
import { TEAM_TEMPLATES } from '../core/services/teamService.js';
import type { InitOptions } from './commands/init.js';

/** The interactive part of `init`. Returns undefined when the user backs out. */
export async function askInit(
  defaults: InitOptions,
  context: { detected: string[]; hasTeam: boolean; nested: boolean },
): Promise<Partial<InitOptions> | undefined> {
  if (context.nested && !(await confirm({ message: 'Set up a project here anyway?', default: false }))) return undefined;
  const projectName = await input({ message: 'Project name:', default: defaults.projectName });
  const displayName = await input({
    message: 'Display name (title and header of the board):',
    default: defaults.displayName,
    validate: (value) => DisplayName.safeParse(value).success || 'Use 1 to 40 characters.',
  });

  const server = defaults.server ?? await askServerUrl();
  if (server) return { projectName, displayName, server, template: 'none', gitignore: false };

  let template = defaults.template;
  let clis = defaults.clis;
  if (!context.hasTeam && !template) {
    console.log(`Coding CLIs found: ${context.detected.join(', ') || 'none (you can still continue)'}`);
    template = await select({
      message: 'Team:',
      choices: [
        ...Object.entries(TEAM_TEMPLATES).map(([name, t]) => ({ name: `${name}: ${t.summary}`, value: name })),
        { name: 'none: set up the team later', value: 'none' },
      ],
      default: 'pair',
    });
    const picked: string[] = [];
    for (const agent of TEAM_TEMPLATES[template]?.agents ?? []) {
      const cli = await select({
        message: `CLI for ${agent.name} (${agent.role}):`,
        choices: AgentCli.options.map((value) => ({ name: context.detected.includes(value) ? `${value} (found)` : value, value })),
        default: context.detected.includes(agent.cli) || !context.detected.length ? agent.cli : context.detected[0],
      });
      picked.push(`${agent.name}=${cli}`);
    }
    clis = picked.join(',');
  }
  const gitignore = defaults.gitignore ?? await confirm({ message: 'Keep runtime data (database, logs) out of git via .gitignore?', default: true });
  return { projectName, displayName, template, clis, gitignore };
}

async function askServerUrl(): Promise<string | undefined> {
  const mode = await select({
    message: 'Where does the hub run?',
    choices: [
      { name: 'on this machine', value: 'local' },
      { name: 'somewhere else: connect to an existing hub', value: 'remote' },
    ],
    default: 'local',
  });
  if (mode === 'local') return undefined;
  const discovered = await discoverServer(3000);
  if (discovered && await confirm({ message: `Found a hub at ${discovered}. Use it?`, default: false })) return discovered;
  return input({
    message: 'Hub URL (e.g. http://192.0.2.10:4377):',
    validate: (value) => {
      try {
        new URL(value);
        return true;
      } catch {
        return 'Please enter a valid URL.';
      }
    },
  });
}
