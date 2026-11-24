import { join } from 'node:path';
import { findProjectRoot } from '../core/paths.js';
import { readJsonObject, writeFileAtomic } from '../core/safeWrite.js';
import { loadConfig } from '../core/config.js';

/**
 * Register the AgentMaestro MCP server with as little friction as possible.
 *
 * Default: writes/merges a project `.mcp.json` — the standard config that Claude
 * Code (and any `.mcp.json`-aware MCP client) auto-discovers, so those agents
 * register with zero hand-editing. For CLIs that use a GLOBAL config instead
 * (Codex / Kimi) it prints a ready-to-paste snippet. `--print` is a dry run.
 */
function resolveUrl(root: string): string | undefined {
  let serverUrl = process.env.AGENTMAESTRO_SERVER || undefined;
  if (!serverUrl) {
    try {
      serverUrl = loadConfig(root).serverUrl;
    } catch {
      /* no project config */
    }
  }
  // Without a configured hub the bridge finds this project's running hub itself.
  return serverUrl;
}

export function installMcp(cwd: string, opts: { print?: boolean; agent?: string } = {}): void {
  const root = findProjectRoot(cwd) ?? cwd;
  const url = resolveUrl(root);
  const args = ['mcp', ...(opts.agent ? ['--agent', opts.agent] : [])];
  const serverDef = { command: 'agentmaestro', args, ...(url ? { env: { AGENTMAESTRO_SERVER: url } } : {}) };
  const out = (s = '') => process.stdout.write(s + '\n');

  out();
  out('AgentMaestro MCP — registration');
  out('═══════════════════════════');
  out(`Hub URL: ${url ?? 'the running hub of this project'}`);

  const mcpJsonPath = join(root, '.mcp.json');
  if (opts.print) {
    out('');
    out(`Would write ${mcpJsonPath}:`);
    out(JSON.stringify({ mcpServers: { agentmaestro: serverDef } }, null, 2));
  } else {
    const json = readJsonObject(mcpJsonPath) as { mcpServers?: Record<string, unknown> };
    if (!json.mcpServers) json.mcpServers = {};
    json.mcpServers.agentmaestro = serverDef;
    writeFileAtomic(mcpJsonPath, JSON.stringify(json, null, 2) + '\n');
    out('');
    out(`✓ Wrote ${mcpJsonPath}`);
    out('  → Claude Code (and any .mcp.json-aware client) opened here auto-registers it.');
  }

  out('');
  out('For CLIs that use a GLOBAL config instead of project .mcp.json:');
  out('');
  out('── Codex (~/.codex/config.toml) ──');
  out('  [mcp_servers.agentmaestro]');
  out('  command = "agentmaestro"');
  out(`  args = ${JSON.stringify(args)}`);
  if (url) out(`  env = { AGENTMAESTRO_SERVER = "${url}" }`);
  out('');
  out('── Kimi (its MCP config) ──');
  out(`  stdio server — command: agentmaestro  args: ${JSON.stringify(args)}${url ? `  env: AGENTMAESTRO_SERVER=${url}` : ''}`);
  out('');
}
