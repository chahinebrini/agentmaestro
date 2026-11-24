import { existsSync, readFileSync } from 'fs';
import { getConfigPath } from './paths.js';
import { ConfigSchema, WatchdogConfigSchema, type Config } from './schema.js';
import { withFileLock, writeFileAtomic } from './safeWrite.js';

export const DEFAULT_DISPLAY_NAME = 'AgentMaestro';

/** A config without a team. Use a team template or `team add` to create one. */
export function defaultConfig(projectName: string): Config {
  return {
    version: '1',
    projectName,
    displayName: DEFAULT_DISPLAY_NAME,
    delegationMode: 'suggest',
    roles: {},
    serverUrl: undefined,
    watchdog: WatchdogConfigSchema.parse({}),
  };
}

export function loadConfig(cwd: string): Config {
  const path = getConfigPath(cwd);
  if (!existsSync(path)) {
    throw new Error('AgentMaestro not initialized. Run: agentmaestro init');
  }
  const raw = JSON.parse(readFileSync(path, 'utf-8'));
  return ConfigSchema.parse(raw);
}

export function saveConfig(cwd: string, config: Config): void {
  writeFileAtomic(getConfigPath(cwd), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * Read-modify-write under a lock, so concurrent writers (CLI, hub, several
 * processes) never lose each other's changes. `change` may throw to abort.
 */
export function updateConfig(cwd: string, change: (config: Config) => Config | void): Config {
  return withFileLock(getConfigPath(cwd), () => {
    const config = loadConfig(cwd);
    const next = ConfigSchema.parse(change(config) ?? config);
    saveConfig(cwd, next);
    return next;
  });
}
