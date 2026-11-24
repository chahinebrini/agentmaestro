import { existsSync, mkdirSync, readFileSync, realpathSync } from 'fs';
import { accessSync, constants } from 'node:fs';
import { basename, delimiter, dirname, join, relative } from 'path';
import { getAgentMaestroDir, getConfigPath, findProjectRoot } from '../../core/paths.js';
import { DEFAULT_DISPLAY_NAME, defaultConfig } from '../../core/config.js';
import { ConfigSchema, DisplayName, type Config } from '../../core/schema.js';
import { agentsMd, cliGuideMd } from '../../core/templates.js';
import { CLI_INFO } from '../../core/cliNames.js';
import { HASH_MARKERS, HTML_MARKERS, upsertBlock, type BlockMarkers } from '../../core/managedBlock.js';
import { withFileLock, writeFileAtomic } from '../../core/safeWrite.js';
import { TEAM_TEMPLATES, buildTemplate, validateTeam } from '../../core/services/teamService.js';
import { discoverServer } from '../../discovery.js';
import { askInit } from '../prompts.js';

export interface InitOptions {
  projectName?: string;
  displayName?: string;
  yes?: boolean;
  /** URL of an existing hub, or "auto" to look for one on the network. */
  server?: string;
  /** solo | pair | team | none */
  template?: string;
  /** "lead=claude,dev-1=kimi" */
  clis?: string;
  gitignore?: boolean;
  reset?: boolean;
  dryRun?: boolean;
  /** Defaults to whether stdin and stdout are terminals. */
  interactive?: boolean;
}

const RUNTIME_FILES = [
  '.agentmaestro/.index.sqlite*',
  '.agentmaestro/hub.json',
  '.agentmaestro/.counter.json.lock/',
  '.agentmaestro/*.lock/',
  '.agentmaestro/**/*.log',
  '.agentmaestro/**/*.tmp',
  '.agentmaestro/status/',
  '.agentmaestro/backups/',
];

interface Change { path: string; before: Buffer | undefined; after: Buffer }

/** Coding CLIs found in PATH. Only used as a suggestion. */
export function detectClis(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? (bin: string) => [`${bin}.cmd`, `${bin}.exe`] : (bin: string) => [bin];
  return Object.entries(CLI_INFO)
    .filter(([, info]) => dirs.some((dir) => names(info.binary).some((name) => {
      try {
        accessSync(join(dir, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    })))
    .map(([cli]) => cli);
}

export function parseClis(text: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (text ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const [name, cli, extra] = part.split('=');
    if (!name || !cli || extra !== undefined) throw new Error(`Cannot read "${part}", expected <agent>=<cli>`);
    result[name.trim()] = cli.trim();
  }
  return result;
}

function readOptional(path: string): Buffer | undefined {
  return existsSync(path) ? readFileSync(path) : undefined;
}

function existingConfig(path: string): Record<string, unknown> | undefined {
  const raw = readOptional(path);
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw.toString('utf-8')) as unknown;
    ConfigSchema.parse(value);
    return value as Record<string, unknown>;
  } catch (err) {
    throw new Error(`The existing ${path} cannot be read and was not changed. Fix it, or start over with --reset (keeps a backup). ${err instanceof Error ? err.message : ''}`);
  }
}

export async function init(cwd: string, options: InitOptions): Promise<void> {
  const interactive = options.interactive ?? (!options.yes && !!process.stdin.isTTY && !!process.stdout.isTTY);
  const configPath = getConfigPath(cwd);
  const previous = options.reset ? undefined : existingConfig(configPath);
  const detected = detectClis();
  const warnings = locationWarnings(cwd);

  let choice = options;
  if (interactive) {
    for (const warning of warnings) console.log(`Warning: ${warning}`);
    const answers = await askInit(
      { ...options, projectName: options.projectName ?? (previous?.projectName as string | undefined) ?? basename(cwd), displayName: options.displayName ?? (previous?.displayName as string | undefined) ?? DEFAULT_DISPLAY_NAME },
      { detected, hasTeam: hasTeam(previous), nested: warnings.length > 0 },
    );
    if (!answers) {
      console.log('Nothing was changed.');
      return;
    }
    choice = { ...options, ...answers };
  }

  let serverUrl = choice.server;
  if (serverUrl === 'auto') {
    serverUrl = await discoverServer(3000);
    if (!serverUrl) throw new Error('No hub answered on the network. Pass its address with --server <url>.');
  }
  if (serverUrl !== undefined && !/^https?:\/\//.test(serverUrl)) throw new Error(`"${serverUrl}" is not an http(s) URL`);

  // Existing values win unless the caller asked for something else explicitly.
  const config = ConfigSchema.parse({ ...defaultConfig(choice.projectName ?? basename(cwd)), ...previous }) as Config;
  if (choice.projectName) config.projectName = choice.projectName;
  if (choice.displayName) config.displayName = DisplayName.parse(choice.displayName);
  if (serverUrl) config.serverUrl = serverUrl;

  const notes: string[] = [];
  const template = choice.template ?? (serverUrl ? 'none' : 'pair');
  if (template !== 'none') {
    const team = buildTemplate(template, parseClis(choice.clis));
    if (hasTeam(previous)) {
      if (choice.template) notes.push(`The existing team was kept. Replace it with: agentmaestro team template ${template} --force`);
    } else Object.assign(config, team);
  }
  const problems = validateTeam(config);
  if (problems.length) throw new Error(`Invalid team: ${problems.join('; ')}`);

  // Plan every change first, then write. A problem in one file changes nothing.
  const changes: Change[] = [];
  const add = (path: string, after: Buffer) => {
    const before = readOptional(path);
    if (!before || !before.equals(after)) changes.push({ path, before, after });
  };
  const addBlock = (file: string, body: string, markers: BlockMarkers) => {
    const path = join(cwd, file);
    const before = readOptional(path);
    try {
      add(path, upsertBlock(before, body, markers));
    } catch (err) {
      throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const configText = `${JSON.stringify(previous ? mergeKeepingOrder(previous, config) : config, null, 2)}\n`;
  const oldConfig = readOptional(configPath);
  if (options.reset && oldConfig) {
    add(join(getAgentMaestroDir(cwd), 'backups', `agentmaestro.config.${new Date().toISOString().replace(/[:.]/g, '-')}.json`), oldConfig);
  }
  if (!previous || JSON.stringify(previous) !== JSON.stringify(JSON.parse(configText))) add(configPath, Buffer.from(configText));

  addBlock('AGENTS.md', agentsMd(config.projectName), HTML_MARKERS);
  const used = new Set(Object.values(config.agents ?? {}).map((agent) => agent.cli));
  const agentsTarget = realpath(join(cwd, 'AGENTS.md'));
  for (const [cli, info] of Object.entries(CLI_INFO)) {
    if (!used.has(cli as never)) continue;
    if (realpath(join(cwd, info.guide)) === agentsTarget) {
      notes.push(`${info.guide} is a link to AGENTS.md; only AGENTS.md was updated.`);
      continue;
    }
    addBlock(info.guide, cliGuideMd(cli, config), HTML_MARKERS);
  }
  if (choice.gitignore) addBlock('.gitignore', RUNTIME_FILES.join('\n'), HASH_MARKERS);

  if (options.dryRun) {
    console.log(changes.length ? 'Would change:' : 'Nothing to change.');
    for (const change of changes) console.log(`  ${change.before ? 'update' : 'create'}  ${relative(cwd, change.path)}`);
    return;
  }

  const dir = getAgentMaestroDir(cwd);
  mkdirSync(dir, { recursive: true });
  for (const sub of ['tasks', 'handoffs', 'decisions', 'memory', 'status']) mkdirSync(join(dir, sub), { recursive: true });
  withFileLock(configPath, () => {
    for (const change of changes) {
      const now = readOptional(change.path);
      const unchanged = now === undefined ? change.before === undefined : change.before !== undefined && now.equals(change.before);
      if (!unchanged) throw new Error(`${change.path} changed while init was running; run it again`);
    }
    for (const change of changes) writeFileAtomic(change.path, change.after);
  });

  if (!interactive) for (const warning of warnings) console.error(`Warning: ${warning}`);
  printSummary(cwd, config, changes, notes, { detected, gitignore: !!choice.gitignore });
}

function hasTeam(config: Record<string, unknown> | undefined): boolean {
  return Object.keys((config?.agents as object | undefined) ?? {}).length > 0;
}

/** Keep the user's key order and unknown keys; only add or update. */
function mergeKeepingOrder(previous: Record<string, unknown>, next: Config): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    if (key in previous && JSON.stringify(ConfigSchema.parse(previous)[key]) === JSON.stringify(value)) continue;
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function realpath(path: string): string {
  return existsSync(path) ? realpathSync(path) : path;
}

function locationWarnings(cwd: string): string[] {
  const warnings: string[] = [];
  const outer = findProjectRoot(dirname(cwd));
  if (outer && outer !== cwd) warnings.push(`this directory is inside the AgentMaestro project ${outer}; commands run here will use the new project instead.`);
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      if (dir !== cwd) warnings.push(`this is not the root of the git repository (${dir}).`);
      break;
    }
    if (dirname(dir) === dir) break;
  }
  return warnings;
}

function printSummary(cwd: string, config: Config, changes: Change[], notes: string[], info: { detected: string[]; gitignore: boolean }): void {
  console.log(`AgentMaestro: ${changes.length ? 'set up' : 'already set up, nothing changed'} for "${config.projectName}".`);
  for (const change of changes) console.log(`  ${change.before ? 'updated' : 'created'}  ${relative(cwd, change.path)}`);
  for (const note of notes) console.log(note);
  const missing = [...new Set(Object.values(config.agents ?? {}).map((a) => a.cli))]
    .filter((cli): cli is 'claude' | 'codex' | 'kimi' => !!cli && cli in CLI_INFO && !info.detected.includes(cli));
  if (missing.length) console.log(`Not found in PATH: ${missing.join(', ')}. Change an agent's CLI with: agentmaestro team edit <name> --cli <cli>`);
  if (!info.gitignore) console.log('Runtime data (database, logs) should stay out of git: run init again with --gitignore to add it to .gitignore.');

  console.log('After team changes, run init again to refresh the guides (CLAUDE.md, CODEX.md, KIMI.md).');
  console.log('\nNext steps:');
  if (config.serverUrl) {
    console.log(`  agentmaestro status            # uses the hub at ${config.serverUrl}`);
    return;
  }
  const agents = Object.keys(config.agents ?? {});
  if (!agents.length) console.log(`  agentmaestro team template <${Object.keys(TEAM_TEMPLATES).join('|')}>   # set up a team`);
  console.log('  agentmaestro server start      # hub and board on http://127.0.0.1:4377');
  for (const name of agents) console.log(`  agentmaestro agent setup ${name.padEnd(14)} # install start hooks for ${name}`);
}
