import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../src/cli/commands/init.js';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { getConfigPath } from '../src/core/paths.js';
import { createTask, claimTask, getTask, reviewTask, doneTask } from '../src/core/services/taskService.js';
import { agentIdentity } from '../src/core/services/identityService.js';
import { setPreferredAgent } from '../src/core/services/roleService.js';
import {
  TEAM_TEMPLATES, addAgent, applyTemplate, buildTemplate, editAgent, exportTeam, importTeam, moveAgent, removeAgent, setDisplayName, setOwnerLabel, validateTeam,
} from '../src/core/services/teamService.js';

let cwd: string;
const raw = () => readFileSync(getConfigPath(cwd), 'utf-8');
const task = (assignedTo: string) => createTask(cwd, { title: 'Work', role: 'implementer', assignedTo });

beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'am-team-'));
  await init(cwd, { yes: true, template: 'pair' });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('templates', () => {
  it.each(Object.keys(TEAM_TEMPLATES))('%s is valid', (name) => {
    expect(validateTeam(buildTemplate(name))).toEqual([]);
  });
  it('lets the CLI be chosen per agent and rejects unknown ones', () => {
    expect(buildTemplate('pair', { 'dev-1': 'kimi' }).agents?.['dev-1']).toMatchObject({ cli: 'kimi', kind: 'moonshot' });
    expect(() => buildTemplate('pair', { ghost: 'kimi' })).toThrow('no agent "ghost"');
    expect(() => buildTemplate('pair', { lead: 'vim' })).toThrow('Unknown CLI');
    expect(() => buildTemplate('toString')).toThrow('Unknown template');
  });
  it('does not replace a team without force', () => {
    expect(() => applyTemplate(cwd, 'solo')).toThrow('already is a team');
    applyTemplate(cwd, 'solo', { force: true });
    expect(Object.keys(loadConfig(cwd).agents ?? {})).toEqual(['lead']);
  });
  it('does not drop an agent with unfinished tasks, not even with force', () => {
    task('dev-1');
    const before = raw();
    expect(() => applyTemplate(cwd, 'solo', { force: true })).toThrow(/unfinished tasks \(TSK-0001\)/);
    expect(raw()).toBe(before);
  });
});

describe('validateTeam', () => {
  const problems = (change: (team: ReturnType<typeof loadConfig>) => void) => {
    const config = loadConfig(cwd);
    change(config);
    return validateTeam(config).join('\n');
  };
  it('accepts an empty config', () => expect(validateTeam({ roles: {} })).toEqual([]));
  it('finds a second root', () => expect(problems((c) => { delete c.org![2]!.parentId; })).toContain('exactly one root'));
  it('finds cycles', () => expect(problems((c) => { c.org![1]!.parentId = c.org![2]!.id; })).toContain('cycle'));
  it('finds unknown parents', () => expect(problems((c) => { c.org![2]!.parentId = 'nope'; })).toContain('unknown position "nope"'));
  it('finds duplicate names and aliases, ignoring case', () => expect(problems((c) => { c.agents!.lead!.aliases = ['DEV-1']; })).toContain('used more than once'));
  it('finds a second and a missing architect', () => {
    expect(problems((c) => { c.agents!['dev-1']!.role = 'architect'; })).toContain('exactly one architect');
    expect(problems((c) => { c.agents!.lead!.role = 'tester'; })).toContain('needs an architect');
  });
  it('finds a role pointing to nobody', () => expect(problems((c) => { c.roles.tester = { preferredAgent: 'ghost' }; })).toContain('unknown agent "ghost"'));
  it('finds agents without a position', () => expect(problems((c) => { c.org!.pop(); })).toContain('has no position'));
});

describe('add, edit, move', () => {
  it('adds below the architect by default', () => {
    const config = addAgent(cwd, { name: 'dev-2', cli: 'kimi' });
    expect(config.agents?.['dev-2']).toMatchObject({ role: 'implementer', cli: 'kimi' });
    expect(config.org?.find((n) => n.agent === 'dev-2')?.parentId).toBe('agent:lead');
  });
  it.each(['', 'a b', '../x', '<b>', '-x', 'owner', 'Architect', '__proto__', 'constructor', 'x'.repeat(41)])('rejects the name %j', (name) => {
    const before = raw();
    expect(() => addAgent(cwd, { name })).toThrow();
    expect(raw()).toBe(before);
  });
  it('rejects taken names, unknown parents and unknown roles', () => {
    expect(() => addAgent(cwd, { name: 'DEV-1' })).toThrow('already exists');
    expect(() => addAgent(cwd, { name: 'x', parent: 'ghost' })).toThrow('Unknown position');
    expect(() => addAgent(cwd, { name: 'x', role: 'king' })).toThrow('role');
  });
  it('keeps exactly one architect when another agent is promoted', () => {
    const config = editAgent(cwd, 'dev-1', { role: 'architect' });
    expect(config.agents?.lead?.role).toBe('implementer');
    expect(config.roles.architect?.preferredAgent).toBe('dev-1');
    expect(() => editAgent(cwd, 'dev-1', { role: 'tester' })).toThrow('is the architect');
  });
  it('refuses cycles when moving', () => {
    addAgent(cwd, { name: 'dev-2', parent: 'dev-1' });
    const before = raw();
    expect(() => moveAgent(cwd, 'dev-1', 'dev-2')).toThrow('cycle');
    expect(() => moveAgent(cwd, 'dev-1', 'dev-1')).toThrow('cycle');
    expect(raw()).toBe(before);
    expect(moveAgent(cwd, 'dev-2', 'owner').org?.find((n) => n.agent === 'dev-2')?.parentId).toBe('owner');
  });
  it('keeps roles pointing at the architect when it is preferred for other roles', () => {
    setPreferredAgent(cwd, 'tester', 'lead');
    expect(loadConfig(cwd).agents?.lead?.role).toBe('architect');
    expect(validateTeam(loadConfig(cwd))).toEqual([]);
  });
});

describe('rename', () => {
  it('keeps the old name as alias and unfinished tasks working', () => {
    const open = task('dev-1');
    const running = task('dev-1');
    const finished = task('dev-1');
    claimTask(cwd, finished.id, 'dev-1');
    reviewTask(cwd, finished.id);
    doneTask(cwd, finished.id);
    claimTask(cwd, running.id, 'dev-1');

    const config = editAgent(cwd, 'dev-1', { name: 'builder' });
    expect(config.agents?.builder?.aliases).toEqual(['dev-1']);
    expect(config.roles.implementer?.preferredAgent).toBe('builder');
    expect(agentIdentity(cwd, 'dev-1').canonical).toBe('builder');
    expect(getTask(cwd, open.id).task.assignedTo).toBe('builder');
    expect(getTask(cwd, running.id).task).toMatchObject({ assignedTo: 'builder', claimedBy: 'builder', status: 'in_progress' });
    expect(getTask(cwd, finished.id).task.assignedTo).toBe('dev-1');
    expect(task('dev-1').assignedTo).toBe('builder');
  });
  it('can be renamed back', () => {
    editAgent(cwd, 'dev-1', { name: 'builder' });
    const config = editAgent(cwd, 'builder', { name: 'dev-1' });
    expect(config.agents?.['dev-1']?.aliases).toEqual(['builder']);
  });
});

describe('remove', () => {
  it('refuses while there are unfinished tasks and hands them over on request', () => {
    addAgent(cwd, { name: 'dev-2' });
    const running = task('dev-1');
    claimTask(cwd, running.id, 'dev-1');
    expect(() => removeAgent(cwd, 'dev-1')).toThrow('--reassign');
    expect(() => removeAgent(cwd, 'dev-1', { reassign: 'ghost' })).toThrow('Unknown agent');
    expect(() => removeAgent(cwd, 'dev-1', { reassign: 'dev-1' })).toThrow('cannot be handed over');
    expect(loadConfig(cwd).agents).toHaveProperty('dev-1');

    removeAgent(cwd, 'dev-1', { reassign: 'dev-2' });
    expect(loadConfig(cwd).agents).not.toHaveProperty('dev-1');
    const moved = getTask(cwd, running.id).task;
    expect(moved).toMatchObject({ assignedTo: 'dev-2', status: 'open' });
    expect(moved.claimedBy).toBeUndefined();
    expect(claimTask(cwd, running.id, 'dev-2').status).toBe('in_progress');
  });
  it('moves the agents below one level up and fixes roles', () => {
    addAgent(cwd, { name: 'dev-2', parent: 'dev-1' });
    const config = removeAgent(cwd, 'dev-1');
    expect(config.org?.find((n) => n.agent === 'dev-2')?.parentId).toBe('agent:lead');
    expect(config.roles.implementer?.preferredAgent).toBe('dev-2');
  });
  it('never removes the architect', () => expect(() => removeAgent(cwd, 'lead')).toThrow('is the architect'));
});

describe('import and export', () => {
  it('round-trips', () => {
    addAgent(cwd, { name: 'dev-2', cli: 'kimi', model: 'k2', title: 'Second pair of hands', dispatch: 'architect' });
    editAgent(cwd, 'dev-2', { name: 'helper' });
    const before = loadConfig(cwd);
    const text = exportTeam(before);
    importTeam(cwd, `# Notes\n\n${text}\nmore`);
    const after = loadConfig(cwd);
    expect(after.agents).toEqual(before.agents);
    expect(after.roles).toEqual(before.roles);
  });
  it.each([
    ['broken yaml', '```agentmaestro-org\n- id: [\n```'],
    ['no list', 'hello'],
    ['cycle', '- {id: r, label: R}\n- {id: a, label: A, agent: a, agentRole: architect, parentId: b}\n- {id: b, label: B, parentId: a}'],
    ['no architect', '- {id: r, label: R}\n- {id: a, label: A, agent: a, parentId: r}'],
  ])('rejects %s without changing anything', (_name, text) => {
    const before = raw();
    expect(() => importTeam(cwd, text)).toThrow();
    expect(raw()).toBe(before);
  });
});

describe('names', () => {
  it('stores display name and owner, trimmed', () => {
    expect(setDisplayName(cwd, '  Night Shift ').displayName).toBe('Night Shift');
    expect(setOwnerLabel(cwd, 'Product lead').org?.[0]?.label).toBe('Product lead');
    for (const bad of ['', '   ', 'x'.repeat(41), 'a\nb']) expect(() => setDisplayName(cwd, bad)).toThrow('display name');
  });
});

describe('concurrent writers', () => {
  it('does not lose agents added by several processes at once', async () => {
    const bin = join(process.cwd(), 'bin', 'agentmaestro.js');
    const names = Array.from({ length: 6 }, (_, i) => `worker-${i}`);
    const codes = await Promise.all(names.map((name) => new Promise((resolve) => {
      spawn(process.execPath, [bin, 'team', 'add', name], { cwd, stdio: 'ignore' }).on('exit', resolve);
    })));
    expect(codes).toEqual(names.map(() => 0));
    expect(Object.keys(loadConfig(cwd).agents ?? {}).sort()).toEqual(['dev-1', 'lead', ...names]);
    expect(validateTeam(loadConfig(cwd))).toEqual([]);
  }, 30_000);
  it('keeps unknown config keys', () => {
    saveConfig(cwd, { ...loadConfig(cwd), custom: { keep: true } } as never);
    addAgent(cwd, { name: 'dev-2' });
    expect(JSON.parse(raw()).custom).toEqual({ keep: true });
  });
  it('reports a damaged config instead of replacing it', () => {
    writeFileSync(getConfigPath(cwd), '{ nope');
    expect(() => addAgent(cwd, { name: 'dev-2' })).toThrow();
    expect(raw()).toBe('{ nope');
  });
});
