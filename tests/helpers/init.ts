import { init as realInit, type InitOptions } from '../../src/cli/commands/init.js';
import { existsSync } from 'node:fs';
import { getConfigPath } from '../../src/core/paths.js';
import { loadConfig, saveConfig } from '../../src/core/config.js';

/** A fresh project whose roles point at claude and codex, without a fixed roster. */
export function init(cwd: string, options: InitOptions): Promise<void> {
  // Many tests call this without await; everything below runs synchronously.
  const done = realInit(cwd, { template: 'none', ...options });
  if (!existsSync(getConfigPath(cwd))) return done;
  const config = loadConfig(cwd);
  if (config.agents) return done;
  const roles = { architect: 'claude', implementer: 'codex', reviewer: 'claude', tester: 'codex' };
  config.roles = Object.fromEntries(Object.entries(roles).map(([role, preferredAgent]) => [role, { preferredAgent }]));
  saveConfig(cwd, config);
  return done;
}
