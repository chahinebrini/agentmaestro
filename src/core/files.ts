import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import YAML from 'yaml';

export interface EntityFile {
  frontmatter: Record<string, unknown>;
  body: string;
}

export function writeEntity(filePath: string, frontmatter: Record<string, unknown>, body: string, opts: { exclusive?: boolean } = {}): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const yaml = YAML.stringify(frontmatter, { lineWidth: 0 });
  const content = `---\n${yaml}---\n${body}\n`;
  writeFileSync(filePath, content, { encoding: 'utf-8', flag: opts.exclusive ? 'wx' : 'w' });
}

export function readEntity(filePath: string): EntityFile {
  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const content = readFileSync(filePath, 'utf-8');
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);

  if (!match) {
    throw new Error(`Invalid entity format in ${filePath}`);
  }

  const frontmatter = YAML.parse(match[1]) as Record<string, unknown>;
  const body = match[2].trim();

  return { frontmatter, body };
}

export function listEntities(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir);
  return entries.filter((f) => f.endsWith('.md')).map((f) => join(dir, f));
}
