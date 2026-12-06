import { realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * Identity of the executable a bare command name resolves to on PATH: the
 * resolved real path plus its size, mtime and inode. A reinstall or upgrade
 * changes at least one of these, so a probe result keyed on it (`--version`,
 * model catalogs) stays valid until the binary itself changes.
 *
 * Returns undefined when the command is not found, which callers treat as
 * "no identity; probe as before".
 */
export function resolveBinaryIdentity(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  try {
    const candidates = isAbsolute(command)
      ? [command]
      : (env.PATH ?? '').split(delimiter).filter((dir) => dir.length > 0)
        .map((dir) => join(dir, command));
    for (const candidate of candidates) {
      const stats = statSync(candidate, { throwIfNoEntry: false });
      if (!stats || !stats.isFile() || (stats.mode & 0o111) === 0) continue;
      const real = realpathSync(candidate);
      const target = statSync(real, { bigint: true });
      return `${candidate}=>${real}:${target.size}:${target.mtimeNs}:${target.ino}`;
    }
  } catch {
    // Identity is an optimization only; fall back to probing.
  }
  return undefined;
}

/**
 * Binary-identity probe caching is on by default. `CREW_PROBE_CACHE=off`
 * restores per-process caching only (the test suite sets it so persisted
 * entries can never leak between tests or into a developer's home).
 */
export function binaryIdentityCacheEnabled(): boolean {
  return process.env.CREW_PROBE_CACHE?.trim().toLowerCase() !== 'off';
}

/** Success TTL for identity-keyed probe caches: 24h unless overridden. */
export const BINARY_IDENTITY_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
