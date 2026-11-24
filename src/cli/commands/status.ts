import { getStatus, updateStatus } from '../../core/services/statusService.js';

export function status(cwd: string, options: { update?: boolean } = {}): void {
  const body = options.update ? updateStatus(cwd) : getStatus(cwd);
  console.log(body);
}
