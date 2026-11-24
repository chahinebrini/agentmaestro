import { input } from '@inquirer/prompts';
import { createDecision, listDecisions } from '../../core/services/decisionService.js';
import type { Decision } from '../../core/schema.js';

export async function decisionCreate(cwd: string, options: Partial<Decision> = {}): Promise<void> {
  const title = options.title ?? await input({ message: 'Decision title:' });
  const context = options.context ?? await input({ message: 'Context:' });
  const decision = options.decision ?? await input({ message: 'Decision:' });

  const record = createDecision(cwd, { title, context, decision });
  console.log(`AgentMaestro: Decision recorded ${record.id}`);
}

export function decisionList(cwd: string): void {
  const decisions = listDecisions(cwd);
  if (decisions.length === 0) {
    console.log('No decisions found.');
    return;
  }
  for (const d of decisions) {
    console.log(`${d.id}: ${d.title}`);
  }
}
