import { input, select } from '@inquirer/prompts';
import { addMemory, searchMemory, listMemory } from '../../core/services/memoryService.js';
import type { Memory } from '../../core/schema.js';

export interface MemoryAddOptions {
  title?: string;
  category?: Memory['category'];
  content?: string;
  /** Raw --task option value: single ID, comma-sep IDs, or already an array. */
  task?: string | string[];
  /** Pre-resolved array of task IDs (takes precedence over task). */
  relatedTasks?: string[];
  tokens?: number;
  duration?: number;
  by?: string;
}

export async function memoryAdd(cwd: string, options: MemoryAddOptions = {}): Promise<void> {
  const title = options.title ?? await input({ message: 'Memory title:' });
  const category = options.category ?? await select({
    message: 'Category:',
    choices: [
      { name: 'architecture', value: 'architecture' },
      { name: 'product', value: 'product' },
      { name: 'technical', value: 'technical' },
      { name: 'implementation', value: 'implementation' },
      { name: 'lesson', value: 'lesson' },
    ],
  });
  const content = options.content ?? await input({ message: 'Content:' });

  // Resolve relatedTasks: explicit array wins; otherwise parse --task string.
  const relatedTasks: string[] =
    options.relatedTasks ??
    (options.task
      ? (Array.isArray(options.task)
          ? options.task
          : options.task
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean))
      : []);

  const memory = addMemory(cwd, {
    title,
    category,
    content,
    relatedTasks,
    tokens: options.tokens,
    duration: options.duration,
    by: options.by,
  } as Partial<Memory>);

  console.log(`AgentMaestro: Memory saved    ${memory.id}  ${memory.title}`);
}

export function memorySearch(cwd: string, query: string): void {
  const results = searchMemory(cwd, query);
  if (results.length === 0) {
    console.log('No results found.');
    return;
  }
  for (const r of results) {
    console.log(`[${r.type}] ${r.id}: ${r.title}`);
  }
}

export function memoryList(cwd: string): void {
  const memories = listMemory(cwd);
  if (memories.length === 0) {
    console.log('No memory entries found.');
    return;
  }
  for (const m of memories) {
    console.log(`${m.id}: ${m.title}`);
  }
}
