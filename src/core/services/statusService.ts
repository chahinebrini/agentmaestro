import { existsSync } from 'fs';
import { generateStatus } from '../status.js';
import { readEntity } from '../files.js';
import { getStatusPath } from '../paths.js';

export function getStatus(cwd: string): string {
  const statusPath = getStatusPath(cwd);
  if (!existsSync(statusPath)) {
    generateStatus(cwd);
  }
  const { body } = readEntity(statusPath);
  return body;
}

export function updateStatus(cwd: string): string {
  generateStatus(cwd);
  return getStatus(cwd);
}
