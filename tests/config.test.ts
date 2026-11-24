import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadConfig, saveConfig, defaultConfig } from '../src/core/config.js';

describe('config', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'agentmaestro-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('creates and loads default config', () => {
    const cfg = defaultConfig('test-project');
    saveConfig(cwd, cfg);
    const loaded = loadConfig(cwd);
    expect(loaded.projectName).toBe('test-project');
    expect(loaded.delegationMode).toBe('suggest');
  });

  it('tolerates config sections of removed or unknown modules and keeps them on save', () => {
    const legacy = { recruiting: { profilePath: 'x.json' }, studioPublish: { dryRun: true }, gtm: 1, tickets: [1] };
    saveConfig(cwd, { ...defaultConfig('legacy'), ...legacy } as ReturnType<typeof defaultConfig>);
    saveConfig(cwd, loadConfig(cwd));
    expect(loadConfig(cwd)).toMatchObject(legacy);
  });
});
