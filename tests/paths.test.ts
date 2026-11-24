import { describe, it, expect } from 'vitest';
import { tmpdir } from 'os';
import { join } from 'path';
import { getAgentMaestroDir, getEntityDir, getCounterPath, getConfigPath, getIndexPath } from '../src/core/paths.js';

describe('paths', () => {
  const cwd = tmpdir();

  it('returns .agentmaestro directory relative to cwd', () => {
    expect(getAgentMaestroDir(cwd)).toBe(join(cwd, '.agentmaestro'));
  });

  it('returns entity directories', () => {
    expect(getEntityDir(cwd, 'tasks')).toBe(join(cwd, '.agentmaestro', 'tasks'));
    expect(getEntityDir(cwd, 'memory')).toBe(join(cwd, '.agentmaestro', 'memory'));
  });
});
