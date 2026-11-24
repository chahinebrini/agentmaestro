import { describe, it, expect } from 'vitest';
import { buildTemplate } from '../src/core/services/teamService.js';
import { agentsMd, cliGuideMd } from '../src/core/templates.js';

describe('templates', () => {
  it('includes project name in AGENTS.md', () => {
    expect(agentsMd('my-app')).toContain('my-app');
  });

  it('references agentmaestro commands', () => {
    const { agents } = buildTemplate('pair');
    expect(cliGuideMd('claude', { agents })).toContain('agentmaestro decision create');
    // Implementer guides now onboard via `agentmaestro start` (which auto-claims)
    // and submit via the review gate.
    expect(cliGuideMd('codex', { agents })).toContain('agentmaestro start');
    expect(cliGuideMd('codex', { agents })).toContain('agentmaestro task review');
  });
});
