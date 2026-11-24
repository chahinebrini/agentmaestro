/**
 * Isolation for every test file: no test may reach a real hub or touch the
 * developer's home directory. Child processes inherit this environment.
 */
import { afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'agentmaestro-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.KIMI_CODE_HOME = join(home, '.kimi-code');
for (const key of ['AGENTMAESTRO_SERVER', 'AGENTMAESTRO_DISCOVERY', 'AGENTMAESTRO_AUTO_UPDATE', 'AGENTMAESTRO_REMOTE_PASSWORD', 'AGENTMAESTRO_ALLOWED_HOSTS']) {
  delete process.env[key];
}
process.env.AGENTMAESTRO_NO_UPDATE_CHECK = '1';

// Test hubs listen on an ephemeral loopback port. Everything else, above all a
// real hub on the default port, is refused.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || ['3377', '4377', '4378'].includes(url.port)) {
    return Promise.reject(new TypeError(`blocked in tests: ${url.origin}`));
  }
  return realFetch(input, init);
}) as typeof fetch;

afterAll(() => rmSync(home, { recursive: true, force: true }));
