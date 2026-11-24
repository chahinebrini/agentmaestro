import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { update, maybeNotifyUpdate } from '../src/cli/commands/update.js';

describe('update', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ah-upd-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('points at the package manager when the install is not a git checkout', async () => {
    const logs: string[] = [];
    const original = console.log;
    console.log = (msg: string) => logs.push(msg);
    await update(dir);
    console.log = original;
    expect(logs.some((m) => m.includes('package manager'))).toBe(true);
  });

  it('maybeNotifyUpdate is a silent no-op outside a git checkout', () => {
    expect(() => maybeNotifyUpdate(dir)).not.toThrow();
  });
});

describe('update in a git checkout', () => {
  let base: string;
  let author: string;
  let install: string;
  let errors: string[];

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const head = () => git(install, 'rev-parse', 'HEAD');
  const commit = (cwd: string, file: string, text: string) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-qm', `change ${file}`);
  };
  const publish = (file: string, text: string) => {
    commit(author, file, text);
    git(author, 'push', '-q', 'origin', 'main');
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ah-upd-git-'));
    author = join(base, 'author');
    install = join(base, 'install');
    git(base, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
    git(base, 'clone', '-q', 'remote.git', 'author');
    git(author, 'checkout', '-qB', 'main');
    // No lockfile: `npm install` without dependencies works offline.
    commit(author, 'package.json', JSON.stringify({ name: 'agentmaestro', version: '1.0.0', scripts: { build: 'node -e 0' } }));
    publish('file.txt', 'one');
    git(base, 'clone', '-q', 'remote.git', 'install');
    errors = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errors.push(String(m)); });
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('fast-forwards a clean install and keeps untracked files', async () => {
    writeFileSync(join(install, 'notes.local'), 'mine');
    publish('file.txt', 'two');
    await update(install);
    expect(readFileSync(join(install, 'file.txt'), 'utf8')).toBe('two');
    expect(readFileSync(join(install, 'notes.local'), 'utf8')).toBe('mine');
  }, 30_000);

  it('stops at uncommitted changes to tracked files', async () => {
    publish('file.txt', 'two');
    writeFileSync(join(install, 'file.txt'), 'local edit');
    const before = head();
    await expect(update(install)).rejects.toThrow('exit 1');
    expect(errors.join()).toContain('uncommitted changes');
    expect(readFileSync(join(install, 'file.txt'), 'utf8')).toBe('local edit');
    expect(head()).toBe(before);
  });

  it('stops at unpushed local commits', async () => {
    publish('file.txt', 'two');
    commit(install, 'mine.txt', 'mine');
    const before = head();
    await expect(update(install)).rejects.toThrow('exit 1');
    expect(errors.join()).toContain('1 local commit(s)');
    expect(head()).toBe(before);
  });

  it('stops when the state cannot be determined', async () => {
    publish('file.txt', 'two');
    // Fetch succeeds but origin/main is not tracked, so the ahead check fails.
    git(install, 'config', 'remote.origin.fetch', '+refs/heads/none:refs/remotes/origin/none');
    git(install, 'update-ref', '-d', 'refs/remotes/origin/main');
    const before = head();
    await expect(update(install)).rejects.toThrow('exit 1');
    expect(errors.join()).toContain('Could not determine the state');
    expect(head()).toBe(before);
  });

  it('does not overwrite an untracked file that the update would add', async () => {
    publish('new.txt', 'from server');
    writeFileSync(join(install, 'new.txt'), 'mine');
    const before = head();
    await expect(update(install)).rejects.toThrow('exit 1');
    expect(errors.join()).toContain('nothing was changed');
    expect(readFileSync(join(install, 'new.txt'), 'utf8')).toBe('mine');
    expect(head()).toBe(before);
  });
});
