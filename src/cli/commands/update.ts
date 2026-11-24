import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, parse } from 'node:path';
import { homedir } from 'node:os';

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
// In auto-update mode we run an actual background `agentmaestro update` at most this
// often (it self-no-ops when current), so a freshly pushed version is picked up
// within the hour without spawning competing builds.
const AUTO_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Opt-in: set AGENTMAESTRO_AUTO_UPDATE=1 to self-update in the background. */
function autoUpdateEnabled(): boolean {
  const v = process.env.AGENTMAESTRO_AUTO_UPDATE;
  return !!v && v !== '0' && v.toLowerCase() !== 'false';
}

/** Locate the agentmaestro package install dir by walking up from this file. */
function findPackageRoot(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  const { root } = parse(dir);
  while (true) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { name?: string };
        if (pkg.name === 'agentmaestro') return dir;
      } catch {
        // malformed package.json — keep walking
      }
    }
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

function gitCapture(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function currentBranch(root: string): string {
  try {
    return gitCapture(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'main';
  } catch {
    return 'main';
  }
}

function packageVersion(root: string): string {
  try {
    return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as { version?: string }).version ?? '?';
  } catch {
    return '?';
  }
}

/**
 * Bring this AgentMaestro install to the latest version. For a git checkout this
 * means fast-forward pull + reinstall + rebuild — so the user never has to
 * touch git, pnpm or the build themselves. For other installs it points at the
 * package manager.
 */
export async function update(rootOverride?: string): Promise<void> {
  const root = rootOverride ?? findPackageRoot();
  if (!root) {
    console.error('Could not locate the AgentMaestro install directory.');
    process.exit(1);
  }

  if (!existsSync(join(root, '.git'))) {
    console.log('AgentMaestro was not installed from git. Update via your package manager (e.g. `npm update -g agentmaestro`).');
    return;
  }

  const branch = currentBranch(root);
  console.log(`Checking for updates on ${branch}…`);

  try {
    gitCapture(root, ['fetch', '--quiet', 'origin', branch]);
  } catch (err) {
    console.error(`Could not reach the AgentMaestro remote: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // Never touch local work: no uncommitted changes, no unpushed commits. If git
  // cannot answer, assume there is something to protect.
  let ahead: string;
  let behind: string;
  let dirty: string;
  try {
    dirty = gitCapture(root, ['status', '--porcelain', '--untracked-files=no']);
    ahead = gitCapture(root, ['rev-list', '--count', `origin/${branch}..HEAD`]);
    behind = gitCapture(root, ['rev-list', '--count', `HEAD..origin/${branch}`]);
  } catch (err) {
    console.error(`Could not determine the state of this install, not updating: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (dirty !== '') {
    console.error('This install has uncommitted changes to tracked files. Commit, stash or revert them first; not updating.');
    process.exit(1);
  }
  if (ahead !== '0') {
    console.error(
      `This install has ${ahead} local commit(s) not on the server. ` +
        `Push or resolve them first; not updating.`,
    );
    process.exit(1);
  }

  if (behind === '0') {
    console.log(`Already on the latest version (${packageVersion(root)}).`);
    return;
  }

  const before = packageVersion(root);
  console.log(`Updating: ${behind} new commit(s)…`);
  try {
    // Fast-forward only; git itself refuses to overwrite local files.
    execFileSync('git', ['merge', '--ff-only', '--quiet', `origin/${branch}`], { cwd: root, stdio: ['ignore', 'inherit', 'pipe'] });
  } catch (err) {
    const detail = (err as { stderr?: Buffer }).stderr?.toString().trim();
    console.error(`Could not fast-forward this install, nothing was changed.${detail ? `\n${detail}` : ''}`);
    process.exit(1);
  }

  const pm = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  const useShell = process.platform === 'win32';
  console.log('Installing dependencies…');
  execFileSync(pm, ['install'], { cwd: root, stdio: 'inherit', shell: useShell });
  console.log('Building…');
  execFileSync(pm, ['run', 'build'], { cwd: root, stdio: 'inherit', shell: useShell });

  console.log(`AgentMaestro updated: ${before} → ${packageVersion(root)} (now at ${gitCapture(root, ['rev-parse', '--short', 'HEAD'])}).`);
}

function stampPath(name: string): string {
  return join(homedir(), '.agentmaestro', name);
}

function readStamp(path: string): number {
  try {
    return Number(readFileSync(path, 'utf-8')) || 0;
  } catch {
    return 0;
  }
}

function writeStamp(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(Date.now()), 'utf-8');
  } catch {
    // best-effort
  }
}

/**
 * Spawn a detached `agentmaestro update` that fetches + (if behind)
 * fast-forwards, reinstalls and rebuilds, without blocking the current command.
 * The next invocation runs the new version. `update` no-ops when already current
 * and stops at uncommitted changes or unpushed commits.
 */
function spawnBackgroundUpdate(root: string): void {
  try {
    const entry = join(root, 'bin', 'agentmaestro.js');
    spawn(process.execPath, [entry, 'update'], { cwd: root, detached: true, stdio: 'ignore' }).unref();
  } catch {
    // best-effort
  }
}

/**
 * Non-blocking, throttled update check. Kicks off a detached background fetch so
 * the behind-count stays fresh, then either:
 *   - AGENTMAESTRO_AUTO_UPDATE set → self-updates in the background when behind
 *     (cooled down so concurrent builds can't pile up); or
 *   - otherwise → prints a one-line "run `agentmaestro update`" hint.
 * Never throws — a failed check must never break a command.
 */
export function maybeNotifyUpdate(rootOverride?: string): void {
  if (process.env.AGENTMAESTRO_NO_UPDATE_CHECK) return;
  try {
    const root = rootOverride ?? findPackageRoot();
    if (!root || !existsSync(join(root, '.git'))) return;

    const branch = currentBranch(root);

    // Auto-update: on a throttled tick, fire `agentmaestro update` directly in the
    // background. It does its OWN fresh fetch + merge + build and no-ops when
    // already current — so it self-heals on the FIRST invocation. (The old
    // path checked a possibly-stale origin ref, so it lagged a fetch cycle and
    // took two invocations to ever fire.)
    if (autoUpdateEnabled()) {
      const stamp = stampPath('last-auto-update');
      if (Date.now() - readStamp(stamp) > AUTO_CHECK_INTERVAL_MS) {
        writeStamp(stamp);
        process.stderr.write('\n🔄 AgentMaestro: checking for updates in the background…\n\n');
        spawnBackgroundUpdate(root);
      }
      return;
    }

    // Notify-only: throttled background fetch keeps the behind-count fresh,
    // then a one-line hint if the install is behind.
    const stamp = stampPath('last-update-check');
    if (Date.now() - readStamp(stamp) > CHECK_INTERVAL_MS) {
      writeStamp(stamp);
      try {
        spawn('git', ['fetch', '--quiet', 'origin', branch], { cwd: root, detached: true, stdio: 'ignore' }).unref();
      } catch {
        // best-effort background refresh
      }
    }

    let behind = '0';
    try {
      behind = gitCapture(root, ['rev-list', '--count', `HEAD..origin/${branch}`]);
    } catch {
      return;
    }
    if (behind !== '0') {
      process.stderr.write(`\n🔄 A newer AgentMaestro is available (${behind} commit(s) behind). Run \`agentmaestro update\`.\n\n`);
    }
  } catch {
    // Never let the update check break a command.
  }
}
