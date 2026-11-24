import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../src/cli/commands/init.js';
import { HTML_MARKERS, upsertBlock } from '../src/core/managedBlock.js';
import { getConfigPath } from '../src/core/paths.js';
import { loadConfig } from '../src/core/config.js';
import { installMcp } from '../src/mcp/install.js';
import { agentSetup, resolveSetup } from '../src/cli/commands/agentSetup.js';

let cwd: string;
const file = (name: string) => join(cwd, name);
const bytes = (name: string) => readFileSync(file(name));
const snapshot = () => Object.fromEntries(readdirSync(cwd, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'latin1')]));

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'am-init-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

describe('init keeps existing files', () => {
  it('only adds its block, byte for byte, also with CRLF, BOM and invalid UTF-8', async () => {
    const own = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Mine\r\nkeep \t\r\n'), Buffer.from([0xff, 0xfe]), Buffer.from('\r\nend')]);
    writeFileSync(file('CLAUDE.md'), own);
    await init(cwd, { yes: true, template: 'solo' });
    const after = bytes('CLAUDE.md');
    expect(after.subarray(0, own.length).equals(own)).toBe(true);
    expect(after.toString('latin1').replace(/\r\n/g, '')).not.toContain('\n');
  });
  it('replaces only the block on a second run and is idempotent', async () => {
    writeFileSync(file('AGENTS.md'), `before\n${HTML_MARKERS.start}\nold\n${HTML_MARKERS.end}\nafter without newline`);
    await init(cwd, { yes: true, template: 'pair', gitignore: true });
    const text = bytes('AGENTS.md').toString();
    expect(text.startsWith(`before\n${HTML_MARKERS.start}\n`)).toBe(true);
    expect(text.endsWith(`${HTML_MARKERS.end}\nafter without newline`)).toBe(true);
    expect(text).not.toContain('\nold\n');
    const first = snapshot();
    await init(cwd, { yes: true, gitignore: true });
    expect(snapshot()).toEqual(first);
  });
  it.each([
    ['missing end', `a\n${HTML_MARKERS.start}\nimportant`],
    ['missing start', `a\n${HTML_MARKERS.end}\nimportant`],
    ['reversed', `${HTML_MARKERS.end}\nx\n${HTML_MARKERS.start}`],
    ['doubled', `${HTML_MARKERS.start}\n${HTML_MARKERS.end}\n${HTML_MARKERS.start}\n${HTML_MARKERS.end}`],
  ])('changes nothing at all when the markers are damaged: %s', async (_name, text) => {
    writeFileSync(file('CLAUDE.md'), text);
    await expect(init(cwd, { yes: true, template: 'solo' })).rejects.toThrow('CLAUDE.md');
    expect(readdirSync(cwd)).toEqual(['CLAUDE.md']);
    expect(bytes('CLAUDE.md').toString()).toBe(text);
  });
  it('ignores markers quoted inside a sentence', () => {
    const text = `Use ${HTML_MARKERS.start} to mark.\n`;
    expect(upsertBlock(Buffer.from(text), 'x', HTML_MARKERS).toString().startsWith(text)).toBe(true);
  });
  it('writes through a symlink and only once', async () => {
    writeFileSync(file('AGENTS.md'), 'own\n');
    symlinkSync('AGENTS.md', file('CLAUDE.md'));
    await init(cwd, { yes: true, template: 'solo' });
    expect(lstatSync(file('CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(bytes('AGENTS.md').toString().split(HTML_MARKERS.start)).toHaveLength(2);
  });
  it('leaves .gitignore alone unless asked', async () => {
    writeFileSync(file('.gitignore'), 'node_modules');
    await init(cwd, { yes: true });
    expect(bytes('.gitignore').toString()).toBe('node_modules');
    await init(cwd, { yes: true, gitignore: true });
    expect(bytes('.gitignore').toString()).toMatch(/^node_modules\n\n# agentmaestro:start\n/);
  });
});

describe('init keeps an existing config', () => {
  it('adds what is missing and keeps team and unknown keys', async () => {
    await init(cwd, { yes: true, template: 'pair', projectName: 'one' });
    const config = { ...JSON.parse(bytes('.agentmaestro/agentmaestro.config.json').toString()), custom: [1] };
    writeFileSync(getConfigPath(cwd), JSON.stringify(config));
    await init(cwd, { yes: true, template: 'solo', displayName: 'Crew' });
    const after = JSON.parse(readFileSync(getConfigPath(cwd), 'utf-8'));
    expect(after).toMatchObject({ projectName: 'one', displayName: 'Crew', custom: [1] });
    expect(Object.keys(after.agents)).toEqual(['lead', 'dev-1']);
  });
  it('refuses a damaged config, and backs it up with --reset', async () => {
    mkdirSync(file('.agentmaestro'));
    writeFileSync(getConfigPath(cwd), '{ broken');
    await expect(init(cwd, { yes: true })).rejects.toThrow('--reset');
    expect(readFileSync(getConfigPath(cwd), 'utf-8')).toBe('{ broken');
    await init(cwd, { yes: true, reset: true });
    const backups = readdirSync(file('.agentmaestro/backups'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(file(`.agentmaestro/backups/${backups[0]}`), 'utf-8')).toBe('{ broken');
    expect(loadConfig(cwd).agents).toHaveProperty('lead');
  });
  it('--dry-run writes nothing', async () => {
    writeFileSync(file('CLAUDE.md'), 'mine');
    await init(cwd, { yes: true, dryRun: true });
    expect(readdirSync(cwd)).toEqual(['CLAUDE.md']);
  });
  it('rejects bad input before writing', async () => {
    await expect(init(cwd, { yes: true, template: 'nope' })).rejects.toThrow('Unknown template');
    await expect(init(cwd, { yes: true, server: 'ftp://x' })).rejects.toThrow('not an http(s) URL');
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe('init in a terminal-less environment', () => {
  const bin = join(process.cwd(), 'bin', 'agentmaestro.js');
  it('does not hang without --yes', () => {
    const result = spawnSync(process.execPath, [bin, 'init'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    expect(result.status).toBe(0);
    expect(loadConfig(cwd).displayName).toBe('AgentMaestro');
  }, 20_000);
  it('warns below a git root and inside another project', () => {
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync(process.execPath, [bin, 'init', '--yes'], { cwd, stdio: 'ignore' });
    mkdirSync(file('sub'));
    const { stderr, status } = spawnSync(process.execPath, [bin, 'init', '--yes'], { cwd: file('sub'), encoding: 'utf-8' });
    expect(status).toBe(0);
    expect(stderr).toContain('inside the AgentMaestro project');
    expect(stderr).toContain('not the root of the git repository');
  }, 20_000);
});

describe('files of other tools', () => {
  it('does not replace a malformed .mcp.json or settings.json', () => {
    writeFileSync(file('.mcp.json'), '{ "mcpServers": ');
    expect(() => installMcp(cwd)).toThrow('not valid JSON');
    expect(bytes('.mcp.json').toString()).toBe('{ "mcpServers": ');
    mkdirSync(file('.claude'));
    writeFileSync(file('.claude/settings.json'), '// mine');
    expect(() => agentSetup(cwd, { agent: 'lead', role: 'architect', cli: 'claude' })).toThrow('not valid JSON');
    expect(bytes('.claude/settings.json').toString()).toBe('// mine');
  });
  it('registers the MCP server without guessing a hub and keeps other servers', () => {
    writeFileSync(file('.mcp.json'), '{"mcpServers":{"other":{"command":"x"}}}');
    installMcp(cwd);
    expect(JSON.parse(bytes('.mcp.json').toString()).mcpServers).toEqual({ other: { command: 'x' }, agentmaestro: { command: 'agentmaestro', args: ['mcp'] } });
  });
  it('keeps the rest of a Codex config when the end marker is missing', () => {
    const dir = join(process.env.HOME!, '.codex');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'config.toml');
    agentSetup(cwd, { agent: 'dev-1', role: 'implementer', cli: 'codex' });
    const damaged = `${readFileSync(path, 'utf-8').split('# <<<')[0]}[mcp_servers.other]\ncommand = "x"\n`;
    writeFileSync(path, damaged);
    expect(() => agentSetup(cwd, { agent: 'dev-1', role: 'implementer', cli: 'codex' })).toThrow('markers');
    expect(readFileSync(path, 'utf-8')).toBe(damaged);
    rmSync(path);
  });
  it('takes role and CLI from the team, never from the name', async () => {
    await init(cwd, { yes: true, template: 'pair', clis: 'dev-1=kimi' });
    const team = { agents: Object.entries(loadConfig(cwd).agents!).map(([name, a]) => ({ name, ...a, parent: null })) };
    expect(resolveSetup(team as never, 'DEV-1')).toMatchObject({ agent: 'dev-1', role: 'implementer', cli: 'kimi' });
    expect(() => resolveSetup(team as never, 'codex')).toThrow('not on the team');
    agentSetup(cwd, { agent: 'x', role: 'implementer', cli: 'other' });
    expect(existsSync(join(process.env.HOME!, '.codex', 'config.toml'))).toBe(false);
  });
});
