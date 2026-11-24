import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from './helpers/init.js';
import { listMessages } from '../src/core/services/messageService.js';

it('message send accepts --from after the text', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'am-send-'));
  await init(cwd, { yes: true });
  execFileSync(process.execPath, [join(process.cwd(), 'bin', 'agentmaestro.js'), 'message', 'send', 'codex', 'hello', '--from', 'claude'], { cwd });
  expect(listMessages(cwd)).toMatchObject([{ from: 'claude', to: 'codex', text: 'hello' }]);
  rmSync(cwd, { recursive: true, force: true });
});
