import { liveHubUrl } from '../../core/hubFile.js';
import { startServer } from '../../server/index.js';
import { findProjectRoot } from '../../core/paths.js';

/**
 * Probe a URL to check whether an AgentMaestro server is already answering there.
 * We identify it by the shape of GET /status ({ body: string }).
 */
async function isAgentMaestroServer(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/status`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const data = (await res.json()) as unknown;
    return typeof data === 'object' && data !== null && 'product' in data && data.product === 'agentmaestro';
  } catch {
    return false;
  }
}

export async function serverStart(cwd: string, options: { port: number; host: string }): Promise<void> {
  // Single-instance guard: never start a second server on a port that already
  // serves an AgentMaestro project. Keeps a single source of truth, prevents the
  // split-brain that multiple discovery broadcasters would otherwise cause.
  const probeHost = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host;
  const probeUrl = `http://${probeHost}:${options.port}`;

  if (await isAgentMaestroServer(probeUrl)) {
    const root = findProjectRoot(cwd);
    if (root && (await liveHubUrl(root)) === probeUrl) {
      console.log(`This project's hub is already running on ${probeUrl}.`);
    } else {
      console.error(`Port ${options.port} is taken by the AgentMaestro hub of another project. Choose another one with --port.`);
      process.exitCode = 1;
    }
    return;
  }

  // Directory guard: do not bind the port when there is no project here.
  // Otherwise the server would bind first, fail while loading the config and
  // die, leaving agents without a hub. Typical mistake: starting it from the
  // agentmaestro source checkout instead of the project. Fail early and clearly.
  const projectRoot = findProjectRoot(cwd);
  if (!projectRoot) {
    console.error(
      `No AgentMaestro project in ${cwd} (or any parent directory).\n` +
        `Start the server from the project root, the directory that contains .agentmaestro/.\n` +
        `To turn this directory into a new project, run: agentmaestro init`,
    );
    process.exitCode = 1;
    return;
  }

  await startServer(projectRoot, options);
}
