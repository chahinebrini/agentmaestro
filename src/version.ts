import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, parse } from 'node:path';

/** Single source of truth for the agentmaestro version (package.json, CLI, MCP, /health). */
export const VERSION = '0.1.0';

/** Locate the agentmaestro install dir by walking up from this file. */
function findPackageRoot(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  const { root } = parse(dir);
  for (;;) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { name?: string };
        if (pkg.name === 'agentmaestro') return dir;
      } catch {
        /* malformed package.json — keep walking */
      }
    }
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}

/** Memoised so repeated header renders never re-shell out. `''` once resolved empty. */
let cachedBuildRef: string | undefined;

/**
 * Short commit the running code was built from — `''` for non-git installs.
 *
 * The version alone cannot tell two machines apart: a fix can ship without a
 * version bump, and then both hubs report the same number while running
 * different code. That happened and sent a diagnosis down the
 * wrong path, so every surface that shows the version shows this next to it.
 *
 * Lazy on purpose: `VERSION` is imported by every CLI invocation, and shelling
 * out to git at import time would tax commands that never display it.
 */
export function buildRef(): string {
  if (cachedBuildRef !== undefined) return cachedBuildRef;
  cachedBuildRef = '';
  try {
    const root = findPackageRoot();
    if (root) {
      cachedBuildRef = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    }
  } catch {
    /* not a git checkout, or git unavailable — the version has to stand alone */
  }
  return cachedBuildRef;
}

/** `v0.11.0 · 6fa9411`, or just `v0.11.0` when the commit is unknown. */
export function versionLabel(): string {
  const ref = buildRef();
  return ref ? `v${VERSION} · ${ref}` : `v${VERSION}`;
}
